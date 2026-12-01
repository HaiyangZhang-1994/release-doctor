# CLAUDE.md

Guide for Claude Code in this repository. Read [DESIGN.md](DESIGN.md) before any non-trivial change.

**Project:** one Express service that releases `pricing.js`, tests it on demand, rolls it back, and
repairs it with an LLM in a sandbox, behind human approval.

## Stack

- Node.js 22, plain JavaScript (ES modules), Express
- Tests: `node:test` (built in). No bundler, no frontend build: `public/index.html` is static
- Keep dependencies minimal; state the reason for each new one in the commit message

## Commands

- `npm ci`, then `npm test` (all suites; no network, no API key)
- One file: `node --test tests/repair.test.js`
- Run: `npm start` (port 8787), or `docker compose up -d --build --wait`; reset with
  `docker compose down -v`
- End to end against a fresh instance: `node scripts/demo.mjs`

## Rules

- The invariants in [DESIGN.md](DESIGN.md) are never violated. In particular: rollback never calls
  the LLM, a patch changes only `pricing.js`, never change a scenario or a test to make it pass.
- Keep logic free of I/O where possible and inject dependencies (clock, filesystem paths, the LLM,
  the test runner), so tests need no network and no API key.
- Validate every external input: request bodies, model output.
- Write the test first and see it fail. Every bug fix gets a regression test.
- Small Conventional Commits, one or more per step of the plan. Never squash or rewrite history.
- Run `npm test` before every commit, and commit only if it passes.
- Write code with file edits, never through a shell string.
- When the engineer corrects your output, add the example to AI_WORKFLOW.md if it is a good one.
