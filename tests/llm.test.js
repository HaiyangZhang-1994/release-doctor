import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createReplayLlm, parsePatch } from '../lib/llm.js';
import { scopeCheck } from '../lib/scopeCheck.js';

const fixturesDir = fileURLToPath(new URL('../fixtures/llm', import.meta.url));

test('replay streams the recorded diagnosis in several chunks', async () => {
  const llm = createReplayLlm({ fixturesDir, delayMs: 0 });
  const chunks = [];
  const text = await llm.diagnose({ source: '', failures: [], onText: (t) => chunks.push(t) });
  assert.ok(chunks.length > 1);
  assert.equal(chunks.join(''), text);
  assert.match(text, /threshold/);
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
