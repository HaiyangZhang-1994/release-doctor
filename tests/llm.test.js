import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createReplayLlm, parseExpectation, parsePatch, parseReview } from '../lib/llm.js';
import { scopeCheck } from '../lib/scopeCheck.js';

const fixturesDir = fileURLToPath(new URL('../fixtures/llm', import.meta.url));

test('replay streams the recorded diagnosis in several chunks', async () => {
  const llm = createReplayLlm({ fixturesDir, delayMs: 0 });
  const chunks = [];
  const text = await llm.diagnose({ kind: 'test', source: '', failures: [], onText: (t) => chunks.push(t) });
  assert.ok(chunks.length > 1);
  assert.equal(chunks.join(''), text);
  assert.match(text, /threshold/);
});

test('replay has a separate diagnosis for a reported quote', async () => {
  const llm = createReplayLlm({ fixturesDir, delayMs: 0 });
  const text = await llm.diagnose({ kind: 'report', source: '', failures: [], onText: () => {} });
  assert.match(text, /WELCOME5/);
});

test('replay proposes the correct answer for the reported quote', async () => {
  const llm = createReplayLlm({ fixturesDir, delayMs: 0 });
  const answer = await llm.expectation({ source: '', report: {}, diagnosis: '' });
  assert.deepEqual(answer.expect, { subtotal: 5000, discount: 500, shipping: 599, total: 5099 });
  assert.ok(answer.reasoning.length > 0);
});

test('replay reviews a candidate test case', async () => {
  const llm = createReplayLlm({ fixturesDir, delayMs: 0 });
  const review = await llm.reviewCase({ candidate: {}, existing: [], checks: {} });
  assert.equal(review.recommendation, 'add');
  assert.ok(review.reason.length > 0);
});

test('parseExpectation accepts a quote or an error', () => {
  const quote = { subtotal: 5000, discount: 500, shipping: 599, total: 5099 };
  assert.deepEqual(
    parseExpectation(JSON.stringify({ reasoning: 'r', outcome: 'quote', expect: quote, expectError: '' })),
    { reasoning: 'r', expect: quote },
  );
  assert.deepEqual(
    parseExpectation(JSON.stringify({ reasoning: 'r', outcome: 'error', expect: { ...quote, total: 0 }, expectError: 'RangeError' })),
    { reasoning: 'r', expectError: 'RangeError' },
  );
});

test('parseExpectation rejects malformed answers', () => {
  const quote = { subtotal: 1, discount: 0, shipping: 0, total: 1 };
  const bad = [
    'not json',
    { reasoning: 'r', outcome: 'maybe', expect: quote, expectError: '' },
    { reasoning: 'r', outcome: 'quote', expect: { ...quote, total: -1 }, expectError: '' },
    { reasoning: 'r', outcome: 'quote', expect: { ...quote, total: 1.5 }, expectError: '' },
    { reasoning: 'r', outcome: 'quote', expect: { subtotal: 1 }, expectError: '' },
    { reasoning: 'r', outcome: 'error', expect: quote, expectError: 'process.exit()' },
    { reasoning: 'r', outcome: 'quote', expect: quote, expectError: '', extra: 1 },
  ];
  for (const value of bad) {
    assert.throws(() => parseExpectation(typeof value === 'string' ? value : JSON.stringify(value)), JSON.stringify(value));
  }
});

test('parseReview accepts add or skip with a reason', () => {
  assert.deepEqual(parseReview(JSON.stringify({ recommendation: 'skip', reason: 'duplicate' })), {
    recommendation: 'skip',
    reason: 'duplicate',
  });
  assert.throws(() => parseReview(JSON.stringify({ recommendation: 'maybe', reason: 'x' })), /recommendation/);
  assert.throws(() => parseReview(JSON.stringify({ recommendation: 'add' })), /reason/);
  assert.throws(() => parseReview(JSON.stringify({ recommendation: 'add', reason: 'x', more: 1 })), /unexpected/);
});

test('replay returns one recorded patch per attempt, each within scope', async () => {
  const llm = createReplayLlm({ fixturesDir, delayMs: 0 });
  const first = await llm.propose({ attempt: 1 });
  const second = await llm.propose({ attempt: 2 });
  assert.notEqual(first.fileContent, second.fileContent);
  assert.ok(scopeCheck(first.fileContent).ok);
  assert.ok(scopeCheck(second.fileContent).ok);
  assert.ok(first.explanation.length > 0);
});

test('replay fails clearly when no fixture is recorded for an attempt', async () => {
  const llm = createReplayLlm({ fixturesDir, delayMs: 0 });
  await assert.rejects(llm.propose({ attempt: 9 }), /no recorded patch for attempt 9/);
});

test('parsePatch accepts a valid model answer', () => {
  const patch = parsePatch(JSON.stringify({ explanation: 'fix', fileContent: 'export function quote() {}' }));
  assert.deepEqual(patch, { explanation: 'fix', fileContent: 'export function quote() {}' });
});

test('parsePatch rejects malformed answers', () => {
  assert.throws(() => parsePatch('not json'), /not valid JSON/);
  assert.throws(() => parsePatch('[]'), /object/);
  assert.throws(() => parsePatch(JSON.stringify({ explanation: 'x' })), /fileContent/);
  assert.throws(() => parsePatch(JSON.stringify({ explanation: 1, fileContent: 'x' })), /explanation/);
  assert.throws(
    () => parsePatch(JSON.stringify({ explanation: 'x', fileContent: 'x', path: 'scenarios/pricing.json' })),
    /unexpected field: path/,
  );
});
