"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ConnectionPanel, type WalletSummary } from "@/components/connection-panel";
import { ContractPanel, type ProbeState } from "@/components/contract-panel";
import { StatsPanel, type StatsState } from "@/components/stats-panel";
import { TransactionPanel, type VerifyRequestView } from "@/components/tx-timeline";
import { VerifyForm } from "@/components/verify-form";
import { ContractDrawer } from "@/components/contract-drawer";
import {
  ADDRESS_PATTERN,
  CONTRACT_METHODS,
  createLocalSignerClient,
  createReadClient,
  createWalletClient,
  describeTransaction,
  errorMessage,
  getBalance,
  newRequestId,
  probeContract,
  readRequestRecord,
  readStats,
  requestWalletAddress,
  ensureStudioFunds,
  ensureWalletChain,
  submitVerification,
  waitForRequestRecord,
  type Client,
  type Eip1193Provider,
  type RequestRecord,
  type TransactionHash,
  type VerificationStats,
  type WalletAddress,
} from "@/lib/genlayer";
import {
  POLL_INTERVAL_MS,
  POLL_TIMEOUT_MS,
  RequestPoller,
  type PollUpdate,
} from "@/lib/request-poller";
import { isNetworkKey, networkInfo, type NetworkKey } from "@/lib/networks";
import {
  DEFAULT_NETWORK,
  defaultContractAddress,
} from "@/lib/deployment";

const STORAGE = {
  defaults: "glcv:defaults",
  network: "glcv:network",
  contract: (network: NetworkKey) => `glcv:contract:${network}`,
  signerKey: "glcv:signer-key",
};

const DEFAULTS_VERSION = "public-studio-v1";

const STATS_AUTO_REFRESH_MS = 30_000;
const BUSY_STAGES = ["signing", "submitted", "consensus", "decided"];

function readStoredNetwork(): NetworkKey | null {
  try {
    const value = localStorage.getItem(STORAGE.network);
    return isNetworkKey(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * Turn one poller update into a patch for the card it owns.
 * Keys the update does not carry are left untouched; a reset clears the card.
 */
function viewPatch(update: PollUpdate): Partial<VerifyRequestView> {
  const patch: Partial<VerifyRequestView> = {
    stage: update.stage,
    attempts: update.attempts,
  };
  if (update.hash !== undefined) patch.hash = update.hash;
  if (update.statusName !== undefined) patch.statusName = update.statusName;
  if (update.phaseLabel !== undefined) patch.phaseLabel = update.phaseLabel;
  if (update.executionResult !== undefined) patch.executionResult = update.executionResult;
  if (update.recordState !== undefined) patch.recordState = update.recordState;
  if (update.record !== undefined) patch.record = update.record;
  if (update.error !== undefined) patch.error = update.error;
  if (update.finishedAt !== undefined) patch.finishedAt = update.finishedAt;
  if (update.stage === "reset") {
    // Reset is the one transition that must forget the old card state.
    patch.error = undefined;
    patch.record = undefined;
    patch.recordState = "waiting";
  }
  return patch;
}

export function VerifierApp() {
  const [hydrated, setHydrated] = useState(false);
  const [network, setNetwork] = useState<NetworkKey>(DEFAULT_NETWORK);
  const [readClient, setReadClient] = useState<Client | null>(null);

  const [wallet, setWallet] = useState<WalletSummary | null>(null);
  const [signerClient, setSignerClient] = useState<Client | null>(null);
  const [balance, setBalance] = useState<bigint | undefined>(undefined);
  const [connecting, setConnecting] = useState(false);
  const [signerReady, setSignerReady] = useState(false);
  const [connectionInfo, setConnectionInfo] = useState<string | null>(null);
  const [connectionWarning, setConnectionWarning] = useState<string | null>(null);

  const [contractAddress, setContractAddress] = useState("");
  const [probe, setProbe] = useState<ProbeState>({ state: "idle" });
  const [stats, setStats] = useState<StatsState>({ state: "idle" });

  /** Every submission, in the order they were started; each owns its request_id. */
  const [requests, setRequests] = useState<VerifyRequestView[]>([]);
  const [drawerOpen, setDrawerOpen] = useState(false);

  const providerRef = useRef<Eip1193Provider | null>(null);
  const privateKeyRef = useRef<`0x${string}` | null>(null);
  /** Bumped whenever the connection/network/contract changes: old pollers stop. */
  const sessionRef = useRef(0);
  const statsSeq = useRef(0);
  const autoSignerStarted = useRef(false);
  /** Serializes broadcasting only, so concurrent submits never share a nonce. */
  const writeQueueRef = useRef<Promise<unknown>>(Promise.resolve());
  /** One bounded poller per request_id. */
  const pollersRef = useRef<Map<string, RequestPoller>>(new Map());

  const addressReady = ADDRESS_PATTERN.test(contractAddress);
  // Writes need a signer and a contract whose schema proves the request_id API.
  const canWrite = Boolean(signerClient && signerReady && addressReady && probe.state === "ok");

  const updateRequest = useCallback(
    (requestId: string, patch: Partial<VerifyRequestView>) => {
      setRequests((previous) =>
        previous.map((request) =>
          request.requestId === requestId ? { ...request, ...patch } : request,
        ),
      );
    },
    [],
  );

  const requestsRef = useRef<VerifyRequestView[]>(requests);
  useEffect(() => {
    requestsRef.current = requests;
  }, [requests]);

  const disposePollers = useCallback(() => {
    for (const poller of pollersRef.current.values()) poller.dispose();
    pollersRef.current.clear();
  }, []);

  // Leaving the page stops every poller: no state updates after unmount.
  useEffect(() => {
    return () => {
      sessionRef.current += 1;
      for (const poller of pollersRef.current.values()) poller.dispose();
      pollersRef.current.clear();
    };
  }, []);

  const cancelInFlight = useCallback(
    (message: string) => {
      sessionRef.current += 1;
      disposePollers();
      setRequests((previous) =>
        previous.map((request) =>
          BUSY_STAGES.includes(request.stage)
            ? { ...request, stage: "failed", error: message, finishedAt: Date.now() }
            : request,
        ),
      );
    },
    [disposePollers],
  );

  /* ---------------------------------------------------------------- hydration */
  useEffect(() => {
    try {
      const defaults = localStorage.getItem(STORAGE.defaults);
      if (defaults !== DEFAULTS_VERSION) {
        localStorage.setItem(STORAGE.defaults, DEFAULTS_VERSION);
        localStorage.setItem(STORAGE.network, DEFAULT_NETWORK);
        setNetwork(DEFAULT_NETWORK);
        setHydrated(true);
        return;
      }
    } catch {
      /* storage can be unavailable in private modes */
    }
    const stored = readStoredNetwork();
    if (stored) setNetwork(stored);
    setHydrated(true);
  }, []);

  useEffect(() => {
    if (!hydrated) return;
    try {
      localStorage.setItem(STORAGE.network, network);
    } catch {
      /* storage can be unavailable in private modes */
    }
  }, [hydrated, network]);

  /* -------------------------------------------------------------- read client */
  useEffect(() => {
    let cancelled = false;
    setReadClient(null);
    createReadClient(network)
      .then((client) => {
        if (!cancelled) setReadClient(client);
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setStats({ state: "error", message: `Could not reach ${networkInfo(network).label}: ${errorMessage(error)}` });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [network]);

  /* -------------------------------------------- contract address per network */
  useEffect(() => {
    if (!hydrated) return;
    let stored = "";
    try {
      stored = localStorage.getItem(STORAGE.contract(network)) ?? "";
    } catch {
      stored = "";
    }
    const fallback = defaultContractAddress(network);
    setContractAddress(ADDRESS_PATTERN.test(stored) ? stored : fallback);
    setProbe({ state: "idle" });
    setStats({ state: "idle" });
  }, [hydrated, network]);

  /* ------------------------------------------------------------ stats loading */
  const refreshStats = useCallback(
    async (addressArg?: string, clientArg?: Client): Promise<VerificationStats | null> => {
      const address = addressArg ?? contractAddress;
      const client = clientArg ?? readClient;
      if (!client || !ADDRESS_PATTERN.test(address)) {
        setStats({ state: "idle" });
        return null;
      }
      const seq = ++statsSeq.current;
      setStats((previous) => (previous.state === "ready" ? previous : { state: "loading" }));
      try {
        const data = await readStats(client, address as WalletAddress);
        if (seq === statsSeq.current) setStats({ state: "ready", data });
        return data;
      } catch (error) {
        if (seq === statsSeq.current) {
          setStats({ state: "error", message: errorMessage(error) });
        }
        return null;
      }
    },
    [contractAddress, readClient],
  );

  useEffect(() => {
    if (!readClient || !addressReady) return;
    void refreshStats();
    const id = setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState === "visible") {
        void refreshStats();
      }
    }, STATS_AUTO_REFRESH_MS);
    return () => clearInterval(id);
  }, [readClient, addressReady, refreshStats]);

  /* -------------------------------------------------------------- schema probe */
  const checkContract = useCallback(
    async (addressArg?: string) => {
      const address = addressArg ?? contractAddress;
      if (!readClient || !ADDRESS_PATTERN.test(address)) return;
      setProbe({ state: "checking" });
      try {
        const result = await probeContract(readClient, address as WalletAddress);
        if (!result.hasVerify) {
          setProbe({
            state: "error",
            message: `Contract found, but it has no ${CONTRACT_METHODS.write}() method (${result.methods.length} methods).`,
          });
          return;
        }
        if (!result.hasRequestResult) {
          setProbe({
            state: "error",
            message:
              `This contract was deployed from an older contract.py: it has ${CONTRACT_METHODS.write}() but no ` +
              `${CONTRACT_METHODS.readRequest}()/request_id binding. Deploy the current contract.py again, then save the new address.`,
          });
          return;
        }
        setProbe({ state: "ok", methods: result.methods });
      } catch (error) {
        setProbe({ state: "error", message: `Could not read the schema: ${errorMessage(error)}` });
      }
    },
    [contractAddress, readClient],
  );

  useEffect(() => {
    if (!readClient || !addressReady) return;
    void checkContract(contractAddress);
  }, [readClient, addressReady, contractAddress, checkContract]);

  /* ------------------------------------------------------------------ balance */
  useEffect(() => {
    if (!readClient || !wallet) {
      setBalance(undefined);
      return;
    }
    let cancelled = false;
    getBalance(readClient, wallet.address)
      .then((value) => {
        if (!cancelled) setBalance(value);
      })
      .catch(() => {
        if (!cancelled) setBalance(undefined);
      });
    return () => {
      cancelled = true;
    };
  }, [readClient, wallet]);

  /* ------------------------------------------------------------------ connect */
  async function connectBrowserWallet() {
    setConnecting(true);
    setConnectionInfo(null);
    setConnectionWarning(null);
    try {
      const provider = (window as unknown as { ethereum?: Eip1193Provider }).ethereum;
      if (!provider) {
        setConnectionWarning(
          "No browser wallet detected. Install MetaMask, or continue with the throwaway test signer.",
        );
        return;
      }
      const address = await requestWalletAddress(provider);
      if (!address) {
        setConnectionWarning("The wallet did not return an account.");
        return;
      }
      const client = await createWalletClient(network, address, provider);
      const switchWarning = await ensureWalletChain(provider, network);

      providerRef.current = provider;
      privateKeyRef.current = null;
      cancelInFlight("Canceled: the signer changed.");
      setSignerClient(client);
      setWallet({ kind: "wallet", address });
      setSignerReady(false);

      let fundWarning: string | null = null;
      if (network === "studionet") {
        try {
          const funded = await ensureStudioFunds(address);
          setBalance(funded);
        } catch (fundError) {
          fundWarning = `Wallet connected, but Studio funding did not finish: ${errorMessage(fundError)}`;
        }
      }
      setSignerReady(true);

      if (switchWarning) {
        setConnectionWarning(
          `Wallet connected, but switching to ${networkInfo(network).label} did not finish: ${switchWarning}`,
        );
      } else if (fundWarning) {
        setConnectionWarning(fundWarning);
        setConnectionInfo(`Connected on ${networkInfo(network).label}.`);
      } else {
        setConnectionInfo(`Connected on ${networkInfo(network).label}.`);
      }
    } catch (error) {
      setConnectionWarning(errorMessage(error));
    } finally {
      setConnecting(false);
    }
  }

  async function useTestSigner() {
    setConnecting(true);
    setConnectionInfo(null);
    setConnectionWarning(null);
    try {
      let storedKey: `0x${string}` | null = null;
      try {
        const raw = sessionStorage.getItem(STORAGE.signerKey);
        if (raw && /^0x[0-9a-fA-F]{64}$/.test(raw)) storedKey = raw as `0x${string}`;
      } catch {
        storedKey = null;
      }

      const { client, address, privateKey } = await createLocalSignerClient(network, storedKey ?? undefined);
      try {
        sessionStorage.setItem(STORAGE.signerKey, privateKey);
      } catch {
        /* ignore */
      }

      providerRef.current = null;
      privateKeyRef.current = privateKey;
      cancelInFlight("Canceled: the signer changed.");
      setSignerClient(client);
      setWallet({ kind: "local", address });
      setSignerReady(false);
      if (network === "studionet") {
        try {
          const funded = await ensureStudioFunds(address);
          setBalance(funded);
          setConnectionInfo("Ready. Studio funded a throwaway signer for this tab.");
        } catch (fundError) {
          setConnectionInfo("Throwaway signer created for this tab.");
          setConnectionWarning(
            `Could not auto-fund this Studio signer: ${errorMessage(fundError)}`,
          );
        }
      } else {
        setConnectionInfo(
          "Throwaway signer created for this tab. Fund it from the faucet if the balance is zero.",
        );
      }
      setSignerReady(true);
    } catch (error) {
      setConnectionWarning(errorMessage(error));
    } finally {
      setConnecting(false);
    }
  }

  // First-time Studio visitors should be able to submit immediately.
  useEffect(() => {
    if (!hydrated || wallet || connecting || autoSignerStarted.current) return;
    if (network !== "studionet") return;
    autoSignerStarted.current = true;
    void useTestSigner();
    // useTestSigner closes over the current network; re-run only when those gates change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hydrated, wallet, connecting, network]);

  function disconnect() {
    providerRef.current = null;
    privateKeyRef.current = null;
    try {
      sessionStorage.removeItem(STORAGE.signerKey);
    } catch {
      /* ignore */
    }
    cancelInFlight("Canceled: the signer was disconnected.");
    setSignerClient(null);
    setWallet(null);
    setSignerReady(false);
    setBalance(undefined);
    setConnectionInfo(null);
    setConnectionWarning(null);
  }

  /* ---------------------------------------------------------- network switch */
  async function changeNetwork(next: NetworkKey) {
    if (next === network) return;
    cancelInFlight("Canceled: the network changed before this request finished.");
    setNetwork(next);
    setBalance(undefined);
    setConnectionInfo(null);
    setConnectionWarning(null);

    if (!wallet) {
      setSignerClient(null);
      return;
    }

    try {
      if (wallet.kind === "local" && privateKeyRef.current) {
        const { client, address } = await createLocalSignerClient(next, privateKeyRef.current);
        setSignerClient(client);
        setWallet({ kind: "local", address });
        setSignerReady(false);
        if (next === "studionet") {
          try {
            const funded = await ensureStudioFunds(address);
            setBalance(funded);
          } catch (fundError) {
            setConnectionWarning(`Could not auto-fund this Studio signer: ${errorMessage(fundError)}`);
          }
        }
        setSignerReady(true);
      } else if (wallet.kind === "wallet" && providerRef.current) {
        const client = await createWalletClient(next, wallet.address, providerRef.current);
        const warning = await ensureWalletChain(providerRef.current, next);
        setSignerClient(client);
        setSignerReady(false);
        if (next === "studionet") {
          try {
            const funded = await ensureStudioFunds(wallet.address);
            setBalance(funded);
          } catch (fundError) {
            setConnectionWarning(`Could not auto-fund this Studio wallet: ${errorMessage(fundError)}`);
          }
        }
        setSignerReady(true);
        if (warning) setConnectionWarning(`Network switch: ${warning}`);
      }
    } catch (error) {
      setConnectionWarning(errorMessage(error));
      setSignerClient(null);
    }
  }

  /* --------------------------------------------------------------- save address */
  function saveAddress(address: WalletAddress | null) {
    cancelInFlight("Canceled: the contract address changed before this request finished.");
    const next = address ?? defaultContractAddress(network);
    setContractAddress(next);
    setProbe({ state: "idle" });
    try {
      if (address && address.toLowerCase() !== defaultContractAddress(network).toLowerCase()) {
        localStorage.setItem(STORAGE.contract(network), address);
      } else {
        localStorage.removeItem(STORAGE.contract(network));
      }
    } catch {
      /* ignore */
    }
    if (!next) setStats({ state: "idle" });
  }

  /* ------------------------------------------------------------- poller factory */
  const createPoller = useCallback(
    (requestId: string, url: string, keyword: string, hash?: string): RequestPoller | null => {
      const client = readClient;
      const address = contractAddress;
      if (!client || !ADDRESS_PATTERN.test(address)) return null;

      const session = sessionRef.current;
      const poller = new RequestPoller({
        requestId,
        url,
        keyword,
        hash,
        intervalMs: POLL_INTERVAL_MS,
        readTransaction: async (hash) =>
          describeTransaction(await client.getTransaction({ hash: hash as TransactionHash })),
        // Short retry window: a just-finalized transaction may need a moment
        // before its record is readable through the RPC node.
        readRecord: (id) => waitForRequestRecord(client, address as WalletAddress, id),
        isActive: () => session === sessionRef.current,
        onUpdate: (update) => {
          if (session !== sessionRef.current) return;
          updateRequest(requestId, viewPatch(update));
          if (update.stage === "finalized" || update.recordState === "ready") {
            void refreshStats(address, client);
          }
        },
      });
      pollersRef.current.set(requestId, poller);
      return poller;
    },
    [contractAddress, readClient, refreshStats, updateRequest],
  );

  /** Re-create the poller for a card whose poller is gone (e.g. after a reset). */
  const pollerFor = useCallback(
    (request: VerifyRequestView): RequestPoller | null => {
      const existing = pollersRef.current.get(request.requestId);
      if (existing) return existing;
      // Re-attach to the transaction this card already has; never a new one.
      return createPoller(request.requestId, request.url, request.keyword, request.hash);
    },
    [createPoller],
  );

  /* ------------------------------------------------------- record reader helper */
  const readRecordFor = useCallback(
    async (requestId: string) => {
      const client = readClient;
      const address = contractAddress;
      if (!client || !ADDRESS_PATTERN.test(address)) return null;
      const poller = pollersRef.current.get(requestId);
      if (poller) {
        // The poller applies the same request_id / url / condition guard.
        return poller.readRecordNow();
      }
      updateRequest(requestId, { recordState: "loading" });
      try {
        const record = await readRequestRecord(client, address as WalletAddress, requestId);
        if (!record) {
          updateRequest(requestId, { recordState: "missing" });
          return null;
        }
        const request = requestsRef.current.find((item) => item.requestId === requestId);
        if (record.requestId !== requestId) {
          updateRequest(requestId, {
            recordState: "missing",
            error: `The contract returned a record for a different request_id (${record.requestId}); it is not shown here.`,
          });
          return null;
        }
        if (request && (record.url !== request.url || record.keyword !== request.keyword)) {
          updateRequest(requestId, {
            recordState: "missing",
            error: "The record's url/condition does not match this submission; it is not shown here.",
          });
          return null;
        }
        updateRequest(requestId, { record, recordState: "ready" });
        return record;
      } catch (error) {
        updateRequest(requestId, { recordState: "missing", error: errorMessage(error) });
        return null;
      }
    },
    [contractAddress, readClient, updateRequest],
  );

  /** Manual re-read of one request's own record (On-chain state or a request card). */
  const lookupRequest = useCallback(
    async (requestId: string): Promise<RequestRecord | null> => {
      const client = readClient;
      if (!client || !addressReady) return null;
      return readRequestRecord(client, contractAddress as WalletAddress, requestId.trim());
    },
    [addressReady, contractAddress, readClient],
  );

  /* ------------------------------------------------------------------- verify */
  async function handleVerify(url: string, keyword: string) {
    if (!readClient || !signerClient || !addressReady) return;

    // One fresh id per submission, created before the transaction is signed.
    const requestId = newRequestId();
    const session = sessionRef.current;

    const request: VerifyRequestView = {
      requestId,
      url,
      keyword,
      createdAt: Date.now(),
      stage: "signing",
      recordState: "waiting",
      startedAt: Date.now(),
      attempts: 0,
      phaseLabel: "Waiting for the signature",
    };
    setRequests((previous) => [request, ...previous]);

    // The poller is created before submission so the card can take its first
    // update the moment the hash exists.
    const poller = createPoller(requestId, url, keyword);

    let hash: `0x${string}` | undefined;

    try {
      // Broadcasting is queued so concurrent submits cannot reuse a nonce; the
      // tracking below still runs per request, in parallel.
      const task = writeQueueRef.current.then(() =>
        submitVerification(
          signerClient,
          contractAddress as WalletAddress,
          url,
          keyword,
          requestId,
        ),
      );
      writeQueueRef.current = task.then(
        () => undefined,
        () => undefined,
      );
      hash = await task;
      if (session !== sessionRef.current) return;

      updateRequest(requestId, {
        stage: "submitted",
        hash,
        statusName: "SUBMITTED",
        startedAt: Date.now(),
        phaseLabel: "Submitted to the network",
      });

      // Bounded polling: the poller stops on its own and enters `expired`,
      // where the card offers "Resume polling" / "Reset request".
      if (poller) void poller.begin(hash);
    } catch (error) {
      if (session !== sessionRef.current) return;
      updateRequest(requestId, {
        stage: "failed",
        hash,
        error: errorMessage(error),
        finishedAt: Date.now(),
        recordState: "missing",
      });
    }
  }

  /* ------------------------------------------------------ resume / reset cards */
  function resumeRequest(requestId: string) {
    const request = requestsRef.current.find((item) => item.requestId === requestId);
    if (!request) return;
    const poller = pollerFor(request);
    if (!poller) {
      updateRequest(requestId, {
        error: "Connect a read client and a verified contract address to resume polling.",
      });
      return;
    }
    updateRequest(requestId, { error: undefined, finishedAt: undefined });
    void poller.resume();
  }

  function resetRequest(requestId: string) {
    const request = requestsRef.current.find((item) => item.requestId === requestId);
    if (!request) return;
    const poller = pollersRef.current.get(requestId) ?? pollerFor(request);
    if (poller) {
      poller.reset();
    } else {
      updateRequest(requestId, {
        stage: "reset",
        recordState: "waiting",
        record: undefined,
        error: undefined,
        phaseLabel: "Tracking reset for this card.",
      });
    }
  }

  const inFlight = requests.filter((request) => BUSY_STAGES.includes(request.stage)).length;
  const finished = requests.length - inFlight;

  return (
    <div className="space-y-4">
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1.1fr)_minmax(0,0.9fr)]">
        <div className="space-y-4">
          <section className="card card-pad">
            <div className="mb-4 flex items-start justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold text-white">Verify a web page</h2>
                <p className="mt-1 text-xs leading-relaxed text-mist-500">
                  Write{" "}
                  <span className="mono text-mist-300">
                    verify_url_keyword(url, condition, request_id)
                  </span>{" "}
                  on the contract. Every submission gets its own request id, so its result is
                  read back by that id alone.
                </p>
              </div>
              <span className="pill border-iris-400/30 bg-iris-500/10 text-iris-300">write</span>
            </div>
            <VerifyForm onSubmit={handleVerify} ready={canWrite} />
          </section>

          <section className="space-y-3">
            <div className="flex items-center justify-between gap-2 px-1">
              <h2 className="text-sm font-semibold text-white">
                Requests
                <span className="ml-2 text-[11px] font-normal text-mist-500">
                  {requests.length === 0
                    ? "none yet"
                    : `${requests.length} · ${inFlight} in flight · ${finished} finished`}
                </span>
              </h2>
              {requests.length > 0 ? (
                <button
                  type="button"
                  className="btn-quiet"
                  onClick={() => {
                    for (const [requestId, poller] of pollersRef.current) {
                      const item = requestsRef.current.find((request) => request.requestId === requestId);
                      if (item && !BUSY_STAGES.includes(item.stage)) {
                        poller.dispose();
                        pollersRef.current.delete(requestId);
                      }
                    }
                    setRequests((previous) =>
                      previous.filter((item) => BUSY_STAGES.includes(item.stage)),
                    );
                  }}
                  disabled={finished === 0}
                >
                  Clear finished
                </button>
              ) : null}
            </div>

            <p className="px-1 text-[11px] leading-relaxed text-mist-600">
              Each card polls its own transaction for about{" "}
              {Math.round(POLL_TIMEOUT_MS / 60_000)} minutes. When that window ends without
              finality, the card stops and offers <span className="text-mist-300">Resume polling</span>{" "}
              or <span className="text-mist-300">Reset request</span> — the transaction is never
              resubmitted.
            </p>

            {requests.length === 0 ? (
              <p className="card card-pad text-xs leading-relaxed text-mist-500">
                No submissions yet. Each one is tracked on its own: submit the same URL and
                condition twice and both results stay separate.
              </p>
            ) : (
              requests.map((request) => (
                <TransactionPanel
                  key={request.requestId}
                  request={request}
                  network={network}
                  onReadRecord={(requestId) => void readRecordFor(requestId)}
                  onResume={resumeRequest}
                  onReset={resetRequest}
                  onDismiss={(requestId) => {
                    pollersRef.current.get(requestId)?.dispose();
                    pollersRef.current.delete(requestId);
                    setRequests((previous) =>
                      previous.filter((item) => item.requestId !== requestId),
                    );
                  }}
                />
              ))
            )}
          </section>
        </div>

        <div className="space-y-4">
          <ConnectionPanel
            network={network}
            onNetworkChange={changeNetwork}
            wallet={wallet}
            balance={balance}
            connecting={connecting}
            onConnectWallet={connectBrowserWallet}
            onUseTestSigner={useTestSigner}
            onDisconnect={disconnect}
            info={connectionInfo}
            warning={connectionWarning}
          />

          <ContractPanel
            network={network}
            address={contractAddress}
            probe={probe}
            onSave={saveAddress}
            onCheck={() => void checkContract()}
            onOpenSource={() => setDrawerOpen(true)}
          />

          <StatsPanel
            status={stats}
            onRefresh={() => void refreshStats()}
            onLookup={lookupRequest}
            disabled={!addressReady || !readClient}
            network={network}
            address={contractAddress}
          />
        </div>
      </div>

      <ContractDrawer open={drawerOpen} onClose={() => setDrawerOpen(false)} />
    </div>
  );
}
