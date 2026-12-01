# Design

Release Doctor is one Node.js service that releases a small piece of business code, tests the live
release on demand, rolls it back with one click, and asks an LLM to repair it. A repair runs in a
sandbox against the same tests, and a human approves it before it ships.

## The flow

```
create v1 ─▶ deploy v1 ─▶ create v2 ─▶ deploy v2 ─▶ [Run tests] ─▶ failures
                                                         │
                       ┌─────────────────────────────────┴───────────────────┐
                       ▼                                                     ▼
                [Roll back]  (deterministic, no LLM)              [AI repair]  (a background job)
                pointer ─▶ previous release                        1. diagnose: failures + source ─▶ LLM,
                                                                      the explanation streams to the page
                                                                   2. patch: LLM returns the whole file
                                                                   3. scope check: one file, no dangerous APIs
                                                                   4. verify: same tests, in the sandbox
                                                                   5. failed? send the new failures back,
                                                                      at most 3 attempts
                                                                   6. passed: show the diff and results
                                                                                     │
                                                                                     ▼
                                                                        [Approve] ─▶ new release, deploy
```

## Components

| File                   | Responsibility                                                       |
| ---------------------- | -------------------------------------------------------------------- |
| `server.js`            | Boots the service: wires real dependencies into `createApp`.         |
| `lib/app.js`           | Express routes. All dependencies injected, so tests can fake them.   |
| `lib/releases.js`      | Immutable releases on disk, the atomic `current` pointer, audit log. |
| `lib/mutex.js`         | One release operation at a time.                                     |
| `lib/scenarios.js`     | Built-in cases plus cases saved at runtime (append-only, audited).   |
| `lib/cart.js`          | Cart validation shared by the shop endpoint and saved cases.         |
| `lib/runTests.js`      | Runs the scenarios against a file in a sandboxed child process.      |
| `lib/sandbox/child.js` | The child: imports the module, runs each case, prints JSON.          |
| `lib/scopeCheck.js`    | Rejects patches that touch other files or use dangerous APIs.        |
| `lib/llm.js`           | `live` (Anthropic API) or `replay` (recorded fixtures) client.       |
| `lib/repair.js`        | The diagnose → patch → verify → retry loop. Pure orchestration.      |
| `lib/jobs.js`          | In-memory repair jobs and their event streams (for SSE).             |
| `lib/diff.js`          | Line diff (LCS) shown to the human before approval.                  |
| `public/index.html`    | The dashboard. Static HTML and plain JS, no build step.              |
| `versions/v1, v2`      | The business code being released (`pricing.js`). v2 has bugs.        |
| `scenarios/*.json`     | Test cases for the business code: input and expected output.         |

## Every incident becomes a test

A wrong quote that no test caught can be saved as a test case from the dashboard: the cart, plus
the answer the shop *should* give, confirmed by a human. Each quote drafts the case as one JSON
block holding the current answer; the human corrects the wrong numbers. Saved cases live in `data/scenarios.json`
and run with the built-in ones in every test run and every repair's sandbox verification, so a fix
must also pass what people added. Three rules keep this safe:

- **The expected result is a human decision.** The draft holds the current output, which may be the
  bug; saving it unchanged takes a second click after a warning.
- **Append-only.** A name must be new; nothing can be edited or deleted, so a failing case cannot
  be edited away (invariant 3). Each save is audited.
- **The model never adds cases.** It sees failing cases as feedback, nothing more.

State lives in `data/` (gitignored): `releases/<id>/`, `pointer.json`, `scenarios.json` and
`audit.jsonl`. No database:
the data is a handful of small files, and atomic rename gives everything a database would give here.

## Invariants

1. **Rollback never depends on the LLM.** It is a pointer switch and works with the network down.
2. **A patch may change exactly one file: `pricing.js`.** Scenarios and tests are never patchable.
3. **Never make a test pass by changing the test.** The model never sees a way to edit scenarios.
4. **Untrusted code runs only in the sandbox**: a child process with Node's permission model (reads
   only its own temp directory; no writes, no child processes, no workers), a memory cap, a time
   limit and an empty environment. The temp directory is deleted afterwards.
5. **Deploy only what was verified.** Approve checks that the release's hash equals the hash the
   sandbox verified.
6. **Releases are immutable, and the pointer switch is atomic** (write a temp file, then rename).
   Deploy and rollback are idempotent.
7. **Every release operation is audited** in `data/audit.jsonl`.
8. **The demo works without an API key** (`LLM_MODE=replay`).

## Trade-offs

- **One service, not several.** The edge server, a controller and the business app could be separate
  processes. They are one Express app here so the whole system fits in one head; the release store
  is the seam where they would split.
- **Sandbox: child process, not a container.** A container (`--network none`, read-only rootfs) is
  stronger, but it needs Docker inside the service's container. Node's permission model blocks file
  writes, process spawning and reads outside the temp directory; it does not block the network. The
  scope check rejects network APIs before code runs, so the two layers together cover it.
- **Tests are triggered by hand, not by a traffic watcher.** Monitoring live traffic is the obvious
  next step; a button makes the flow visible and deterministic for a demo.
- **Data-driven scenarios instead of test files.** Cases are JSON (input, expected output), so
  failures are structured for the model and the model cannot hide code in a test.
- **Jobs are in memory.** A restart loses repair jobs, not releases. Releases are on disk.

- **Container hardening over features.** The service container runs as non-root with a read-only
  root filesystem and no capabilities; only `/data` and the sandbox's `/tmp` are writable. The
  dashboard has no login, so the port is published on loopback only.

## What I would do next

- Trigger tests from a canary: send a slice of real traffic to the new release and roll back
  automatically on error-rate or latency regressions, keeping the button for manual runs.
- Hold-out scenarios the model never sees, so a patch cannot overfit to the visible failures.
- An incident history: store each incident's failures, diagnosis and approved diff, and give the
  model the most similar past incidents as context (retrieval). With one file and a few incidents
  this is not worth an index yet; the audit log and the saved cases already keep the record.
- A container sandbox (`--network none`) when Docker is available, keeping the child process as the
  fallback.
- Persist repair jobs (SQLite) and add authentication before exposing the dashboard.

## Step plan (one commit or more per step, tests first) — done

1. Docs: this design, README, CLAUDE.md, AI_WORKFLOW.md skeleton
2. Release store: immutable releases, atomic pointer, deploy, rollback, audit
3. Express app and dashboard: create, deploy and roll back releases; a live quote endpoint
4. Sandboxed test runner and the pricing scenarios (v1 passes, v2 fails)
5. Scope check, LLM client (live and replay), repair loop with SSE progress
6. Approve: hash check, new release, deploy
7. Docker Compose, CI, final docs
8. Save a wrong quote as a test case: append-only store, API, dashboard form
