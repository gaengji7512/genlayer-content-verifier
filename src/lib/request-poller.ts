/**
 * RequestPoller — the bounded polling state machine behind one submission card.
 *
 * Why this file exists
 * --------------------
 * Requirement 2 of the Portal review: polling must have a bounded lifetime, and
 * when it expires the user needs an explicit way to **resume** (keep following
 * the same transaction / request_id) or **reset** (clear the stuck card) —
 * without ever re-submitting a duplicate transaction.
 *
 * One `RequestPoller` owns exactly one submission:
 *
 *   begin(hash) ──▶ polling ──▶ finalized ──▶ record read ──▶ recorded
 *                     │
 *                     ├─ attempts exhausted ──▶ expired ──▶ resume() ──▶ polling …
 *                     └─ 5 consecutive RPC errors ──▶ failed
 *
 *   reset() from expired (or any time) stops the loop, drops the tracked
 *   record state and leaves the card readable/dismissable. It never sends a
 *   transaction: the poller only has read functions.
 *
 * The module is deliberately dependency-free (no React, no genlayer-js) so the
 * exact state machine the app runs can be executed by `node --test`:
 *
 *   node --test --experimental-strip-types tests/request-poller.test.ts
 */

/** Delay between two transaction reads. */
export const POLL_INTERVAL_MS = 3_000;
/** Maximum reads per polling window (≈5 minutes at POLL_INTERVAL_MS). */
export const MAX_POLL_ATTEMPTS = 100;
/** Hard, displayed bound for one polling window. */
export const POLL_TIMEOUT_MS = POLL_INTERVAL_MS * MAX_POLL_ATTEMPTS;
/** Consecutive RPC failures tolerated before the card is marked failed. */
export const MAX_CONSECUTIVE_ERRORS = 5;
/** This many record reads are waited for right after finality. */
export const RECORD_READ_ATTEMPTS = 6;
export const RECORD_READ_INTERVAL_MS = 1_500;

export type PollStage =
  | "submitted"
  | "consensus"
  | "decided"
  | "finalized"
  | "failed"
  | "expired"
  | "reset";

export type PollPhase =
  | "idle"
  | "polling"
  | "settled"
  | "recorded"
  | "expired"
  | "failed"
  | "reset";

export type RecordState = "waiting" | "loading" | "ready" | "missing";

/** The subset of a transaction snapshot the poller needs. */
export type TransactionSnapshot = {
  stage: string;
  statusName?: string;
  phaseLabel?: string;
  executionResult?: string;
};

/** The subset of a stored record the poller needs to match it to a request. */
export type VerdictRecord = {
  requestId: string;
  url: string;
  keyword: string;
  matches?: boolean;
  reason?: string;
  fingerprint?: string;
  seq?: number;
};

/** One atomic patch for the submission card this poller owns. */
export type PollUpdate = {
  stage: PollStage;
  phase: PollPhase;
  attempts: number;
  hash?: string;
  statusName?: string;
  phaseLabel?: string;
  executionResult?: string;
  recordState?: RecordState;
  record?: VerdictRecord;
  error?: string;
  finishedAt?: number;
};

export type RequestPollerOptions = {
  requestId: string;
  url: string;
  keyword: string;
  /** A transaction this request already has (set when a card is re-attached). */
  hash?: string;
  /** Read one transaction by hash (never signs or submits). */
  readTransaction: (hash: string) => Promise<TransactionSnapshot>;
  /** Read `get_request_result(requestId)` (never a global "latest" value). */
  readRecord: (requestId: string) => Promise<VerdictRecord | null>;
  onUpdate: (update: PollUpdate) => void;
  intervalMs?: number;
  maxAttempts?: number;
  maxConsecutiveErrors?: number;
  sleep?: (ms: number) => Promise<void>;
  /** False once the card/session is gone: the loop stops without emitting. */
  isActive?: () => boolean;
  now?: () => number;
};

/** What a poller hands out: the card fields, minus the ones it adds itself. */
type PollPatch = Omit<PollUpdate, "attempts" | "phase" | "hash"> & {
  attempts?: number;
};

const TX_STAGES = ["submitted", "consensus", "decided", "finalized", "failed"];

function normalizeStage(raw: string): PollStage {
  if (TX_STAGES.includes(raw)) return raw as PollStage;
  // Anything the SDK does not label yet is still "processing".
  return "consensus";
}

function errorText(error: unknown): string {
  if (error == null) return "Unknown error";
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message || String(error);
  return String(error);
}

export class RequestPoller {
  readonly requestId: string;
  readonly url: string;
  readonly keyword: string;

  phase: PollPhase = "idle";
  attempts = 0;
  hash?: string;

  private readonly readTransaction: (hash: string) => Promise<TransactionSnapshot>;
  private readonly readRecord: (requestId: string) => Promise<VerdictRecord | null>;
  private readonly onUpdate: (update: PollUpdate) => void;
  private readonly intervalMs: number;
  private readonly maxAttempts: number;
  private readonly maxConsecutiveErrors: number;
  private readonly wait: (ms: number) => Promise<void>;
  private readonly isActive: () => boolean;
  private readonly clock: () => number;

  /** Bumped by every reset/begin/resume/dispose: stale loops notice and stop. */
  private session = 0;
  private consecutiveErrors = 0;

  constructor(options: RequestPollerOptions) {
    this.requestId = options.requestId;
    this.url = options.url;
    this.keyword = options.keyword;
    this.hash = options.hash;
    this.readTransaction = options.readTransaction;
    this.readRecord = options.readRecord;
    this.onUpdate = options.onUpdate;
    this.intervalMs = options.intervalMs ?? POLL_INTERVAL_MS;
    this.maxAttempts = options.maxAttempts ?? MAX_POLL_ATTEMPTS;
    this.maxConsecutiveErrors = options.maxConsecutiveErrors ?? MAX_CONSECUTIVE_ERRORS;
    this.wait =
      options.sleep ??
      ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.isActive = options.isActive ?? (() => true);
    this.clock = options.now ?? (() => Date.now());
  }

  /** Seconds one polling window may last, for display. */
  get windowMs(): number {
    return this.intervalMs * this.maxAttempts;
  }

  /** Start tracking a freshly submitted transaction. */
  begin(hash: string): Promise<void> {
    this.hash = hash;
    return this.track({ resumed: false });
  }

  /**
   * Continue polling the *same* request_id and txHash after a timeout (or after
   * a reset). Attempts start over, so a second bounded window is granted.
   * Nothing is re-sent and no new request id is created.
   */
  resume(): Promise<void> | null {
    if (!this.hash) return null;
    if (this.phase === "polling") return null;
    return this.track({ resumed: true });
  }

  /**
   * Clear this card's tracking state. Stops any in-flight loop, forgets the
   * loaded record and lets the user read the record again or dismiss the card.
   * Deliberately does not submit anything.
   */
  reset(): void {
    this.session += 1;
    this.phase = "reset";
    this.attempts = 0;
    this.consecutiveErrors = 0;
    this.emit({
      stage: "reset",
      recordState: "waiting",
      record: undefined,
      error: undefined,
      phaseLabel:
        "Tracking reset. Nothing is polling this card, and no transaction was resubmitted — read this request's record or dismiss the card.",
    });
  }

  /** Stop the loop (unmount, signer/network/address change). Emits nothing. */
  dispose(): void {
    this.session += 1;
  }

  /**
   * Read `get_request_result(this.requestId)` once, right now. Used by the
   * expired/reset card before the user decides to resume: a verdict may already
   * be on-chain even though polling timed out.
   */
  async readRecordNow(): Promise<VerdictRecord | null> {
    const session = this.session;
    this.emit({ stage: this.stageForRead(), recordState: "loading" });
    let record: VerdictRecord | null = null;
    try {
      record = await this.readRecord(this.requestId);
    } catch (error) {
      if (!this.active(session)) return null;
      this.emit({
        stage: this.stageForRead(),
        recordState: "missing",
        error: `Could not read get_request_result(${this.requestId}): ${errorText(error)}`,
      });
      return null;
    }
    if (!this.active(session)) return null;
    if (!record) {
      this.emit({ stage: this.stageForRead(), recordState: "missing" });
      return null;
    }
    if (!this.recordBelongsToThisRequest(record)) return null;
    this.phase = "recorded";
    this.emit({ stage: "finalized", recordState: "ready", record });
    return record;
  }

  /* ------------------------------------------------------------------ core */

  private async track(options: { resumed: boolean }): Promise<void> {
    const hash = this.hash;
    if (!hash) return;

    const session = ++this.session;
    this.phase = "polling";
    this.attempts = 0;
    this.consecutiveErrors = 0;

    this.emit(
      options.resumed
        ? {
            stage: "consensus",
            phaseLabel: "Resumed polling — same request_id and transaction",
          }
        : { stage: "submitted", phaseLabel: "Submitted to the network" },
    );

    for (let attempt = 0; attempt < this.maxAttempts; attempt += 1) {
      if (!this.active(session)) return;
      await this.wait(this.intervalMs);
      if (!this.active(session)) return;

      let snapshot: TransactionSnapshot;
      try {
        snapshot = await this.readTransaction(hash);
      } catch (error) {
        if (!this.active(session)) return;
        this.consecutiveErrors += 1;
        if (this.consecutiveErrors >= this.maxConsecutiveErrors) {
          this.fail(
            `Lost contact with the network while waiting: ${errorText(error)}`,
          );
          return;
        }
        continue;
      }
      if (!this.active(session)) return;

      this.consecutiveErrors = 0;
      this.attempts += 1;

      const stage = normalizeStage(snapshot.stage);
      if (stage === "finalized") {
        await this.settle(session, snapshot);
        return;
      }
      if (stage === "failed") {
        this.phase = "failed";
        this.emit({
          stage: "failed",
          statusName: snapshot.statusName,
          phaseLabel: snapshot.phaseLabel ?? "The transaction failed",
          executionResult: snapshot.executionResult,
          recordState: "missing",
          error: snapshot.phaseLabel,
          finishedAt: this.clock(),
        });
        return;
      }

      this.emit({
        stage,
        statusName: snapshot.statusName,
        phaseLabel: snapshot.phaseLabel,
        executionResult: snapshot.executionResult,
      });
    }

    if (!this.active(session)) return;
    // Bounded window exhausted: a first-class state, not a silent wait.
    this.phase = "expired";
    this.emit({
      stage: "expired",
      phaseLabel: `Polling expired after ${this.attempts} reads (~${Math.round(
        this.windowMs / 1000,
      )}s). The transaction was not resubmitted — resume polling, read this request's record, or reset the card.`,
      finishedAt: this.clock(),
    });
  }

  private async settle(session: number, snapshot: TransactionSnapshot): Promise<void> {
    const finalized: PollPatch = {
      stage: "finalized",
      statusName: snapshot.statusName,
      phaseLabel: "Finalized on-chain",
      executionResult: snapshot.executionResult,
      finishedAt: this.clock(),
    };

    const executed =
      !snapshot.executionResult || snapshot.executionResult === "FINISHED_WITH_RETURN";
    if (!executed) {
      this.phase = "settled";
      this.emit({ ...finalized, recordState: "missing" });
      return;
    }

    this.emit({ ...finalized, recordState: "loading" });

    let record: VerdictRecord | null = null;
    try {
      record = await this.readRecord(this.requestId);
    } catch (error) {
      if (!this.active(session)) return;
      this.phase = "settled";
      this.emit({
        ...finalized,
        recordState: "missing",
        error: `Could not read get_request_result(${this.requestId}): ${errorText(error)}`,
      });
      return;
    }
    if (!this.active(session)) return;

    this.phase = "settled";
    if (!record) {
      this.emit({ ...finalized, recordState: "missing" });
      return;
    }
    if (!this.recordBelongsToThisRequest(record)) return;
    this.phase = "recorded";
    this.emit({ ...finalized, recordState: "ready", record });
  }

  /**
   * A record is displayed only when it is byte-for-byte the one this card
   * asked for. Anything else is reported as missing with the reason.
   */
  private recordBelongsToThisRequest(record: VerdictRecord): boolean {
    if (record.requestId !== this.requestId) {
      this.emit({
        stage: this.stageForRead(),
        recordState: "missing",
        error: `Refusing to display a record for a different request_id (${record.requestId}).`,
      });
      return false;
    }
    if (record.url !== this.url || record.keyword !== this.keyword) {
      this.emit({
        stage: this.stageForRead(),
        recordState: "missing",
        error: "Refusing to display a record whose url/condition differs from this submission.",
      });
      return false;
    }
    return true;
  }

  private stageForRead(): PollStage {
    return this.phase === "reset" ? "reset" : this.phase === "expired" ? "expired" : "finalized";
  }

  private fail(message: string): void {
    this.phase = "failed";
    this.emit({
      stage: "failed",
      recordState: "missing",
      error: message,
      finishedAt: this.clock(),
    });
  }

  private active(session: number): boolean {
    return session === this.session && this.isActive();
  }

  private emit(patch: PollPatch): void {
    this.onUpdate({
      ...patch,
      phase: this.phase,
      attempts: this.attempts,
      hash: this.hash,
    });
  }
}
