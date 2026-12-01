# Release Doctor

Release safety automation in one Node.js service: release a new version, test it on demand, roll it
back with one click, and let an LLM repair it in a sandbox. A human approves the fix before it ships.

```
deploy v2 ─▶ Run tests ─▶ FAILED ─┬─▶ Roll back (pointer switch, no LLM)
                                  └─▶ Repair with AI: diagnose (streamed) ─▶ patch ─▶ scope check
                                        ─▶ verify in sandbox ─▶ retry with feedback (≤ 3)
                                        ─▶ diff ─▶ human approves ─▶ new release deployed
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
the whole flow works offline. To call the real model:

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
| `DATA_DIR`          | `./data` (`/data` in Docker) | Releases, pointer, audit log          |

Reset everything: `docker compose down -v`.

## Demo

In the dashboard: **Create release from v1** → **Deploy** → **Create release from v2** → **Deploy**
→ **Run tests** (3 scenarios fail) → **Roll back** → **Repair with AI** (attempt 1 fails the
fractional-quantity case, attempt 2 passes) → review the diff → **Approve and deploy** → **Run
tests** (8/8).

**Every incident becomes a test.** When the shop gives a wrong quote that no test caught (with v2
live, set the coupon to `WELCOME5`: a 45.00 order gets free shipping), the quote drafts a test
case as one JSON block below it, holding the answer the shop gave. Correct the wrong numbers to
what it *should* answer and **Save test case**. Saved cases run in every test run and in every
repair's sandbox verification. They can only be added, never edited or deleted, and each save is
audited. Saving a draft unchanged takes a second click after a warning, because the current output
may be the bug.

The same flow as a script, which exits non-zero if any step is wrong (needs a fresh volume):

```bash
node scripts/demo.mjs            # or: node scripts/demo.mjs http://127.0.0.1:8787
```

## Test

```bash
npm ci
npm test        # 78 tests with node:test, no network, no API key, ~5 s
```

| File                        | What it proves                                                        |
| --------------------------- | --------------------------------------------------------------------- |
| `tests/releases.test.js`    | Immutable releases, atomic pointer, idempotent deploy/rollback, audit |
| `tests/runTests.test.js`    | v1 passes, v2 fails; the sandbox blocks writes, reads, processes, env; timeouts |
| `tests/scopeCheck.test.js`  | Malicious patches (imports, globals, eval, constructor chains, timers) are rejected |
| `tests/repair.test.js`      | Retry with feedback, scope rejections never run, give-up after 3      |
| `tests/repairApi.test.js`   | Nothing ships before approval; approval checks the verified hash; SSE |
| `tests/scenarios.test.js`, `tests/scenariosApi.test.js` | Saved cases: append-only, validated, audited, persisted; tests and repairs run them |
| `tests/app.test.js`         | HTTP API and the shop endpoint following deploy and rollback          |
| `tests/llm.test.js`, `tests/diff.test.js`, `tests/mutex.test.js` | Model-output validation, LCS diff, lock |

CI (`.github/workflows/ci.yml`) runs the tests, then builds the container and runs the demo script
against it.

## API

| Method and path                 | Purpose                                                     |
| ------------------------------- | ----------------------------------------------------------- |
| `GET /api/state`                | Pointer, releases, last test run, latest repair, audit log  |
| `POST /api/releases {version}`  | Create an immutable release from `versions/<version>`       |
| `POST /api/releases/:id/deploy` | Make a release live (idempotent)                            |
| `POST /api/rollback {from, reason}` | Switch back to the previous release (no-op if `from` is no longer live) |
| `POST /api/tests`               | Run the scenarios against the live release in the sandbox   |
| `POST /api/scenarios {name, items, coupon, expect \| expectError}` | Save a test case (append-only; 409 if the name exists) |
| `POST /api/repairs`             | Start an AI repair of the release that failed the last run  |
| `GET /api/repairs/:id/events`   | Server-sent events: diagnosis, attempts, result             |
| `POST /api/repairs/:id/approve` | Release and deploy the verified fix (hash-checked)          |
| `POST /shop/quote {items, coupon}` | The business endpoint, served by the live release        |

## Layout

```
server.js            wiring (env → dependencies → app)
lib/                 app, releases, scenarios, cart, runTests + sandbox/child, scopeCheck, llm,
                     repair, jobs, diff, mutex
public/index.html    the dashboard (static, no build)
versions/v1, v2      the business code being released (pricing.js)
scenarios/           test cases for pricing.js (JSON)
fixtures/llm/        recorded model answers for replay mode
scripts/demo.mjs     end-to-end demo over the API
tests/               node:test suites
```
