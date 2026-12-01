# AI Workflow

## What the project does

Release Doctor releases a small piece of business code (`pricing.js`, a checkout calculator) and
handles incidents: a failed test run or a quote a customer reports as wrong. The AI takes part in
every step: it diagnoses, proposes the correct answer, repairs the code in a sandbox (retrying with
the test feedback) and reviews whether the incident should become a test. A human accepts, approves
the hash-checked fix and decides on the test; rollback never waits for the AI. Everything is one
Express service and one static page; state is a few files written atomically.

## Why this project

AI is already helping us a lot during the software development process. What I wanted to explore with this project is how we can extend that capability beyond development and integrate AI into the entire post-release workflow, from issue detection and root cause analysis to bug fixing and regression testing, and connect all these steps into a single workflow.

Also, since we previously discussed the concept of RSI, I wanted to incorporate a similar idea into this project. Instead of just fixing a bug and moving on, the system can learn from each incident and, with human review and approval, turn that experience into new regression test cases. Over time, the system becomes better at detecting and preventing similar issues, creating a continuous improvement loop.

## Tools and models

- **Claude Code** (desktop app, Code tab) was the only development interface: planning, code,
  tests, shell, git, Docker, and driving the dashboard in its built-in browser for manual checks.
- **Model:** Claude Opus 5.5 for all development work.
- **In the product:** live mode calls `claude-opus-5-5` through `@anthropic-ai/sdk`: a streamed
  diagnosis, then three structured-output calls (JSON schema): the correct answer for a reported
  quote, the patch, and the test-case review; with server-side fallbacks on refusal. Replay mode
  uses recorded answers so the demo needs no key.

## How AI was integrated into the workflow

1. **Design before code.** Claude first summarized the assessment PDF and proposed the flow and a
   step plan. The first commit is only documents: [DESIGN.md](DESIGN.md) (flow, components,
   invariants, trade-offs) and [CLAUDE.md](CLAUDE.md) (rules Claude must follow in this repo).
2. **Rules as guard rails.** CLAUDE.md holds the invariants (rollback never calls the LLM, a patch
   changes only `pricing.js`, deploy only what was verified) and the working rules: test first,
   `npm test` before every commit, small Conventional Commits, never rewrite history.
3. **Test first, then prove the test.** For every step Claude wrote the tests, ran them to see them
   fail, then wrote the code. For each safety guard it then switched the guard off once and showed
   that the test fails (sandbox `--permission`, the scope check, the approval hash check). The commit
   messages record those checks.
4. **One commit per step,** so the history reads as the plan: docs → release store → app → sandbox
   → scope check → diff → LLM client → repair loop → repair API → dashboard → Docker/CI → docs.
5. **Verify beyond unit tests.** Each milestone ended with a real run: the dashboard clicked
   through in the built-in browser, then `docker compose up --build --wait` and
   `scripts/demo.mjs` against the container.
6. **The model in the product is an untrusted input.** The same mindset applied to the runtime LLM:
   its output is schema-validated, statically checked, executed only in the sandbox, and shipped
   only after a human approves a hash-matched artifact.

## How the project evolved

The requirements changed twice after the first version; each change is a round of commits, tagged so
any round can be checked out and demoed (`git checkout round-1-ai-repair`).

| Tag | Commits | What I asked for | What changed |
| --- | --- | --- | --- |
| `round-1-ai-repair` | `b488493`…`cf19bfb` (14) | Deploy, test, roll back, AI repair in a sandbox, approve | The base: release store, sandbox, repair loop, dashboard, Docker, CI |
| `round-2-test-cases` | `b7cd581`…`503b6ad` (6) | Turn a wrong quote into a test case | Append-only saved cases; the form became one editable JSON draft |
| `round-3-ai-every-step` | `8b261ab`…`c97aecf` (8) | The AI in every step, the human deciding | Incidents replace repairs: proposed answer, acceptance, case review |

Later rounds replace earlier features rather than patching them (the JSON draft replaced the form;
incidents replaced `/api/repairs`). History is never rewritten, so each replacement and its reason
stays readable in the commit messages.

## Where AI helped

**Choosing the sandbox.** I wanted generated code to run isolated, but Docker-in-Docker would have
made the service container privileged. Claude proposed Node's permission model instead: the child
process may read only its own temp directory, cannot write, spawn processes or start workers, and
gets an empty environment, a heap cap and a time limit. It pointed out the gap (the permission
model does not block the network) and narrowed it with the static scope check, which rejects network
APIs before anything runs (see below for how far that held). The trade-off is in DESIGN.md, and the tests show each guard
holds: a malicious module cannot write a file, read `package.json`, run `whoami`, or see an
environment secret.

**Data-driven scenarios.** Claude suggested JSON scenarios (input, expected output) instead of test
files. That gave three things at once: failures arrive as structured data that the model can act
on, the patch can never touch a test (the model only returns `pricing.js`), and the dashboard can
show expected versus actual without parsing test output.

**A realistic replay.** The recorded fixtures make attempt 1 miss the fractional-quantity case
(`qty <= 0` instead of `Number.isInteger`), so the offline demo shows the feedback loop doing real
work rather than a scripted instant success.

**Scoping a feature I was unsure about.** After the first version I asked whether to add two
things: saving the failing case as a test, and a RAG knowledge base of past incidents. Claude
argued for the first and against the second. Re-adding the three failing cases would change
nothing, because the existing tests had already caught them; the useful version saves a wrong
quote that *no* test caught. And RAG over a handful of incidents in one file adds an index and a
dependency without retrieval doing any real work. It also named the rule that makes saving safe:
the human types the expected result, because copying the current output would make the bug the
expected result. The feature shipped in three commits (store, API, dashboard). RAG is written
down as a next step in DESIGN.md.

**Keeping the model from grading itself.** I then asked for the AI in every step, including
proposing the correct answer and reviewing the new case. Claude flagged the risk: if the model
writes the expected answer and the patch, it judges its own fix. So the answer is only a proposal
the human confirms before it is used, the fix must also pass every human-confirmed case, and the
review computes facts without the model (duplicate input; fails on the broken release, so it
catches the bug). Only coverage is left to the model, and only for cases the checks leave open.

## Where AI output needed correction

**A guard test that leaked.** To prove the sandbox blocks writes, Claude switched `--permission`
off and ran the tests. They failed as intended, but the "escape" file landed in the system temp
directory, because the test targeted `tmp.dir/..`. The guard was fine; the test was not: with the
guard off it polluted the machine. The target now lives inside the test's own temp directory, which
is still outside the sandbox and is cleaned up. Lesson: when you prove a guard by removing it, check
what the unguarded code actually did.

**Green tests, broken container.** All unit tests passed, but the first `docker compose up` failed
twice. Port 3000 is inside a Hyper-V reserved range on Windows, and 8080 was already taken, so the
default became 8787 with a `HOST_PORT` override. Compose also passes an unset `LLM_MODE` as an empty
string, which `??` does not treat as missing; the server now uses `||` and rejects unknown modes.
Lesson: run the containerized path before calling a step done.

**A meaningless assertion.** Claude's first API test checked
`assert.equal(v2Quote.body.release, undefined)`, a field that never exists; review removed it.

**Safe, but tedious.** To keep the bug from becoming the expected answer, Claude's first form had
empty fields for name and each amount, so the user typed everything. I asked for one generated JSON
block to correct instead. The rule survived in a cheaper form: the draft holds the live answer, and
saving it unchanged needs a second click after a warning. Lesson: enforce a safety rule at the one
risky moment, not by making every save slow.

**A guard lost in the redesign.** Moving from "Repair with AI" to incidents, all 99 tests passed,
but clicking through the dashboard showed that re-running the tests while a fix waited for approval
opened a new incident, and the page moved to it, leaving the fix with no Approve button. The old
version had prevented this, but only by disabling a button in the UI, with no test, so the redesign
dropped it silently. The server now refuses, with a regression test. Lesson: a guard belongs on the
server with a test; a guard that lives only in the UI disappears in the next rewrite.

**A sandbox that could be told what to report.** Every guard had been switched off once and its
test failed, yet an outside review (a second model run through OCR, then reproduced by Claude) broke
two claims. The module under test shared the child process with the harness, so one line,
`JSON.stringify = () => '{"results":[]}'`, made a wrong patch pass. And `Reflect.get(fn, 'con' +
'structor')` reached `Function`, and from there `process` and `fetch`, without a forbidden word: the
scope check never closed the network gap. Now the child runs with frozen intrinsics and no code
generation, and the parent checks one result per case and judges each case itself. The same review
found that the coupon `constructor` gave a 100% discount in every version. Lesson: proving a
guard by removing it only tests the attacks you thought of; whoever gives the verdict must not
share state with the code being judged.

## Lessons learned

- Treat model output, at build time and at run time, as untrusted until a test or a check says otherwise.
- Prove every guard by switching it off once; otherwise a green test may be testing nothing.
- Local green is not done: run the container and click through the UI.
