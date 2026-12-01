# AI Workflow

## What the project does

Release Doctor releases a small piece of business code (`pricing.js`, a checkout calculator), tests
the live release on demand, rolls it back with one click, and asks an LLM to repair a broken
release. The repair runs in a sandbox against the same tests, retries with the test feedback, and a
human approves the verified fix before it becomes a new release. Everything is one Express service
and one static page; state is a few files written atomically.

## Why this project

_To be written by the engineer._

## Tools and models

- **Claude Code** (desktop app, Code tab) was the only development interface: planning, code,
  tests, shell, git, Docker, and driving the dashboard in its built-in browser for manual checks.
- **Model:** Claude Opus 5.5 for all development work.
- **In the product:** the live repair mode calls `claude-opus-5-5` through `@anthropic-ai/sdk`:
  a streamed diagnosis, then a patch requested with a JSON schema (structured output), with
  server-side fallbacks on refusal. Replay mode uses recorded answers so the demo needs no key.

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

## Where AI helped

**Choosing the sandbox.** I wanted generated code to run isolated, but Docker-in-Docker would have
made the service container privileged. Claude proposed Node's permission model instead: the child
process may read only its own temp directory, cannot write, spawn processes or start workers, and
gets an empty environment, a heap cap and a time limit. It pointed out the gap (the permission
model does not block the network) and closed it with the static scope check, which rejects network
APIs before anything runs. That trade-off is written up in DESIGN.md, and the tests show each guard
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

**A meaningless assertion and a UI state bug.** Claude's first API test contained
`assert.equal(v2Quote.body.release, undefined)`, which checks a field that never exists; it was
caught on review and removed. The browser check found that **Repair with AI** stayed enabled while a verified fix waited
for approval, which would let a second repair start on the same failure. It is now disabled until
the fix is approved or a new test run fails.

**Safe, but tedious.** To keep the bug from becoming the expected answer, Claude's first form had
empty fields for name and each amount, so the user typed everything. I asked for one generated JSON
block to correct instead. The rule survived in a cheaper form: the draft holds the live answer, and
saving it unchanged needs a second click after a warning. Lesson: enforce a safety rule at the one
risky moment, not by making every save slow.

## Lessons learned

- Treat model output, at build time and at run time, as untrusted until a test or a check says otherwise.
- Prove every guard by switching it off once; otherwise a green test may be testing nothing.
- Local green is not done: run the container and click through the UI.
