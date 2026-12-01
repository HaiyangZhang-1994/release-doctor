# Release Doctor

Release safety automation in one Node.js service. When a release misbehaves, the AI steps in at
every step: it diagnoses, works out the correct answer, repairs the code in a sandbox and reviews
whether the incident should become a test. A human makes every decision that has consequences.

```
v2 live ─▶ tests fail, or a customer reports a wrong quote
        ─▶ AI diagnoses (streamed); for a report it also proposes the correct answer
        ─▶ YOU accept (confirming the answer) or dismiss          ┊ Roll back any time:
        ─▶ AI patches ─▶ scope check ─▶ sandbox runs every case    ┊ a pointer switch,
           plus the reported one ─▶ retry with feedback (≤ 3)      ┊ never waits for the AI
        ─▶ AI reviews: should the reported case join the test set?
        ─▶ YOU approve the diff (hash-checked deploy) and add the case or not
```

See [DESIGN.md](DESIGN.md) for the components, invariants and trade-offs, and
[AI_WORKFLOW.md](AI_WORKFLOW.md) for how it was built with Claude Code.

## Run it

Requirements: Docker with Compose, or Node.js 22+.

```bash
docker compose up -d --build --wait
# open http://127.0.0.1:8787
```

Without an API key the service uses **replay mode**: recorded model answers from `fixtures/llm/`, so
the whole flow works offline (the answers were recorded for the demo below). To call the real model:

```bash
ANTHROPIC_API_KEY=sk-ant-... docker compose up -d --build --wait   # LLM_MODE becomes live
```

Without Docker: `npm ci && npm start` (state goes to `./data`).

| Variable            | Default                  | Meaning                                   |
| ------------------- | ------------------------ | ----------------------------------------- |
| `ANTHROPIC_API_KEY` | unset                    | Enables live mode                         |
| `LLM_MODE`          | `live` with a key, else `replay` | Force `replay` even with a key    |
| `LLM_MODEL`         | `claude-opus-5-5`        | Model for live mode                       |
| `HOST_PORT`         | `8787`                   | Host port published by Compose            |
| `PORT`, `HOST`      | `8787`, `127.0.0.1`      | Listen address when run with Node         |
| `DATA_DIR`          | `./data` (`/data` in Docker) | Releases, pointer, saved cases, audit log |

Reset everything: `docker compose down -v`.

## Demo

1. **Create release from v1** → **Deploy**, **Create release from v2** → **Deploy**.
2. In the shop, set the coupon to `WELCOME5` and **Get quote**: a 45.00 order gets free shipping. No
   test covers WELCOME5. **Report this quote as wrong**.
3. The incident panel shows the AI's diagnosis as it streams, then its proposed correct answer
   (shipping 599, total 5099) with its reasoning, as editable JSON.
4. **Roll back** at any time: it does not wait for the AI.
5. **Accept**: the AI patches; the sandbox runs the 8 cases plus the reported one. Attempt 1 misses
   fractional quantities, attempt 2 passes 9/9.
6. Review the diff, **Approve and deploy**.
7. The AI's review of the reported case: no duplicate, it fails on the broken release and passes
   with the fix, and WELCOME5 is a code path no case covered: add it. **Add to the test set**.
8. **Run tests**: 9/9. Deploy r2 again and run the tests: the saved case catches the regression and
   the AI steps in again.

**Run tests** on a failing release opens an incident the same way (without a new case to review).
A test case can also be written by hand under the quote ("Or write the test case yourself").

The same flow as a script, which exits non-zero if any step is wrong (needs a fresh volume):

```bash
node scripts/demo.mjs            # or: node scripts/demo.mjs http://127.0.0.1:8787
```

## Test

```bash
npm ci
npm test        # 121 tests with node:test, no network, no API key, ~5 s
```

| File                        | What it proves                                                        |
| --------------------------- | --------------------------------------------------------------------- |
| `tests/releases.test.js`    | Immutable releases, atomic pointer, idempotent deploy/rollback, audit |
| `tests/runTests.test.js`    | v1 passes, v2 fails; the sandbox blocks writes, reads, processes, env, code generation; timeouts; a patch cannot forge a passing run |
| `tests/scopeCheck.test.js`  | Malicious patches (imports, globals, eval, constructor chains, Reflect, timers) are rejected |
| `tests/pricing.test.js`     | Every shipped `pricing.js` ignores inherited names (`constructor`, ...) as coupons |
| `tests/repair.test.js`      | Retry with feedback, scope rejections never run, give-up after 3      |
| `tests/incident.test.js`    | Diagnose → wait for acceptance → repair with the reported case → review; dismiss |
| `tests/caseReview.test.js`  | Duplicate and catches-the-bug checks; the model only decides open cases |
| `tests/incidentApi.test.js` | Failed runs and reports open incidents; nothing runs before acceptance, nothing ships before approval; neither a run nor a report hides a fix awaiting approval; hash-checked approval that refuses if another release went live; case decision audited once; SSE |
| `tests/scenarios.test.js`, `tests/scenariosApi.test.js` | Saved cases: append-only, validated, audited, persisted; tests and repairs run them |
| `tests/app.test.js`         | HTTP API and the shop endpoint following deploy and rollback          |
| `tests/llm.test.js`, `tests/jobs.test.js`, `tests/diff.test.js`, `tests/mutex.test.js` | Model-output validation, jobs that wait for a decision, LCS diff, lock |

CI (`.github/workflows/ci.yml`) runs the tests, then builds the container and runs the demo script
against it.

## API

| Method and path                 | Purpose                                                     |
| ------------------------------- | ----------------------------------------------------------- |
| `GET /api/state`                | Pointer, releases, cases, last test run, latest incident, audit log |
| `POST /api/releases {version}`  | Create an immutable release from `versions/<version>`       |
| `POST /api/releases/:id/deploy` | Make a release live (idempotent)                            |
| `POST /api/rollback {from, reason}` | Switch back to the previous release (no-op if `from` is no longer live) |
| `POST /api/tests`               | Run every case on the live release; a failure opens an incident |
| `POST /api/incidents {items, coupon}` | Report a wrong quote: opens an incident             |
| `GET /api/incidents/:id/events` | Server-sent events: stages, diagnosis, answer, attempts, review |
| `POST /api/incidents/:id/accept {expect \| expectError}` | Accept: repair and verify (a report needs the confirmed answer) |
| `POST /api/incidents/:id/dismiss` | Close the incident without a patch                        |
| `POST /api/incidents/:id/approve` | Release and deploy the verified fix (hash-checked)        |
| `POST /api/incidents/:id/case {add, name}` | Add the reviewed case to the test set, or not (once, audited) |
| `POST /api/scenarios {name, items, coupon, expect \| expectError}` | Save a test case by hand (append-only) |
| `POST /shop/quote {items, coupon}` | The business endpoint, served by the live release        |

## Layout

```
server.js            wiring (env → dependencies → app)
lib/                 app, incident, caseReview, repair, llm, jobs, releases, scenarios, cart,
                     runTests + sandbox/child, scopeCheck, diff, mutex
public/index.html    the dashboard (static, no build)
versions/v1, v2      the business code being released (pricing.js)
scenarios/           built-in test cases for pricing.js (JSON)
fixtures/llm/        recorded model answers for replay mode
scripts/demo.mjs     end-to-end demo over the API
tests/               node:test suites
```
