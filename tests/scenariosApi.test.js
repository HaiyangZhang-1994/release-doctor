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

// v2 decides free shipping before the WELCOME5 discount; no built-in case covers WELCOME5.
const welcome = {
  name: 'WELCOME5 below the threshold after discount pays shipping',
  items: [{ sku: 'TEE', priceCents: 2500, qty: 2 }],
  coupon: 'WELCOME5',
  expect: { subtotal: 5000, discount: 500, shipping: 599, total: 5099 },
};

let tmp;
let api;
let jobs;

beforeEach(async () => {
  tmp = await tempDir();
  const store = createReleaseStore({ dir: tmp.dir });
  const scenarios = createScenarioStore({
    builtinFile: path('../scenarios/pricing.json'),
    dir: tmp.dir,
    record: store.note,
  });
  jobs = createJobs();
  const app = createApp({
    store,
    scenarios,
    jobs,
    versionsDir: path('../versions'),
    llm: createReplayLlm({ fixturesDir: path('../fixtures/llm'), delayMs: 0 }),
    testRelease: async (fileContent) =>
      runTests({ fileContent, cases: (await scenarios.all()).cases }),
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

test('a saved case is listed, audited and run with the built-in ones', async () => {
  await deployV2();
  assert.equal((await api.post('/api/tests')).body.failed, 3, 'the built-in cases miss the WELCOME5 bug');

  const saved = await api.post('/api/scenarios', welcome);
  assert.equal(saved.status, 201);
  assert.equal(saved.body.source, 'saved');

  const state = (await api.get('/api/state')).body;
  assert.equal(state.scenarios.length, 9);
  assert.deepEqual(state.scenarios.at(-1), { name: welcome.name, source: 'saved' });
  assert.deepEqual(
    state.audit.filter((e) => e.action === 'add-scenario').map((e) => e.scenario),
    [welcome.name],
  );

  const run = (await api.post('/api/tests')).body;
  assert.equal(run.total, 9);
  assert.equal(run.failed, 4);
  const result = run.results.find((r) => r.name === welcome.name);
  assert.equal(result.pass, false);
  assert.equal(result.actual.shipping, 0);
});

test('a bad case is a 400 and a duplicate name a 409', async () => {
  assert.equal((await api.post('/api/scenarios', { ...welcome, expect: undefined })).status, 400);
  assert.equal((await api.post('/api/scenarios', welcome)).status, 201);
  assert.equal((await api.post('/api/scenarios', welcome)).status, 409);
  assert.equal((await api.post('/api/scenarios', { ...welcome, name: 'empty cart' })).status, 409);
});

test('the repair is verified against saved cases too', async () => {
  // The recorded fix gets WELCOME5 right, so it passes the saved case as well.
  await api.post('/api/scenarios', welcome);
  await deployV2();
  await api.post('/api/tests');
  const ok = await api.post('/api/repairs');
  await jobs.get(ok.body.id).done;
  const ready = (await api.get(`/api/repairs/${ok.body.id}`)).body;
  assert.equal(ready.status, 'ready');
  assert.equal(ready.result.verification.total, 9);
  assert.equal(ready.result.verification.failed, 0);
});

test('a saved case the fix does not satisfy stops the repair', async () => {
  await api.post('/api/scenarios', {
    ...welcome,
    name: 'WELCOME5 takes 6 dollars off',
    expect: { subtotal: 5000, discount: 600, shipping: 599, total: 4999 },
  });
  await deployV2();
  await api.post('/api/tests');
  const started = await api.post('/api/repairs');
  await jobs.get(started.body.id).done;
  const job = (await api.get(`/api/repairs/${started.body.id}`)).body;
  assert.equal(job.status, 'failed');
});
