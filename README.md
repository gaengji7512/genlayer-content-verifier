# GenLayer Content Verifier

An Intelligent Contract on **GenLayer** that verifies live web pages with decentralized AI
consensus — plus a production frontend that runs the full transaction lifecycle in the
browser.

A caller submits a URL, a condition, and a **request id**. Every validator independently
fetches the page, renders it to text, and asks an LLM whether the page satisfies that
condition. The verdict is written to contract state **under that request id** only when the
validators agree, and it is read back with `get_request_result(request_id)`. No oracle, no
API key, no single server to trust — and no shared "latest result" that could show one
caller another caller's verdict.

<p align="center">
  <img src="public/logo.png" width="140" alt="Content Verifier logo" />
</p>

## Public deployment

The hosted app at <https://genlayer-content-verifier.vercel.app> talks to **one**
shared contract. A first-time visitor does not paste an address.

| | |
| --- | --- |
| Network | GenLayer Studio (`studionet`, chain ID 61999) |
| RPC | `https://studio.genlayer.com/api` |
| Contract | [`0x5AfE10e67b8A20Dff65c62dc365a8cf3Bd9b5DeE`](https://explorer-studio.genlayer.com/address/0x5AfE10e67b8A20Dff65c62dc365a8cf3Bd9b5DeE) |
| Deploy tx | [`0x2ae6def8d8cbe56d7735ce17ddee4388716996d87a373f2825cd280fddcce2e7`](https://explorer-studio.genlayer.com/tx/0x2ae6def8d8cbe56d7735ce17ddee4388716996d87a373f2825cd280fddcce2e7) |
| Explorer | <https://explorer-studio.genlayer.com/address/0x5AfE10e67b8A20Dff65c62dc365a8cf3Bd9b5DeE> |

**Why Studio, not Bradbury.** Reviewers need a contract a stranger can actually
write to. Bradbury's public faucet currently requires a GitHub account older
than three months, a public repo, and a captcha, then a wallet claim — that is
not realistic zero-setup use. Studionet lets the app create a throwaway signer
and credit simulator GEN through the Studio RPC (`sim_fundAccount`) with no
purchase. Studionet state is temporary; this address is the canonical one while
it remains readable on the Studio RPC and explorer. Bradbury is still available
as an advanced network/address override.

The frontend defaults to this network and address. An advanced override remains
in the Contract panel if you want to point at your own deployment.

## Portal review feedback → what changed

The `Projects` review on GenLayer Portal asked for request-specific results, a resume/reset
path when polling expires, and explicit page-size overflow handling, each with tests in the
source code.

| # | Review requirement | How this repository satisfies it | Where |
| --- | --- | --- | --- |
| 1 | Every shown result must be tied to a specific transaction/request, so concurrent submissions cannot replace or hide one another | `verify_url_keyword(url, target_keyword, request_id)` writes the full verdict into `records[request_id]` (`TreeMap[str, str]`) and reverts `request_id is already recorded` **before fetching** on reuse. `get_request_result(request_id)` reads exactly that record; `get_stats()` keeps counters only. The UI creates a `crypto.randomUUID()` per submit, keeps one card per request, and refuses any record whose `request_id`, `url` or condition differs. | `contract.py`, `src/components/verifier-app.tsx`, `src/lib/request-poller.ts` |
| 2 | When polling expires, offer a resume or reset path | Polling is bounded by explicit constants (`POLL_INTERVAL_MS` 3 s × `MAX_POLL_ATTEMPTS` 100 → `POLL_TIMEOUT_MS` 5 min). A window that ends without finality puts **that card** into `expired` with three explicit actions: **Resume polling** (same request id and transaction hash, a fresh bounded window, nothing re-sent), **Check record now** (`get_request_result(request_id)`), and **Reset request** (stops the loop, clears the card, no new transaction). | `src/lib/request-poller.ts`, `src/components/tx-timeline.tsx` |
| 3 | Do not judge a full-page condition from an implicitly truncated prefix; implement page-size overflow explicitly | There is no `text[:MAX]` slice. `_load_page_text` normalizes the page and then **reverts** with `page_too_large: … N characters … limit …` when the text exceeds `MAX_PAGE_CHARS` (12,000), *before* any LLM call. A page at or below the limit is judged on its complete text. The limit is published on-chain by `get_limits()`. | `contract.py`, `src/lib/request-poller.ts` (UI copy), `tests/test_page_size_limit.py` |
| 4 | Add checks for concurrent requests, polling expiry and page-size overflow | 33 direct-VM contract tests + 18 poller state-machine tests, all in `tests/`, all runnable with the commands below. | `tests/` |

Contract state after two identical submissions is therefore:

```
records["a1b2…"] = {"content_fingerprint":"9f1c…","matched_count":1,"matches":true,
                    "page_chars":348,"reason":"…","request_id":"a1b2…","seq":1,
                    "target_keyword":"AIRDROP","url":"https://example.com",
                    "verified_count":1}
records["c3d4…"] = { … "seq":2,"verified_count":2,"matched_count":2 }
get_stats()      = {"verified_count":2,"matched_count":2}
get_limits()     = {"max_url_len":2048,"max_keyword_len":500,"max_request_id_len":128,
                    "max_page_chars":12000,"max_reason_chars":400,"request_result":"json"}
```

## Deploy the app

The frontend in this repository deploys to Vercel with zero configuration.

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fgaengji7512%2Fgenlayer-content-verifier)

- **App**: deploy the repository root to Vercel (framework auto-detected as Next.js).
- **Contract**: the hosted app uses the public Studio deployment above. You can still deploy your own — see [Deploying the contract](#deploying-the-contract).
- **Health check**: `GET /api/health` → `{"status":"ok","contract":"ContentVerifier","network":"studionet","address":"0x5AfE10e67b8A20Dff65c62dc365a8cf3Bd9b5DeE",...}`.
- **Analytics**: Vercel Web Analytics (`@vercel/analytics`) records visits.

## What it does

| Capability | How |
| --- | --- |
| Read a live web page on-chain | `gl.nondet.web.render(url, mode="text")` inside the non-deterministic block |
| Judge it with an LLM | `gl.nondet.exec_prompt(..., response_format="json")` returns `{matches, reason}` |
| Agree without trusting one node | `gl.vm.run_nondet_unsafe(leader_fn, validator_fn)` — validators re-run the task |
| Keep a portable, per-request record | `records[request_id]` holds the verdict; `verified_count` / `matched_count` are aggregates |
| Refuse oversized pages explicitly | a page over 12,000 characters reverts `page_too_large` instead of being judged from a prefix |

Typical uses: quest and bounty verification ("does this post contain the required
hashtag?"), grant and milestone checks, listing moderation, and any workflow that needs a
public, reproducible answer to "does this page say X?" — with an auditable answer per
submission.

## Architecture

```
┌──────────────────────────┐     genlayer-js      ┌─────────────────────────────┐
│  Next.js frontend (this  │  ───────────────▶    │  GenLayer RPC               │
│  repo)                   │                      │  (Studio or Bradbury)       │
│  · wallet / test signer  │  ◀───────────────    │                             │
│  · verify form           │   tx lifecycle       │  ConsensusMain / Validators │
│  · per-request cards     │                      │        │                    │
└──────────────────────────┘                      │        ▼                    │
                                                  │  ContentVerifier contract   │
                                                  │  (contract.py)              │
                                                  └─────────────────────────────┘
```

Inside a `verify_url_keyword` call:

1. **Validate** — the URL must be an absolute public `http(s)` URL (localhost, link-local
   and private hosts are rejected), the condition must be non-empty, the request id must be
   a 1–128 character ASCII token (`A-Z a-z 0-9 - _ . :`), and it must not already exist.
2. **Load** — renders the page to text, normalizes it, and either reverts as
   `page has no readable text content` (< 20 chars) or as `page_too_large` (> 12,000 chars).
   Nothing is sliced: the LLM only ever sees the complete page text.
3. **Leader** — builds a strict prompt, parses `{"matches": bool, "reason": str}`, and
   fingerprints the judged text plus records its character count.
4. **Validators** — each re-runs the same task and accepts only when its own `matches`
   boolean equals the leader's. The free-text reason, fingerprint and page size are stored
   for humans but are never part of the comparison.
5. **Write** — on agreement the contract writes the record under `request_id` and
   increments the counters. A failed fetch, oversized page, malformed verdict or duplicate
   id reverts the call, so bad input never mutates state.

## Repository layout

```
contract.py                       Intelligent contract (GenLayer Python), class ContentVerifier
src/app/                          Next.js App Router pages, layout, /api/health
src/components/                   UI: verify form, connection, contract, per-request cards, stats
src/lib/genlayer.ts               genlayer-js client + request-scoped read/write helpers
src/lib/request-poller.ts         Bounded polling state machine (expired / resume / reset)
src/lib/networks.ts               Network metadata (Studio, Bradbury), explorer links
src/lib/contract-source.ts        Generated copy of contract.py for the in-app viewer
scripts/sync-contract.mjs         Regenerates contract-source.ts before dev/build
scripts/verify_concurrent_requests.mjs  Optional on-chain concurrency check (see below)
tests/test_request_isolation.py   Direct-VM tests: per-request binding, concurrency, duplicate ids
tests/test_page_size_limit.py     Direct-VM tests: explicit page-size overflow (page_too_large)
tests/request-poller.test.ts      Polling expiry, resume, reset, record-integrity tests
public/logo.png                   512×512 project logo
```

## Contract API

| Method | Type | Signature | Returns |
| --- | --- | --- | --- |
| `verify_url_keyword` | write | `verify_url_keyword(url: str, target_keyword: str, request_id: str) -> bool` | Consensus boolean; writes `records[request_id]` and increments the counters |
| `get_request_result` | view | `get_request_result(request_id: str) -> str` | JSON record of exactly that submission, or `""` when the id was never recorded |
| `get_stats` | view | `get_stats() -> dict` | `verified_count`, `matched_count` (aggregates only) |
| `get_limits` | view | `get_limits() -> dict` | The explicit limits this deployment enforces, including `max_page_chars` |

Record JSON: `request_id`, `url`, `target_keyword`, `matches`, `reason`,
`content_fingerprint`, `page_chars`, `seq`, `verified_count`, `matched_count`.

`target_keyword` is a keyword, a phrase, or a short yes/no condition. Pages in any language
are judged by meaning rather than exact spelling.

## Frontend

- **Two wallet paths** — connect an injected EIP-1193 wallet (MetaMask and compatible), or
  generate a throwaway signer with `createAccount()` that lives only in the current tab.
- **Zero-setup default** — the console opens on GenLayer Studio with the public
  ContentVerifier already selected, creates a throwaway signer, and funds it
  with simulator GEN. Bradbury remains available as an advanced network.
- **Two networks** — GenLayer Studio (default) and Bradbury testnet, switchable at any
  time; a custom contract address is remembered per network in `localStorage`.
- **A request card per submission** — each submit gets a `crypto.randomUUID()` request id,
  shown on its card with copy button, its own transaction hash and its own lifecycle. You
  can submit again (same URL and condition included) while earlier requests are still
  running; cards never merge or overwrite each other. Broadcasting is serialised only to
  avoid a wallet nonce clash — tracking stays per request.
- **Verdicts come from that request's record** — after finality the UI calls
  `get_request_result(request_id)` and displays the record only if its `request_id`, `url`
  and condition match the submission. If the record is absent it says so and offers
  **Read again**; it never substitutes another request's verdict.
- **Bounded polling with a way out** — each card polls its own transaction with
  `POLL_INTERVAL_MS` × `MAX_POLL_ATTEMPTS` (≈5 minutes). When that window ends without
  finality the card enters **polling expired**, keeps its request id and hash, and offers:
  - **Resume polling** — continues with the *same* request id and transaction hash in a new
    bounded window; nothing is re-sent and no new request id is created.
  - **Check record now** — reads `get_request_result(request_id)` directly, because the
    verdict may already be on-chain even though polling gave up.
  - **Reset request** — stops the loop, clears the card's tracking state and leaves it
    readable (`Read record`) or dismissable (`Dismiss`). No transaction is sent.
- **On-chain state panel** — aggregate counters plus a `request_id` lookup that reads any
  single record with `get_request_result`.
- **Contract guardrails** — the address is checked with `getContractSchema`; a deployment
  that lacks `get_request_result` is flagged as an older `contract.py` that must be
  redeployed before writes are enabled.
- **No secrets in the build** — every GenLayer call is made from the browser with
  `genlayer-js`; the app needs no server-side keys.

### Network settings

| Network | Chain ID | RPC | Explorer |
| --- | --- | --- | --- |
| GenLayer Studio (default) | 61999 | `https://studio.genlayer.com/api` | `https://explorer-studio.genlayer.com` |
| Bradbury Testnet | 4221 | `https://rpc.bradbury.genlayer.com` | `https://scan.bradbury.genlayer.com` |

Studio writes use simulator GEN. The app funds a throwaway signer automatically.
Bradbury writes pay fees in testnet GEN. Fund a fresh signer at
`https://testnet-faucet.genlayer.foundation`.

## Local development

Requirements: Node.js 20+ and npm (Node 22 for the TypeScript test runner), Python 3.10+
for the contract tests.

```bash
npm install
npm run dev          # http://localhost:3000
```

Other scripts:

```bash
npm run lint:contract   # genvm-lint check contract.py
npm test                # contract tests + poller tests
npm run test:contract   # python3 -m pytest tests -v
npm run test:poller     # node --test --experimental-strip-types tests/request-poller.test.ts
npm run typecheck       # tsc --noEmit
npm run build           # production build (runs sync:contract first)
npm start               # serve the production build
```

`npm run dev` and `npm run build` both regenerate `src/lib/contract-source.ts` from
`contract.py`, so the in-app source viewer can never drift from the deployed contract.

## Reproducible verification

Every command below is self-contained; the outputs were observed on the current commit.

### 1. Contract lint and schema

```bash
genvm-lint check contract.py
```

```
✓ Lint passed (3 checks)
✓ Validation passed
  Contract: ContentVerifier
  Methods: 4 (3 view, 1 write)
```

### 2. Requirement 1 — per-request binding and concurrent isolation

`tests/test_request_isolation.py` executes the real `contract.py` in GenLayer's direct VM
(`genlayer-test`) with mocked web and LLM responses — no network, no private key.

```bash
python3 -m pip install genlayer-test pytest
python3 -m pytest tests/test_request_isolation.py -v
```

| Test | Review case it proves |
| --- | --- |
| `test_identical_url_and_condition_requests_keep_separate_records` | same URL + condition, distinct ids → two records, distinct `seq`, A unchanged after B |
| `test_many_identical_requests_all_remain_readable` | five identical submissions → five readable records |
| `test_interleaved_submissions_read_back_their_own_record` | overlapping submissions each read back their own verdict |
| `test_content_change_between_requests_keeps_each_verdict` | A judged v1 (`true`), B judged v2 (`false`); different fingerprints; A untouched |
| `test_content_change_in_reverse_order_keeps_each_verdict` | order independence |
| `test_same_page_different_conditions_do_not_overwrite` | two conditions on one page keep their own verdicts |
| `test_duplicate_request_id_reverts_and_preserves_original` | reuse reverts `request_id is already recorded`, original record intact |
| `test_duplicate_request_id_is_rejected_before_fetching` | the duplicate check happens before any web/LLM access |
| `test_unknown_or_empty_request_id_returns_empty_string` | reads are strictly id-scoped |
| `test_stats_have_no_global_latest_result_field` | a display cannot fall back to a global "latest" |
| `test_input_validation_reverts` (+ unreachable / empty page / malformed LLM) | invalid input or a failed fetch never leaves a record |
| `test_llm_string_booleans_are_parsed`, `test_validator_compares_only_decision_field` | existing consensus behaviour preserved |

### 3. Requirement 3 — explicit page-size overflow

`tests/test_page_size_limit.py` asks the contract for its own limit (`get_limits()`), then
builds pages around it.

```bash
python3 -m pytest tests/test_page_size_limit.py -v
```

| Test | Review case it proves |
| --- | --- |
| `test_limit_is_published_by_the_contract` | the limit is explicit and read from contract state (`max_page_chars = 12000`) |
| `test_page_exactly_at_limit_is_judged` | 12,000 characters is allowed; a keyword at the very end is still seen (`page_chars == 12000`) |
| `test_page_one_char_below_limit_with_keyword_at_end_is_judged` | boundary below the limit is judged normally |
| `test_page_below_limit_with_negative_verdict_is_recorded` | a `false` verdict below the limit is recorded normally |
| `test_page_one_char_over_limit_with_keyword_after_the_limit_reverts` | 12,001 chars with the keyword past the limit → reverts `page_too_large`, no record |
| `test_page_one_char_over_limit_with_keyword_before_the_limit_reverts` | 12,001 chars with the keyword inside the first 12,000 → still reverts; a truncated prefix would have said `true` |
| `test_revert_names_the_actual_and_allowed_sizes` | the error states the actual size (12,250) and the limit (12,000) |
| `test_much_larger_page_also_reverts` | 24,000 characters also reverts |
| `test_oversized_page_does_not_touch_existing_records` | a rejected request leaves earlier records and counters intact |
| — | every oversized case asserts the LLM was **never called** (`direct_vm._llm_mocks_hit` stays empty) |

### 4. Requirement 2 — polling expiry, resume and reset

`tests/request-poller.test.ts` runs the exact state machine the console uses
(`src/lib/request-poller.ts`) with an injected transaction reader, record reader and clock.

```bash
node --test --experimental-strip-types tests/request-poller.test.ts
```

| Test | Review case it proves |
| --- | --- |
| `the polling window is bounded by explicit constants` | `POLL_TIMEOUT_MS = POLL_INTERVAL_MS × MAX_POLL_ATTEMPTS` and is a finite bound |
| `polling expires at the attempt limit and says so on the card` | after `maxAttempts` reads the card enters `expired`, still tied to its hash |
| `expiration does not mark the request as failed or final` | expiry is its own state, not a silent "still processing" |
| `resume continues the same request_id and txHash to completion` | resume reads the **same hash** every time, then reads only `get_request_result(requestId)` and shows that record |
| `resume restarts the bounded window instead of reusing the spent attempts` | a new window is granted and announced ("Resumed polling") |
| `resume can be repeated and still never changes the transaction hash` | repeated resumes never switch transactions |
| `resume does nothing without a tracked transaction` | no card update without a hash |
| `reset clears the expired card and stops the loop` | reset emits `reset` with `attempts: 0`, `recordState: waiting`, no record/error, and no later updates or reads |
| `reset during an active poll stops further updates` | resetting mid-flight cancels the loop |
| `after reset the request can be resumed or read without a new submission` | read-by-id and resume both still work, same hash |
| `a record for a different request_id is refused` | a mismatched record is never displayed |
| `a record with a different url or condition is refused` | same guard on url/condition |
| `a missing record stays attached to this request and is reported` | absence is reported per request |
| `a reverted execution never shows a verdict` | `FINISHED_WITH_ERROR` never yields a record |
| `a failed transaction ends tracking without an expiry` / `five consecutive RPC errors fail the card` / `dispose stops the loop silently` | failure and unmount paths |

### 5. Frontend build

```bash
npx tsc --noEmit
npm run build
```

Observed: `tsc` exits 0 (no errors); `next build` compiles and prerenders `/`,
`/_not-found`, `/api/health`.

### 6. Full suite, one command

```bash
npm test        # python3 -m pytest tests -v && node --test --experimental-strip-types tests/request-poller.test.ts
```

### 7. Optional on-chain check against a deployed instance

`scripts/verify_concurrent_requests.mjs` drives a deployed `ContentVerifier` over RPC with
`genlayer-js` — real transactions, real validators:

```bash
node scripts/verify_concurrent_requests.mjs \
  --contract 0xYourDeployedContentVerifier \
  --private-key 0xYourTestKey \
  --network testnetBradbury \
  --url https://example.com \
  --keyword "example domain" \
  --count 3
```

It submits three identical `(url, condition)` requests **concurrently** with distinct
request ids, waits for each transaction to be decided, then reads
`get_request_result(request_id)` for each and asserts: every id has its own record, no record
belongs to another id, and the records did not collapse into one. It then reuses a request id
and asserts the earlier record is unchanged.

## Deploying the contract

The hosted app already uses the public Studio deployment in
[Public deployment](#public-deployment). Deploy your own instance only if you
want a separate copy:

1. Open [GenLayer Studio](https://studio.genlayer.com).
2. Create a new contract, paste the contents of [`contract.py`](contract.py), and deploy.
3. Pick the network you want the frontend to talk to (Studio for the zero-setup
   demo, Bradbury for the public testnet).
4. Open **Contract → Advanced: override contract address**, paste the new
   address, and save. Use **Check** to confirm the schema exposes
   `verify_url_keyword`, `get_request_result`, `get_stats` and `get_limits`.

A contract deployed from an earlier `contract.py` has no `get_request_result`; the app
detects that and asks you to redeploy before it enables writes.

The same file is available inside the app (**Contract → contract.py**) with copy and
download buttons, so anyone can deploy their own instance.

## Deploying the frontend on Vercel

One click:

<https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fgaengji7512%2Fgenlayer-content-verifier>

Or manually: import the repository in Vercel, keep the root directory as `./`, and deploy.
The Next.js framework preset needs no environment variables. Enable Vercel Web
Analytics on the project so `@vercel/analytics` can record visits.

Optional environment variables:

| Name | Purpose |
| --- | --- |
| `NEXT_PUBLIC_SITE_URL` | Canonical site URL used for Open Graph metadata. On Vercel, `VERCEL_PROJECT_PRODUCTION_URL` is used automatically when this is unset. |
