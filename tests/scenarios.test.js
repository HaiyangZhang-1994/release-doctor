import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createScenarioStore } from '../lib/scenarios.js';
import { tempDir } from './helpers.js';

const builtinFile = fileURLToPath(new URL('../scenarios/pricing.json', import.meta.url));
const items = [{ sku: 'TEE', priceCents: 2500, qty: 2 }];
const welcome = {
  name: 'WELCOME5 below the threshold after discount pays shipping',
  items,
  coupon: 'WELCOME5',
  expect: { subtotal: 5000, discount: 500, shipping: 599, total: 5099 },
};

let tmp;
let recorded;
let store;
beforeEach(async () => {
  tmp = await tempDir();
  recorded = [];
  store = createScenarioStore({
    builtinFile,
    dir: tmp.dir,
    now: () => new Date('2026-12-01T00:00:00Z'),
    record: async (action, extra) => recorded.push({ action, ...extra }),
  });
});
afterEach(async () => {
  await tmp.cleanup();
});

test('lists the built-in cases and no saved ones at first', async () => {
  const { description, cases } = await store.all();
  assert.match(description, /Free shipping/);
  assert.equal(cases.length, 8);
  assert.ok(cases.every((c) => c.source === 'built-in'));
});

test('a saved case is appended in the runner format and survives a restart', async () => {
  const saved = await store.add(welcome);
  assert.deepEqual(saved, {
    name: welcome.name,
    call: 'quote',
    args: [items, 'WELCOME5'],
    expect: welcome.expect,
    source: 'saved',
    savedAt: '2026-12-01T00:00:00.000Z',
  });

  const reopened = createScenarioStore({ builtinFile, dir: tmp.dir, record: async () => {} });
  const { cases } = await reopened.all();
  assert.equal(cases.length, 9);
  assert.deepEqual(cases.at(-1), saved);
  assert.deepEqual(await readdir(tmp.dir), ['scenarios.json'], 'no temp files left behind');
});

test('a case without a coupon and an expected error are saved too', async () => {
  const saved = await store.add({ name: 'negative quantity is rejected', items: [{ sku: 'A', priceCents: 100, qty: -1 }], expectError: 'RangeError' });
  assert.deepEqual(saved.args, [[{ sku: 'A', priceCents: 100, qty: -1 }]]);
  assert.equal(saved.expectError, 'RangeError');
  assert.equal(saved.expect, undefined);
});

test('the name must be new, built-in or saved', async () => {
  await assert.rejects(store.add({ ...welcome, name: 'empty cart' }), { code: 'CONFLICT' });
  await store.add(welcome);
  await assert.rejects(store.add({ ...welcome, name: ` ${welcome.name} ` }), { code: 'CONFLICT' });
  assert.equal((await store.all()).cases.length, 9);
});

test('invalid cases are rejected and nothing is saved', async () => {
  const bad = [
    { ...welcome, name: '' },
    { ...welcome, name: 'x'.repeat(121) },
    { ...welcome, items: 'TEE' },
    { ...welcome, items: [{ sku: 'TEE', priceCents: 1.5, qty: 1 }] },
    { ...welcome, coupon: 5 },
    { ...welcome, expect: undefined },
    { ...welcome, expectError: 'RangeError' },
    { ...welcome, expect: { subtotal: 5000, discount: 500, shipping: 599 } },
    { ...welcome, expect: { ...welcome.expect, extra: 1 } },
    { ...welcome, expect: { ...welcome.expect, total: '5099' } },
    { ...welcome, expect: { ...welcome.expect, total: -1 } },
    { name: 'bad error', items, expectError: 'process.exit()' },
  ];
  for (const input of bad) {
    await assert.rejects(store.add(input), { code: 'BAD_REQUEST' }, JSON.stringify(input));
  }
  assert.equal((await store.all()).cases.length, 8);
  assert.deepEqual(recorded, []);
});

test('every saved case is recorded for the audit log', async () => {
  await store.add(welcome);
  assert.deepEqual(recorded, [{ action: 'add-scenario', scenario: welcome.name }]);
});

test('concurrent saves keep every case', async () => {
  await Promise.all([1, 2, 3].map((n) => store.add({ ...welcome, name: `case ${n}` })));
  const names = (await store.all()).cases.filter((c) => c.source === 'saved').map((c) => c.name);
  assert.deepEqual(names.sort(), ['case 1', 'case 2', 'case 3']);
});
