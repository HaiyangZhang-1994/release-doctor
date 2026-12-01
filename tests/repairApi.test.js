import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createApp } from '../lib/app.js';
import { createJobs } from '../lib/jobs.js';
import { createReplayLlm } from '../lib/llm.js';
import { createReleaseStore } from '../lib/releases.js';
import { runTests } from '../lib/runTests.js';
import { tempDir, serve } from './helpers.js';

const path = (p) => fileURLToPath(new URL(p, import.meta.url));
const versionsDir = path('../versions');
const scenariosFile = path('../scenarios/pricing.json');
const fixturesDir = path('../fixtures/llm');

let tmp;
let api;
let jobs;
let store;

beforeEach(async () => {
  tmp = await tempDir();
  store = createReleaseStore({ dir: tmp.dir });
  jobs = createJobs();
  const app = createApp({
    store,
    versionsDir,
    jobs,
    llm: createReplayLlm({ fixturesDir, delayMs: 0 }),
    testRelease: (fileContent) => runTests({ fileContent, scenariosFile }),
  });
  api = await serve(app);
});
afterEach(async () => {
  await api.close();
  await tmp.cleanup();
});

/** v1 live, v2 deployed and failing its tests, then rolled back: the state before a repair. */
async function brokenRelease() {
  await api.post('/api/releases', { version: 'v1' });
  await api.post('/api/releases', { version: 'v2' });
  await api.post('/api/releases/r1/deploy');
  await api.post('/api/releases/r2/deploy');
  assert.equal((await api.post('/api/tests')).body.passed, false);
  await api.post('/api/rollback', { from: 'r2', reason: 'tests failed' });
}

async function startRepair() {
  const res = await api.post('/api/repairs');
  assert.equal(res.status, 202);
  await jobs.get(res.body.id).done;
  return res.body.id;
}

test('a repair needs a failed test run', async () => {
  assert.equal((await api.post('/api/repairs')).status, 409);
  await api.post('/api/releases', { version: 'v1' });
  await api.post('/api/releases/r1/deploy');
  await api.post('/api/tests');
  assert.equal((await api.post('/api/repairs')).status, 409, 'the last run passed');
});

test('repairs the failed release and keeps the fix out of production until approved', async () => {
  await brokenRelease();
  const id = await startRepair();

  const job = await api.get(`/api/repairs/${id}`);
  assert.equal(job.body.status, 'ready');
  assert.equal(job.body.releaseId, 'r2');
  assert.equal(job.body.result.attempts, 2);
  assert.match(job.body.result.diff, /Number\.isInteger/);
  assert.equal(job.body.result.fileContent, undefined, 'the dashboard gets the diff, not the file');

  assert.equal((await store.pointer()).current, 'r1', 'nothing deployed before approval');
  assert.equal((await store.list()).length, 2, 'no release created before approval');
});

test('only one repair runs at a time', async () => {
  await brokenRelease();
  const first = await api.post('/api/repairs');
  const second = await api.post('/api/repairs');
  assert.equal(second.status, 409);
  await jobs.get(first.body.id).done;
});

test('approval deploys exactly the verified file as a new release', async () => {
  await brokenRelease();
  const id = await startRepair();

  const approved = await api.post(`/api/repairs/${id}/approve`);
  assert.equal(approved.status, 200);
  assert.equal(approved.body.release.id, 'r3');
  assert.equal(approved.body.release.hash, jobs.get(id).result.hash);
  assert.equal(approved.body.release.origin, 'repair of r2');
  assert.deepEqual(await store.pointer(), { current: 'r3', previous: 'r1' });

  const retest = await api.post('/api/tests');
  assert.equal(retest.body.releaseId, 'r3');
  assert.equal(retest.body.passed, true);

  const again = await api.post(`/api/repairs/${id}/approve`);
  assert.equal(again.body.release.id, 'r3', 'approve is idempotent');
  assert.equal((await store.list()).length, 3);
});

test('approval refuses a file that differs from the one verified', async () => {
  await brokenRelease();
  const id = await startRepair();
  jobs.get(id).result.fileContent += '\n// changed after verification\n';

  const res = await api.post(`/api/repairs/${id}/approve`);

  assert.equal(res.status, 409);
  assert.match(res.body.error, /hash/);
  assert.equal((await store.pointer()).current, 'r1');
  assert.equal((await store.list()).length, 2);
});

test('a repair that did not produce a fix cannot be approved', async () => {
  await brokenRelease();
  const job = jobs.start({ releaseId: 'r2' }, async () => ({ status: 'failed', reason: 'gave up' }));
  await job.done;
  assert.equal((await api.post(`/api/repairs/${job.id}/approve`)).status, 409);
  assert.equal((await api.post('/api/repairs/nope/approve')).status, 404);
});

test('a crash inside the repair marks the job failed', async () => {
  const job = jobs.start({ releaseId: 'r2' }, async () => {
    throw new Error('API unreachable');
  });
  await job.done;
  assert.equal(job.status, 'failed');
  assert.equal(job.result.reason, 'API unreachable');
});

test('streams progress as server-sent events', async () => {
  await brokenRelease();
  const id = await startRepair();

  const res = await fetch(`${api.base}/api/repairs/${id}/events`);
  assert.equal(res.headers.get('content-type'), 'text/event-stream');
  const events = (await res.text())
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice(6)));

  const types = events.map((e) => e.type);
  assert.ok(types.includes('diagnosis'));
  assert.deepEqual(
    events.filter((e) => e.type === 'attempt').map((e) => e.outcome),
    ['failed', 'passed'],
  );
  assert.equal(types.at(-1), 'done');
  assert.equal(events.at(-1).status, 'ready');
});

test('the state shows the latest repair and the LLM mode', async () => {
  await brokenRelease();
  const id = await startRepair();
  const state = await api.get('/api/state');
  assert.equal(state.body.repair.id, id);
  assert.equal(state.body.repair.status, 'ready');
  assert.equal(state.body.llmMode, 'replay');
});
