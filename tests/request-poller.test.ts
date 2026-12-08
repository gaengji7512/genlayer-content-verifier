/**
 * Requirement 2 — polling expiration with explicit resume & reset.
 *
 * These tests execute the exact state machine the console runs
 * (`src/lib/request-poller.ts`) with an injected transaction reader, record
 * reader, clock and sleep — no browser, no network.
 *
 * Covered, in the review's words:
 *   • polling has a bounded lifetime and, when it expires, the card enters an
 *     explicit `expired` state (not a silent "still processing");
 *   • `resume()` keeps polling the SAME request_id and txHash to completion —
 *     no new request id, no resubmitted transaction;
 *   • `reset()` clears the expired state cleanly and stops the loop;
 *   • a record for another request_id (or another url/condition) is refused.
 *
 * Run: node --test --experimental-strip-types tests/request-poller.test.ts
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  MAX_POLL_ATTEMPTS,
  POLL_INTERVAL_MS,
  POLL_TIMEOUT_MS,
  RequestPoller,
  type PollUpdate,
  type TransactionSnapshot,
  type VerdictRecord,
} from "../src/lib/request-poller.ts";

const REQUEST_ID = "9f0f1c0e-6a1a-4c6e-9d35-0f0b1a2c3d4e";
const URL = "https://example.com/quest";
const KEYWORD = "AIRDROP";
const HASH = "0xabc123";

function recordFor(requestId = REQUEST_ID): VerdictRecord {
  return {
    requestId,
    url: URL,
    keyword: KEYWORD,
    matches: true,
    reason: "Page announces an AirDrop.",
    fingerprint: "0123456789abcdef",
    seq: 1,
  };
}

function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

type Harness = {
  poller: RequestPoller;
  updates: PollUpdate[];
  hashesRead: string[];
  requestIdsRead: string[];
  setTransaction: (fn: (hash: string) => Promise<TransactionSnapshot>) => void;
  setRecord: (fn: (requestId: string) => Promise<VerdictRecord | null>) => void;
};

function harness(options: { maxAttempts?: number; record?: VerdictRecord | null } = {}): Harness {
  const updates: PollUpdate[] = [];
  const hashesRead: string[] = [];
  const requestIdsRead: string[] = [];

  let transactionFn: (hash: string) => Promise<TransactionSnapshot> = async () => ({
    stage: "consensus",
    statusName: "PROPOSING",
    phaseLabel: "Validators are voting",
  });
  let recordFn: (requestId: string) => Promise<VerdictRecord | null> = async () =>
    options.record ?? null;

  const poller = new RequestPoller({
    requestId: REQUEST_ID,
    url: URL,
    keyword: KEYWORD,
    intervalMs: 1,
    maxAttempts: options.maxAttempts ?? 5,
    sleep,
    readTransaction: async (hash) => {
      hashesRead.push(hash);
      return transactionFn(hash);
    },
    readRecord: async (requestId) => {
      requestIdsRead.push(requestId);
      return recordFn(requestId);
    },
    onUpdate: (update) => updates.push(update),
  });

  return {
    poller,
    updates,
    hashesRead,
    requestIdsRead,
    setTransaction: (fn) => {
      transactionFn = fn;
    },
    setRecord: (fn) => {
      recordFn = fn;
    },
  };
}

function lastUpdate(updates: PollUpdate[]): PollUpdate {
  const update = updates[updates.length - 1];
  assert.ok(update, "expected at least one card update");
  return update;
}

/* ------------------------------------------------------------------ bounds */

test("the polling window is bounded by explicit constants", () => {
  assert.equal(POLL_TIMEOUT_MS, POLL_INTERVAL_MS * MAX_POLL_ATTEMPTS);
  assert.ok(POLL_INTERVAL_MS > 0);
  assert.ok(POLL_TIMEOUT_MS > 0 && POLL_TIMEOUT_MS <= 10 * 60 * 1000);
});

test("the default window equals the advertised timeout", () => {
  const h = harness({ maxAttempts: 4 });
  assert.equal(h.poller.windowMs, 4);
});

/* --------------------------------------------------------------- expiration */

test("polling expires at the attempt limit and says so on the card", async () => {
  const h = harness({ maxAttempts: 4 });

  await h.poller.begin(HASH);

  const final = lastUpdate(h.updates);
  assert.equal(final.stage, "expired");
  assert.equal(final.phase, "expired");
  assert.equal(final.attempts, 4);
  assert.equal(final.hash, HASH);
  assert.match(String(final.phaseLabel), /expired/i);
  // The transaction was followed by its own hash, every time.
  assert.deepEqual(h.hashesRead, [HASH, HASH, HASH, HASH]);
  // Nothing was read from the contract: no finality, no record.
  assert.deepEqual(h.requestIdsRead, []);
});

test("expiration does not mark the request as failed or final", async () => {
  const h = harness({ maxAttempts: 3 });
  await h.poller.begin(HASH);

  assert.equal(h.poller.phase, "expired");
  assert.ok(!h.updates.some((update) => update.stage === "failed"));
  assert.ok(!h.updates.some((update) => update.recordState === "ready"));
});

/* ------------------------------------------------------------------ resume */

test("resume continues the same request_id and txHash to completion", async () => {
  const h = harness({ maxAttempts: 3, record: recordFor() });

  await h.poller.begin(HASH);
  assert.equal(h.poller.phase, "expired");

  const readsBeforeResume = h.hashesRead.length;

  // The network catches up: the transaction is now finalized and its record is
  // on-chain. Resume must pick the SAME transaction up again.
  h.setTransaction(async () => ({ stage: "finalized", statusName: "FINALIZED" }));
  await h.poller.resume();

  // Every read in both windows used the original hash — no new transaction.
  assert.equal(h.hashesRead.length, readsBeforeResume + 1);
  assert.ok(h.hashesRead.every((hash) => hash === HASH));

  const final = lastUpdate(h.updates);
  assert.equal(final.stage, "finalized");
  assert.equal(final.phase, "recorded");
  assert.equal(final.recordState, "ready");
  assert.equal(final.record?.requestId, REQUEST_ID);
  // The contract was asked for this request's record only.
  assert.deepEqual(h.requestIdsRead, [REQUEST_ID]);
  assert.equal(h.poller.phase, "recorded");
});

test("resume restarts the bounded window instead of reusing the spent attempts", async () => {
  const h = harness({ maxAttempts: 2 });
  await h.poller.begin(HASH);
  assert.equal(h.poller.attempts, 2);

  h.setTransaction(async () => ({ stage: "consensus" }));
  const beforeResume = h.updates.length;
  await h.poller.resume();

  assert.equal(h.poller.phase, "expired");
  assert.equal(h.poller.attempts, 2); // a fresh window of 2, not 2 + 2
  // The first card update after resume announces the resume explicitly.
  assert.match(String(h.updates[beforeResume].phaseLabel), /resumed/i);
  assert.equal(h.updates[beforeResume].attempts, 0);
});

test("resume can be repeated and still never changes the transaction hash", async () => {
  const h = harness({ maxAttempts: 1 });
  await h.poller.begin(HASH);
  await h.poller.resume();
  await h.poller.resume();

  assert.ok(h.hashesRead.length >= 3);
  assert.ok(h.hashesRead.every((hash) => hash === HASH));
  assert.equal(h.poller.phase, "expired");
});

test("resume does nothing without a tracked transaction", async () => {
  const h = harness();
  const result = h.poller.resume();
  assert.equal(result, null);
  assert.deepEqual(h.updates, []);
});

/* ------------------------------------------------------------------- reset */

test("reset clears the expired card and stops the loop", async () => {
  const h = harness({ maxAttempts: 2 });
  await h.poller.begin(HASH);
  assert.equal(h.poller.phase, "expired");

  h.poller.reset();

  const cleared = lastUpdate(h.updates);
  assert.equal(cleared.stage, "reset");
  assert.equal(cleared.phase, "reset");
  assert.equal(cleared.attempts, 0);
  assert.equal(cleared.recordState, "waiting");
  assert.equal(cleared.record, undefined);
  assert.equal(cleared.error, undefined);
  assert.equal(h.poller.phase, "reset");

  // No stray update and no further reads after the reset.
  const updatesAfterReset = h.updates.length;
  const readsAfterReset = h.hashesRead.length;
  h.setTransaction(async () => ({ stage: "finalized" }));
  await sleep(20);
  assert.equal(h.updates.length, updatesAfterReset);
  assert.equal(h.hashesRead.length, readsAfterReset);
});

test("reset during an active poll stops further updates", async () => {
  const h = harness({ maxAttempts: 50 });
  const running = h.poller.begin(HASH);
  await sleep(5);
  h.poller.reset();
  const afterReset = h.updates.length - 1; // the reset update itself

  await running;
  await sleep(15);
  assert.equal(h.updates.length, afterReset + 1);
  assert.equal(h.poller.phase, "reset");
});

test("after reset the request can be resumed or read without a new submission", async () => {
  const h = harness({ maxAttempts: 1, record: recordFor() });
  await h.poller.begin(HASH);
  h.poller.reset();

  // Reading by request_id works even in the reset state.
  const record = await h.poller.readRecordNow();
  assert.equal(record?.requestId, REQUEST_ID);
  assert.equal(lastUpdate(h.updates).recordState, "ready");
  assert.deepEqual(h.requestIdsRead, [REQUEST_ID]);

  // And the same transaction can still be followed again.
  h.setTransaction(async () => ({ stage: "finalized" }));
  await h.poller.resume();
  assert.equal(h.poller.phase, "recorded");
  assert.ok(h.hashesRead.every((hash) => hash === HASH));
});

/* ------------------------------------------------------- record integrity */

test("a record for a different request_id is refused", async () => {
  const h = harness({ maxAttempts: 2, record: recordFor("some-other-request") });
  h.setTransaction(async () => ({ stage: "finalized" }));
  await h.poller.begin(HASH);

  const final = lastUpdate(h.updates);
  assert.equal(final.recordState, "missing");
  assert.equal(final.record, undefined);
  assert.match(String(final.error), /different request_id/i);
});

test("a record with a different url or condition is refused", async () => {
  const h = harness({ maxAttempts: 2 });
  h.setTransaction(async () => ({ stage: "finalized" }));
  h.setRecord(async () => ({ ...recordFor(), keyword: "something else" }));
  await h.poller.begin(HASH);

  const final = lastUpdate(h.updates);
  assert.equal(final.recordState, "missing");
  assert.match(String(final.error), /url\/condition differs/i);
});

test("a missing record stays attached to this request and is reported", async () => {
  const h = harness({ maxAttempts: 2, record: null });
  h.setTransaction(async () => ({ stage: "finalized" }));
  await h.poller.begin(HASH);

  const final = lastUpdate(h.updates);
  assert.equal(final.stage, "finalized");
  assert.equal(final.recordState, "missing");
  assert.deepEqual(h.requestIdsRead, [REQUEST_ID]);
});

test("a reverted execution never shows a verdict", async () => {
  const h = harness({ maxAttempts: 2, record: recordFor() });
  h.setTransaction(async () => ({
    stage: "finalized",
    statusName: "FINALIZED",
    executionResult: "FINISHED_WITH_ERROR",
  }));
  await h.poller.begin(HASH);

  const final = lastUpdate(h.updates);
  assert.equal(final.stage, "finalized");
  assert.equal(final.recordState, "missing");
  assert.deepEqual(h.requestIdsRead, []);
});

/* --------------------------------------------------------------- failures */

test("a failed transaction ends tracking without an expiry", async () => {
  const h = harness({ maxAttempts: 5 });
  h.setTransaction(async () => ({ stage: "failed", phaseLabel: "Transaction canceled" }));
  await h.poller.begin(HASH);

  assert.equal(h.poller.phase, "failed");
  assert.equal(lastUpdate(h.updates).stage, "failed");
});

test("five consecutive RPC errors fail the card instead of spinning", async () => {
  const h = harness({ maxAttempts: 50 });
  h.setTransaction(async () => {
    throw new Error("rpc unavailable");
  });
  await h.poller.begin(HASH);

  assert.equal(h.poller.phase, "failed");
  assert.match(String(lastUpdate(h.updates).error), /lost contact/i);
});

test("dispose stops the loop silently", async () => {
  const h = harness({ maxAttempts: 50 });
  const running = h.poller.begin(HASH);
  await sleep(5);
  const before = h.updates.length;
  h.poller.dispose();
  await running;
  await sleep(15);
  assert.equal(h.updates.length, before);
});
