# Design

Release Doctor is one Node.js service that releases a small piece of business code and handles what
goes wrong after. When a release misbehaves, the AI takes part in every step of the incident:
diagnosis, the correct answer, the repair, and whether the incident should become a test. A human
makes each decision that has consequences, and rollback never waits for the AI.

## The flow

```
                     a failed test run            a customer reports a wrong quote
                              └──────────────┬──────────────┘
                                             ▼
   [Roll back] ◀── any time ──  incident opens (one at a time)
   pointer switch, no LLM                    │
                         1. AI diagnoses     │  streamed to the page; for a report it also proposes
                                             │  the correct answer, worked out from the specification
                         2. YOU decide       │  accept (confirming or correcting the answer) or dismiss;
                                             │  nothing is patched or run before this
                         3. AI repairs       │  patch → scope check → sandbox runs every case plus the
                                             │  reported one → retry with feedback, at most 3 attempts
                         4. AI reviews       │  should the reported case join the test set?
                                             │  checks first, the model only for what they leave open
                         5. YOU decide       ▼  approve the diff (hash-checked deploy); add the case or not
```

## Components

| File                   | Responsibility                                                       |
| ---------------------- | -------------------------------------------------------------------- |
| `server.js`            | Boots the service: wires real dependencies into `createApp`.         |
| `lib/app.js`           | Express routes. All dependencies injected, so tests can fake them.   |
| `lib/incident.js`      | One incident: diagnose → wait for acceptance → repair → review.      |
| `lib/caseReview.js`    | Checks on a candidate case (duplicate, catches the bug) + model opinion. |
| `lib/repair.js`        | The patch → scope check → verify → retry loop. Pure orchestration.   |
| `lib/llm.js`           | `live` (Anthropic API) or `replay` (recorded fixtures) client.       |
| `lib/jobs.js`          | In-memory jobs with event streams (SSE) that can wait for a decision. |
| `lib/releases.js`      | Immutable releases on disk, the atomic `current` pointer, audit log. |
| `lib/mutex.js`         | One release operation at a time.                                     |
| `lib/scenarios.js`     | Built-in cases plus cases saved at runtime (append-only, audited).   |
| `lib/cart.js`          | Cart validation shared by the shop endpoint and saved cases.         |
| `lib/runTests.js`      | Runs the cases against a file in a sandboxed child process.          |
| `lib/sandbox/child.js` | The child: imports the module, runs each case, prints JSON.          |
| `lib/scopeCheck.js`    | Rejects patches that touch other files or use dangerous APIs.        |
| `lib/diff.js`          | Line diff (LCS) shown to the human before approval.                  |
| `public/index.html`    | The dashboard. Static HTML and plain JS, no build step.              |
| `versions/v1, v2`      | The business code being released (`pricing.js`). v2 has bugs.        |
| `scenarios/*.json`     | Built-in test cases: input and expected output.                      |

State lives in `data/` (gitignored): `releases/<id>/`, `pointer.json`, `scenarios.json` and
`audit.jsonl`. No database: the data is a handful of small files, and atomic rename gives
everything a database would give here.

## What the AI may and may not do

The model is an untrusted input that gives advice. Its outputs are schema-validated, and:

- **Diagnosis** is text for a human; nothing acts on it.
- **The correct answer** for a reported quote is a proposal. The human confirms or corrects it
  before it is used; it becomes the expected result only through that acceptance. Otherwise the
  model would write the test that judges its own fix.
- **The patch** is the whole `pricing.js`, scope-checked, then verified in the sandbox against every
  case, the reported one included. It ships only after a human approves a hash-matched release.
- **The case review** is a recommendation. Facts are computed without the model: a case with the same
  input is a duplicate; a case that passes on the broken release would not have caught the bug. Both
  are skipped without asking the model. The model judges only coverage (which rule or code path,
  covered already or not). If the model call fails, the checks still recommend. The human decides.

## Every incident becomes a test

A reported quote that no test caught can join the test set, on the AI's review and the human's
decision; a case can also be saved by hand from the shop panel. Saved cases live in
`data/scenarios.json` and run in every test run and every repair's verification. They are
**append-only**: a name must be new, nothing is edited or deleted, so a failing case cannot be edited
away (invariant 3). Adding and declining are both audited.

## Invariants

1. **Rollback never depends on the LLM.** It is a pointer switch and works with the network down.
2. **A patch may change exactly one file: `pricing.js`.** Scenarios and tests are never patchable.
3. **Never make a test pass by changing the test.** The model never sees a way to edit cases, and
   saved cases are append-only.
4. **Untrusted code runs only in the sandbox**: a child process with Node's permission model (reads
   only its own temp directory; no writes, no child processes, no workers), frozen intrinsics, no
   code generation from strings, a memory cap, a time limit and an empty environment. The temp
   directory is deleted afterwards.
5. **Deploy only what was verified.** The verdict is the harness's, never the code's: the child
   captures what it needs before loading the module, and the parent requires one result per case
   and judges every case again. Approve then checks that the new release's hash equals the hash the
   sandbox verified, and ships only while the live release is the broken one or the one it was
   rolled back to.
6. **Releases are immutable, and the pointer switch is atomic** (write a temp file, then rename).
   Deploy and rollback are idempotent.
7. **Every release operation and every test-set decision is audited** in `data/audit.jsonl`.
8. **The model advises, a human decides**: nothing is patched before acceptance, nothing ships before
   approval, no case is added without a human.
9. **The demo works without an API key** (`LLM_MODE=replay`).

## Trade-offs

- **One service, not several.** The edge server, a controller and the business app could be separate
  processes. They are one Express app here so the whole system fits in one head; the release store
  is the seam where they would split.
- **Sandbox: child process, not a container.** A container (`--network none`, read-only rootfs) is
  stronger, but it needs Docker inside the service's container. Node's permission model blocks file
  writes, process spawning and reads outside the temp directory; it does not block the network. The
  scope check rejects network APIs and the usual ways to reach them before code runs, and the
  sandbox refuses code generation from strings, so names built at run time ('con' + 'structor')
  cannot reach `Function`. That makes the network hard to reach, not impossible: the scope check is
  a keyword scan, and only a container with `--network none` would close it at the OS level.
- **The AI diagnoses on its own, but repairs only after acceptance.** Diagnosis is read-only and
  cheap; patching runs code and costs more calls, so a human opens that door.
- **One incident at a time.** Simpler to reason about and to show; a second report waits until the
  open incident is decided or dismissed. Neither a failed run nor a report replaces a fix awaiting
  approval.
- **Incidents are detected by tests and by reports, not by a traffic watcher.** Monitoring live
  traffic is the obvious next step; explicit triggers keep the demo visible and deterministic.
- **Data-driven scenarios instead of test files.** Cases are JSON (input, expected output), so
  failures are structured for the model and the model cannot hide code in a test.
- **Jobs are in memory.** A restart loses incidents, not releases or saved cases.
- **No RAG.** With one file and a handful of incidents, retrieval would not beat putting the facts in
  the prompt; the audit log and saved cases keep the record.
- **Container hardening over features.** The service container runs as non-root with a read-only
  root filesystem and no capabilities; only `/data` and the sandbox's `/tmp` are writable. The
  dashboard has no login, so the port is published on loopback only.

## What I would do next

- Trigger incidents from a canary: send a slice of real traffic to the new release and roll back
  automatically on error-rate or latency regressions.
- Hold-out scenarios the model never sees, so a patch cannot overfit to the visible failures.
- An incident history with retrieval: give the model the most similar past incidents (failures,
  diagnosis, approved diff) once there are enough of them to matter.
- A container sandbox (`--network none`) when Docker is available, keeping the child process as the
  fallback; an AST-based scope check instead of a keyword scan.
- Known gaps from an external review, accepted for now: the audit line is appended after the state
  change (a crash in between loses the line, not the change); the mutexes are per process; jobs
  and their event logs are not capped; model output is placed in prompts inside plain code fences.
- Persist incidents (SQLite) and add authentication before exposing the dashboard.

## Step plan (one commit or more per step, tests first) — done

1. Docs: this design, README, CLAUDE.md, AI_WORKFLOW.md skeleton
2. Release store: immutable releases, atomic pointer, deploy, rollback, audit
3. Express app and dashboard: create, deploy and roll back releases; a live quote endpoint
4. Sandboxed test runner and the pricing scenarios (v1 passes, v2 fails)
5. Scope check, LLM client (live and replay), repair loop with SSE progress
6. Approve: hash check, new release, deploy
7. Docker Compose, CI, final docs
8. Save a wrong quote as a test case: append-only store, API, dashboard form
9. AI in every step: report a quote, proposed answer, acceptance, case review, incident panel
