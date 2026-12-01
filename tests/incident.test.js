import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runIncident } from '../lib/incident.js';

const BROKEN = 'export function quote() { return "broken"; }';
const FIXED = 'export function quote() { return "fixed"; }';

const oldCases = [{ name: 'old case', call: 'quote', args: [[]], expect: {} }];
const reported = {
  cart: { items: [{ sku: 'TEE', priceCents: 2500, qty: 2 }], coupon: 'WELCOME5' },
  actual: { subtotal: 5000, discount: 500, shipping: 0, total: 4500 },
};
const candidate = {
  name: 'reported quote',
  call: 'quote',
  args: [reported.cart.items, 'WELCOME5'],
  expect: { subtotal: 5000, discount: 500, shipping: 599, total: 5099 },
};

/** A fake sandbox: the broken file fails every case, the fixed one passes them all. */
function fakeRunCases(runs) {
  return async (fileContent, extra = []) => {
    const cases = [...oldCases, ...extra];
    runs.push({ fileContent, names: cases.map((c) => c.name) });
    const pass = fileContent === FIXED;
    return {
      passed: pass,
      total: cases.length,
      failed: pass ? 0 : cases.length,
      hash: `hash-${fileContent.length}`,
      results: cases.map((c) => ({ name: c.name, pass, expected: c.expect, actual: pass ? c.expect : 'wrong' })),
    };
  };
}

function fakeLlm({ expectation = { reasoning: 'r', expect: candidate.expect } } = {}) {
  const calls = { diagnose: [], expectation: 0, propose: [], reviewCase: 0 };
  return {
    calls,
    async diagnose({ kind, failures, onText }) {
      calls.diagnose.push({ kind, failures });
      onText('root cause');
      return 'root cause';
    },
    async expectation() {
      calls.expectation += 1;
      if (expectation instanceof Error) throw expectation;
      return expectation;
    },
    async propose(input) {
      calls.propose.push(input);
      return { explanation: 'fixed it', fileContent: FIXED };
    },
    async reviewCase() {
      calls.reviewCase += 1;
      return { recommendation: 'add', reason: 'new coverage' };
    },
  };
}

async function incident({ kind, decision, llm = fakeLlm(), testResult }) {
  const events = [];
  const stages = [];
  const waits = [];
  const runs = [];
  const result = await runIncident({
    incident: { kind, releaseId: 'r2', report: kind === 'report' ? reported : undefined, testResult },
    source: BROKEN,
    llm,
    runCases: fakeRunCases(runs),
    listCases: async () => oldCases,
    emit: (e) => events.push(e),
    stage: (s) => stages.push(s),
    waitFor: async (name) => {
      waits.push(name);
      return decision;
    },
  });
  return { result, events, stages, waits, runs, llm };
}

const failedRun = {
  passed: false,
  total: 1,
  failed: 1,
  results: [{ name: 'old case', pass: false, expected: {}, actual: 'wrong' }],
};

test('a failed test run: diagnose, wait for acceptance, repair; no new case to review', async () => {
  const { result, events, stages, waits, llm } = await incident({ kind: 'test', testResult: failedRun, decision: {} });

  assert.deepEqual(stages, ['diagnosing', 'awaiting-acceptance', 'repairing', 'reviewing']);
  assert.deepEqual(waits, ['accept']);
  assert.equal(llm.calls.diagnose[0].kind, 'test');
  assert.equal(llm.calls.expectation, 0, 'nothing to propose: the cases are known');
  assert.equal(llm.calls.propose[0].diagnosis, 'root cause', 'the repair reuses the diagnosis');
  assert.equal(result.status, 'ready');
  assert.equal(result.fileContent, FIXED);
  assert.equal(result.candidate, null);
  assert.equal(result.review.applicable, false);
  assert.equal(llm.calls.reviewCase, 0);
  assert.ok(events.some((e) => e.type === 'diagnosis'));
});

test('a reported quote: the model proposes the answer, the human-confirmed case joins the runs', async () => {
  const { result, events, waits, runs, llm } = await incident({ kind: 'report', decision: { candidate } });

  assert.equal(llm.calls.diagnose[0].kind, 'report');
  assert.deepEqual(llm.calls.diagnose[0].failures, [
    { name: 'reported quote', args: candidate.args, actual: reported.actual },
  ]);
  const proposal = events.find((e) => e.type === 'expectation');
  assert.deepEqual(proposal.expect, candidate.expect);
  assert.deepEqual(waits, ['accept']);

  assert.deepEqual(runs[0], { fileContent: BROKEN, names: ['old case', 'reported quote'] }, 'broken release first');
  assert.ok(runs.slice(1).every((r) => r.names.includes('reported quote')), 'every verification includes it');
  assert.equal(result.status, 'ready');
  assert.deepEqual(result.candidate, candidate);
  assert.equal(result.review.recommendation, 'add');
  assert.equal(result.review.by, 'model');
  assert.equal(result.review.checks.failsOnBroken, true);
});

test('dismissing stops the incident before any patch is asked for', async () => {
  const { result, llm, stages } = await incident({ kind: 'report', decision: { dismiss: true } });
  assert.equal(result.status, 'dismissed');
  assert.equal(llm.calls.propose.length, 0);
  assert.ok(!stages.includes('repairing'));
});

test('if the model cannot propose an answer, the human still can', async () => {
  const llm = fakeLlm({ expectation: new Error('refused') });
  const { result, events } = await incident({ kind: 'report', decision: { candidate }, llm });
  const proposal = events.find((e) => e.type === 'expectation');
  assert.equal(proposal.expect, undefined);
  assert.match(proposal.error, /refused/);
  assert.equal(result.status, 'ready');
});
