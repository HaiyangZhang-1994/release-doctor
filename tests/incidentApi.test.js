import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createApp } from '../lib/app.js';
import { createJobs } from '../lib/jobs.js';
import { createReplayLlm } from '../lib/llm.js';
import { createReleaseStore } from '../lib/releases.js';
import { runTests } from '../lib/runTests.js';
import { createScenarioStore } from '../lib/scenarios.js';
import { tempDir, serve } from './helpers.js';

const path = (p) => fileURLToPath(new URL(p, import.meta.url));
const welcomeCart = { items: [{ sku: 'TEE', priceCents: 2500, qty: 2 }], coupon: 'WELCOME5' };
const correct = { subtotal: 5000, discount: 500, shipping: 599, total: 5099 };

let tmp;
let api;
let jobs;
let store;
let scenarios;

beforeEach(async () => {
  tmp = await tempDir();
  store = createReleaseStore({ dir: tmp.dir });
  scenarios = createScenarioStore({ builtinFile: path('../scenarios/pricing.json'), dir: tmp.dir, record: store.note });
  jobs = createJobs();
  const app = createApp({
    store,
    scenarios,
    jobs,
    versionsDir: path('../versions'),
    llm: createReplayLlm({ fixturesDir: path('../fixtures/llm'), delayMs: 0 }),
    testRelease: async (fileContent, extra = []) =>
      runTests({ fileContent, cases: [...(await scenarios.all()).cases, ...extra] }),
  });
  api = await serve(app);
});
afterEach(async () => {
  await api.close();
  await tmp.cleanup();
});

async function deployV2() {
  await api.post('/api/releases', { version: 'v1' });
  await api.post('/api/releases', { version: 'v2' });
  await api.post('/api/releases/r1/deploy');
  await api.post('/api/releases/r2/deploy');
}

/** Wait until the incident pauses for a decision, or finishes. */
async function settled(id) {
  const job = jobs.get(id);
  while (job.status === 'running' && !job.waiting) await new Promise((resolve) => setTimeout(resolve, 5));
  return job;
}

/** v2 live, its tests fail: the AI steps in on its own. */
async function failedTests() {
  await deployV2();
  const run = await api.post('/api/tests');
  assert.equal(run.body.passed, false);
  assert.ok(run.body.incidentId, 'a failed run opens an incident');
  return run.body.incidentId;
}

async function acceptedFix(id, body = {}) {
  await settled(id);
  assert.equal((await api.post(`/api/incidents/${id}/accept`, body)).status, 202);
  await jobs.get(id).done;
  return jobs.get(id);
}

test('a failed test run opens an incident that diagnoses, then waits for a human', async () => {
  const id = await failedTests();
  const job = await settled(id);
  assert.equal(job.kind, 'test');
  assert.equal(job.stage, 'awaiting-acceptance');
  assert.ok(job.events.some((e) => e.type === 'diagnosis'));
  assert.ok(!job.events.some((e) => e.type === 'attempt'), 'no patch before acceptance');

  const state = (await api.get('/api/state')).body;
  assert.equal(state.incident.id, id);
  assert.equal(state.incident.waiting, 'accept');
  assert.equal(state.llmMode, 'replay');
  await api.post(`/api/incidents/${id}/dismiss`);
});

test('only one incident at a time; dismissing frees the way', async () => {
  const id = await failedTests();
  await settled(id);
  const again = await api.post('/api/tests');
  assert.equal(again.body.incidentId, null, 'no second incident while one is open');
  assert.equal((await api.post('/api/incidents', welcomeCart)).status, 409);

  assert.equal((await api.post(`/api/incidents/${id}/dismiss`)).status, 202);
  await jobs.get(id).done;
  assert.equal(jobs.get(id).status, 'dismissed');
  assert.ok((await api.post('/api/tests')).body.incidentId);
});

test('accepted: the fix is verified but nothing ships before approval', async () => {
  const id = await failedTests();
  const job = await acceptedFix(id);
  assert.equal(job.status, 'ready');
  assert.equal(job.result.attempts, 2);
  assert.equal(job.result.review.applicable, false, 'a test failure brings no new case');

  const shown = (await api.get(`/api/incidents/${id}`)).body;
  assert.match(shown.result.diff, /Number\.isInteger/);
  assert.equal(shown.result.fileContent, undefined, 'the dashboard gets the diff, not the file');
  assert.equal((await store.pointer()).current, 'r2');
  assert.equal((await store.list()).length, 2, 'no release created before approval');
});

test('a failed run does not replace a fix that waits for approval', async () => {
  const id = await failedTests();
  await acceptedFix(id);
  const rerun = await api.post('/api/tests');
  assert.equal(rerun.body.passed, false, 'the broken release is still live');
  assert.equal(rerun.body.incidentId, null, 'no new incident over the pending fix');
  assert.equal((await api.get('/api/state')).body.incident.id, id);
  assert.equal((await api.post(`/api/incidents/${id}/approve`)).status, 200);
});

test('a reported quote does not replace a fix that waits for approval either', async () => {
  const id = await failedTests();
  await acceptedFix(id);
  const report = await api.post('/api/incidents', welcomeCart);
  assert.equal(report.status, 409);
  assert.match(report.body.error, /waiting for approval/);
  assert.equal((await api.get('/api/state')).body.incident.id, id);
  assert.equal((await api.post(`/api/incidents/${id}/approve`)).status, 200);
});

test('approval after rolling back the broken release still ships the fix', async () => {
  const id = await failedTests();
  await acceptedFix(id);
  assert.equal((await api.post('/api/rollback', { from: 'r2' })).body.pointer.current, 'r1');
  const approved = await api.post(`/api/incidents/${id}/approve`);
  assert.equal(approved.status, 200);
  assert.equal((await store.pointer()).current, 'r3');
});

test('approval is refused when another release went live since the incident opened', async () => {
  const id = await failedTests();
  await acceptedFix(id);
  await api.post('/api/releases', { version: 'v1' });
  await api.post('/api/releases/r3/deploy');
  const res = await api.post(`/api/incidents/${id}/approve`);
  assert.equal(res.status, 409);
  assert.match(res.body.error, /live release changed/);
  assert.equal((await store.list()).length, 3, 'no release created from the stale fix');
  assert.equal((await store.pointer()).current, 'r3');
});

test('approval deploys exactly the verified file as a new release', async () => {
  const id = await failedTests();
  const job = await acceptedFix(id);

  const approved = await api.post(`/api/incidents/${id}/approve`);
  assert.equal(approved.status, 200);
  assert.equal(approved.body.release.id, 'r3');
  assert.equal(approved.body.release.hash, job.result.hash);
  assert.equal(approved.body.release.origin, 'repair of r2');
  assert.equal((await store.pointer()).current, 'r3');
  assert.equal((await api.post('/api/tests')).body.passed, true);

  const again = await api.post(`/api/incidents/${id}/approve`);
  assert.equal(again.body.release.id, 'r3', 'approve is idempotent');
  assert.equal((await store.list()).length, 3);
});

test('approval refuses a file that differs from the one verified', async () => {
  const id = await failedTests();
  const job = await acceptedFix(id);
  job.result.fileContent += '\n// changed after verification\n';

  const res = await api.post(`/api/incidents/${id}/approve`);
  assert.equal(res.status, 409);
  assert.match(res.body.error, /hash/);
  assert.equal((await store.list()).length, 2);
});

test('decisions are refused at the wrong time or for unknown incidents', async () => {
  const id = await failedTests();
  await settled(id);
  assert.equal((await api.post(`/api/incidents/${id}/approve`)).status, 409, 'nothing to approve yet');
  assert.equal((await api.post(`/api/incidents/${id}/case`, { add: true })).status, 409);
  await acceptedFix(id);
  assert.equal((await api.post(`/api/incidents/${id}/accept`)).status, 409, 'already accepted');
  assert.equal((await api.post(`/api/incidents/${id}/case`, { add: true })).status, 409, 'no new case');
  assert.equal((await api.post('/api/incidents/nope/approve')).status, 404);
});

test('a crash inside an incident marks it failed', async () => {
  const job = jobs.start({ kind: 'test', releaseId: 'r2' }, async () => {
    throw new Error('API unreachable');
  });
  await job.done;
  assert.equal(job.status, 'failed');
  assert.equal(job.result.reason, 'API unreachable');
});

test('a reported quote: the model proposes the answer, the human confirms, the case is verified and reviewed', async () => {
  await deployV2();
  const opened = await api.post('/api/incidents', welcomeCart);
  assert.equal(opened.status, 202);
  const id = opened.body.id;
  const job = await settled(id);
  assert.equal(job.kind, 'report');
  assert.deepEqual(job.report.actual, { subtotal: 5000, discount: 500, shipping: 0, total: 4500 });
  assert.deepEqual(job.events.find((e) => e.type === 'expectation').expect, correct);

  assert.equal((await api.post(`/api/incidents/${id}/accept`, { expect: { ...correct, total: -1 } })).status, 400);
  const done = await acceptedFix(id, { expect: correct });
  assert.equal(done.status, 'ready');
  assert.equal(done.result.verification.total, 9, 'the eight cases plus the reported one');
  assert.ok(done.result.verification.results.some((r) => r.name === done.result.candidate.name && r.pass));
  assert.equal(done.result.review.recommendation, 'add');
  assert.equal(done.result.review.checks.failsOnBroken, true);
  assert.ok(done.result.review.checks.alsoFailingOnBroken.length > 0);
});

test('the human adds the reviewed case, or skips it; either way it is audited once', async () => {
  await deployV2();
  const id = (await api.post('/api/incidents', welcomeCart)).body.id;
  await acceptedFix(id, { expect: correct });

  const added = await api.post(`/api/incidents/${id}/case`, { add: true, name: 'WELCOME5 order pays shipping below the threshold' });
  assert.equal(added.status, 200);
  assert.equal(added.body.added, true);
  const saved = (await scenarios.all()).cases.at(-1);
  assert.equal(saved.name, 'WELCOME5 order pays shipping below the threshold');
  assert.deepEqual(saved.expect, correct);
  assert.deepEqual(saved.args, [welcomeCart.items, 'WELCOME5']);

  const again = await api.post(`/api/incidents/${id}/case`, { add: false });
  assert.equal(again.body.added, true, 'the decision is taken once');
  const audit = (await api.get('/api/state')).body.audit;
  assert.equal(audit.filter((e) => e.action === 'add-scenario').length, 1);
});

test('skipping the case is audited too', async () => {
  await deployV2();
  const id = (await api.post('/api/incidents', welcomeCart)).body.id;
  await acceptedFix(id, { expect: correct });
  const skipped = await api.post(`/api/incidents/${id}/case`, { add: false });
  assert.equal(skipped.body.added, false);
  assert.equal((await scenarios.all()).cases.length, 8);
  const audit = (await api.get('/api/state')).body.audit;
  assert.ok(audit.some((e) => e.action === 'skip-scenario' && e.incident === id));
});

test('reporting needs a live release and a valid cart', async () => {
  assert.equal((await api.post('/api/incidents', welcomeCart)).status, 503);
  await deployV2();
  assert.equal((await api.post('/api/incidents', { items: 'x' })).status, 400);
});

test('streams the incident as server-sent events', async () => {
  const id = await failedTests();
  await acceptedFix(id);
  const res = await fetch(`${api.base}/api/incidents/${id}/events`);
  assert.equal(res.headers.get('content-type'), 'text/event-stream');
  const events = (await res.text())
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice(6)));
  const stages = events.filter((e) => e.type === 'stage').map((e) => e.stage);
  assert.deepEqual(stages, ['diagnosing', 'awaiting-acceptance', 'repairing', 'reviewing']);
  assert.deepEqual(
    events.filter((e) => e.type === 'attempt').map((e) => e.outcome),
    ['failed', 'passed'],
  );
  assert.equal(events.at(-1).type, 'done');
  assert.equal(events.at(-1).status, 'ready');
});
