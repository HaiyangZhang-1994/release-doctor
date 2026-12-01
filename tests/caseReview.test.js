import { test } from 'node:test';
import assert from 'node:assert/strict';
import { caseChecks, reviewCandidate } from '../lib/caseReview.js';

const cart = [[{ sku: 'TEE', priceCents: 2500, qty: 2 }], 'WELCOME5'];
const candidate = {
  name: 'reported quote',
  call: 'quote',
  args: cart,
  expect: { subtotal: 5000, discount: 500, shipping: 599, total: 5099 },
};
const existing = [
  { name: 'SAVE10 below threshold', call: 'quote', args: [[{ sku: 'TEE', priceCents: 2500, qty: 2 }], 'SAVE10'], expect: {} },
  { name: 'empty cart', call: 'quote', args: [[]], expect: {} },
];
const run = (failing) => ({
  results: [...existing, candidate].map((c) => ({ name: c.name, pass: !failing.includes(c.name) })),
});
const brokenRun = run(['SAVE10 below threshold', 'reported quote']);
const fixedRun = run([]);

function fakeLlm(answer) {
  const calls = [];
  return {
    calls,
    async reviewCase(input) {
      calls.push(input);
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
}

test('checks: a new case that catches the bug, and who else caught it', () => {
  assert.deepEqual(caseChecks({ candidate, existing, brokenRun, fixedRun }), {
    duplicateOf: null,
    failsOnBroken: true,
    passesOnFix: true,
    alsoFailingOnBroken: ['SAVE10 below threshold'],
  });
});

test('checks: same input as an existing case is a duplicate', () => {
  const twin = { ...existing[0], name: 'twin', args: structuredClone(cart) };
  const checks = caseChecks({ candidate, existing: [...existing, twin], brokenRun, fixedRun });
  assert.equal(checks.duplicateOf, 'twin');
});

test('the model decides only when the checks leave it open', async () => {
  const llm = fakeLlm({ recommendation: 'add', reason: 'covers WELCOME5' });
  const review = await reviewCandidate({ candidate, existing, brokenRun, fixedRun, llm });
  assert.equal(review.recommendation, 'add');
  assert.equal(review.reason, 'covers WELCOME5');
  assert.equal(review.by, 'model');
  assert.equal(llm.calls.length, 1);
  assert.deepEqual(llm.calls[0].checks, review.checks);
});

test('a duplicate is skipped without asking the model', async () => {
  const llm = fakeLlm({ recommendation: 'add', reason: 'x' });
  const twin = { ...existing[0], name: 'twin', args: structuredClone(cart) };
  const review = await reviewCandidate({ candidate, existing: [twin], brokenRun, fixedRun, llm });
  assert.equal(review.recommendation, 'skip');
  assert.match(review.reason, /twin/);
  assert.equal(review.by, 'checks');
  assert.equal(llm.calls.length, 0);
});

test('a case that passes on the broken release is skipped: it would not catch the bug', async () => {
  const llm = fakeLlm({ recommendation: 'add', reason: 'x' });
  const review = await reviewCandidate({ candidate, existing, brokenRun: run([]), fixedRun, llm });
  assert.equal(review.recommendation, 'skip');
  assert.match(review.reason, /would not have caught/);
  assert.equal(llm.calls.length, 0);
});

test('if the model review fails, the checks still give a recommendation', async () => {
  const llm = fakeLlm(new Error('API unreachable'));
  const review = await reviewCandidate({ candidate, existing, brokenRun, fixedRun, llm });
  assert.equal(review.recommendation, 'add');
  assert.equal(review.by, 'checks');
  assert.match(review.reason, /API unreachable/);
});
