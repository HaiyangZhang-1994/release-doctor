import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runRepair } from '../lib/repair.js';

const failingResult = {
  passed: false,
  total: 2,
  failed: 1,
  results: [
    { name: 'ok case', pass: true, expected: 1, actual: 1 },
    { name: 'bad case', pass: false, expected: 2, actual: 3 },
  ],
};

const GOOD = 'export function quote() { return 2; }';
const HALF = 'export function quote() { return 1; }';
const EVIL = "import fs from 'node:fs';\nexport function quote() {}";

/** A fake LLM that answers attempts from a list and records what it was asked. */
function fakeLlm(patches) {
  const calls = [];
  return {
    calls,
    async diagnose({ onText }) {
      onText('The shipping ');
      onText('rule is wrong.');
      return 'The shipping rule is wrong.';
    },
    async propose(input) {
      calls.push(input);
      const next = patches[input.attempt - 1];
      if (next instanceof Error) throw next;
      return { explanation: `attempt ${input.attempt}`, fileContent: next };
    },
  };
}

/** A fake sandbox: GOOD passes, anything else fails. */
const verified = [];
async function fakeVerify(fileContent) {
  verified.push(fileContent);
  const passed = fileContent === GOOD;
  return {
    passed,
    total: 2,
    failed: passed ? 0 : 1,
    hash: `hash-of-${fileContent.length}`,
    results: [{ name: 'bad case', pass: passed, expected: 2, actual: passed ? 2 : 1 }],
  };
}

async function repair(patches, opts = {}) {
  verified.length = 0;
  const events = [];
  const llm = fakeLlm(patches);
  const result = await runRepair({
    source: 'export function quote() { return 3; }',
    testResult: failingResult,
    llm,
    verify: fakeVerify,
    emit: (e) => events.push(e),
    ...opts,
  });
  return { result, events, llm };
}

test('streams the diagnosis, then returns a verified patch with its diff', async () => {
  const { result, events } = await repair([GOOD]);

  assert.equal(result.status, 'ready');
  assert.equal(result.fileContent, GOOD);
  assert.equal(result.hash, `hash-of-${GOOD.length}`);
  assert.equal(result.attempts, 1);
  assert.equal(result.diagnosis, 'The shipping rule is wrong.');
  assert.match(result.diff, /^- export function quote\(\) \{ return 3; \}$/m);
  assert.match(result.diff, /^\+ export function quote\(\) \{ return 2; \}$/m);
  assert.deepEqual(
    events.filter((e) => e.type === 'diagnosis').map((e) => e.text),
    ['The shipping ', 'rule is wrong.'],
  );
});

test('only the failing cases are sent to the model', async () => {
  const { llm } = await repair([GOOD]);
  assert.deepEqual(
    llm.calls[0].failures.map((f) => f.name),
    ['bad case'],
  );
});

test('a failed verification is fed back and the next attempt can pass', async () => {
  const { result, events, llm } = await repair([HALF, GOOD]);

  assert.equal(result.status, 'ready');
  assert.equal(result.attempts, 2);
  assert.equal(llm.calls[1].previous.length, 1);
  assert.equal(llm.calls[1].previous[0].fileContent, HALF);
  assert.equal(llm.calls[1].previous[0].failures[0].name, 'bad case');
  assert.deepEqual(
    events.filter((e) => e.type === 'attempt').map((e) => e.outcome),
    ['failed', 'passed'],
  );
});

test('an out-of-scope patch is rejected without running it', async () => {
  const { result, events, llm } = await repair([EVIL, GOOD]);

  assert.equal(result.status, 'ready');
  assert.deepEqual(verified, [GOOD], 'the evil patch never reached the sandbox');
  const rejected = events.find((e) => e.type === 'attempt' && e.outcome === 'rejected');
  assert.ok(rejected.violations.length > 0);
  assert.ok(llm.calls[1].previous[0].violations.length > 0);
});

test('invalid model output counts as a failed attempt', async () => {
  const { result, events } = await repair([new Error('model output is not valid JSON'), GOOD]);
  assert.equal(result.status, 'ready');
  const invalid = events.find((e) => e.type === 'attempt' && e.outcome === 'invalid');
  assert.match(invalid.message, /not valid JSON/);
});

test('gives up after the maximum number of attempts', async () => {
  const { result } = await repair([HALF, HALF, HALF, GOOD], { maxAttempts: 3 });
  assert.equal(result.status, 'failed');
  assert.match(result.reason, /3 attempts/);
});
