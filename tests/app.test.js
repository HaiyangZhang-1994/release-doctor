import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createApp } from '../lib/app.js';
import { createReleaseStore } from '../lib/releases.js';
import { runTests } from '../lib/runTests.js';
import { tempDir, serve } from './helpers.js';

const versionsDir = fileURLToPath(new URL('../versions', import.meta.url));
const scenariosFile = fileURLToPath(new URL('../scenarios/pricing.json', import.meta.url));
const cart = { items: [{ sku: 'TEE', priceCents: 2500, qty: 2 }], coupon: 'SAVE10' };

let tmp;
let api;

beforeEach(async () => {
  tmp = await tempDir();
  const store = createReleaseStore({ dir: tmp.dir });
  const testRelease = (fileContent) => runTests({ fileContent, scenariosFile });
  api = await serve(createApp({ store, versionsDir, testRelease }));
});
afterEach(async () => {
  await api.close();
  await tmp.cleanup();
});

test('creates a release from a version and lists it in the state', async () => {
  const created = await api.post('/api/releases', { version: 'v1' });
  assert.equal(created.status, 201);
  assert.equal(created.body.id, 'r1');
  assert.equal(created.body.origin, 'v1');

  const state = await api.get('/api/state');
  assert.deepEqual(state.body.pointer, { current: null, previous: null });
  assert.deepEqual(
    state.body.releases.map((r) => r.id),
    ['r1'],
  );
});

test('rejects an unknown version', async () => {
  const res = await api.post('/api/releases', { version: '../secrets' });
  assert.equal(res.status, 400);
});

test('the shop answers with the live release and follows deploy and rollback', async () => {
  assert.equal((await api.post('/shop/quote', cart)).status, 503);

  await api.post('/api/releases', { version: 'v1' });
  await api.post('/api/releases', { version: 'v2' });
  await api.post('/api/releases/r1/deploy');
  const v1Quote = await api.post('/shop/quote', cart);
  assert.equal(v1Quote.status, 200);
  assert.deepEqual(v1Quote.body, { subtotal: 5000, discount: 500, shipping: 599, total: 5099 });

  await api.post('/api/releases/r2/deploy');
  const v2Quote = await api.post('/shop/quote', cart);
  assert.equal(v2Quote.body.shipping, 0, 'v2 has the free-shipping bug');

  const rollback = await api.post('/api/rollback', { from: 'r2', reason: 'manual' });
  assert.equal(rollback.status, 200);
  assert.deepEqual(rollback.body.pointer, { current: 'r1', previous: null });
  assert.equal((await api.post('/shop/quote', cart)).body.shipping, 599);
});

test('maps store errors to HTTP status codes', async () => {
  assert.equal((await api.post('/api/releases/r9/deploy')).status, 404);

  await api.post('/api/releases', { version: 'v1' });
  await api.post('/api/releases/r1/deploy');
  assert.equal((await api.post('/api/rollback', { from: 'r1', reason: 'x' })).status, 409);
  assert.equal((await api.post('/api/rollback', {})).status, 400);
});

test('a bad cart is a 400, not a crash', async () => {
  await api.post('/api/releases', { version: 'v1' });
  await api.post('/api/releases/r1/deploy');
  const res = await api.post('/shop/quote', { items: [{ sku: 'TEE', priceCents: 100, qty: 0 }] });
  assert.equal(res.status, 400);
  assert.match(res.body.error, /invalid quantity/);
});

test('runs the scenarios against the live release and keeps the result', async () => {
  assert.equal((await api.post('/api/tests')).status, 409, 'nothing deployed yet');

  await api.post('/api/releases', { version: 'v1' });
  await api.post('/api/releases', { version: 'v2' });
  await api.post('/api/releases/r1/deploy');
  const pass = await api.post('/api/tests');
  assert.equal(pass.status, 200);
  assert.equal(pass.body.releaseId, 'r1');
  assert.equal(pass.body.passed, true);

  await api.post('/api/releases/r2/deploy');
  const fail = await api.post('/api/tests');
  assert.equal(fail.body.releaseId, 'r2');
  assert.equal(fail.body.passed, false);
  assert.equal(fail.body.failed, 3);

  const state = await api.get('/api/state');
  assert.equal(state.body.lastTest.releaseId, 'r2');
  assert.equal(state.body.lastTest.failed, 3);
});

test('serves the dashboard', async () => {
  const res = await fetch(`${api.base}/`);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Release Doctor/);
});
