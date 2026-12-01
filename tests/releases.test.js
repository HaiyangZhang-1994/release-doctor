import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, readdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createReleaseStore } from '../lib/releases.js';

let dir;
const fixedNow = () => new Date('2026-01-01T00:00:00Z');
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'releases-test-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

test('create assigns sequential ids and stores the content with its hash', async () => {
  const store = createReleaseStore({ dir, now: fixedNow });

  const r1 = await store.create({ fileContent: 'one', origin: 'v1' });
  const r2 = await store.create({ fileContent: 'two', origin: 'v2' });

  assert.equal(r1.id, 'r1');
  assert.equal(r2.id, 'r2');
  assert.equal(r1.hash, sha256('one'));
  assert.equal(r1.origin, 'v1');
  assert.equal(r1.createdAt, '2026-01-01T00:00:00.000Z');
  assert.equal(await store.readSource('r2'), 'two');
  assert.deepEqual(
    (await store.list()).map((r) => r.id),
    ['r1', 'r2'],
  );
});

test('concurrent creates get distinct ids', async () => {
  const store = createReleaseStore({ dir, now: fixedNow });
  const created = await Promise.all(
    [1, 2, 3, 4, 5].map((n) => store.create({ fileContent: `v${n}`, origin: 'test' })),
  );
  assert.deepEqual(created.map((r) => r.id).sort(), ['r1', 'r2', 'r3', 'r4', 'r5']);
});

test('readSource refuses a release whose file was changed after creation', async () => {
  const store = createReleaseStore({ dir, now: fixedNow });
  await store.create({ fileContent: 'original', origin: 'v1' });
  await writeFile(join(dir, 'releases', 'r1', 'pricing.js'), 'tampered');

  await assert.rejects(store.readSource('r1'), { code: 'INTEGRITY' });
});

test('the pointer starts empty and deploy moves current to previous', async () => {
  const store = createReleaseStore({ dir, now: fixedNow });
  await store.create({ fileContent: 'one', origin: 'v1' });
  await store.create({ fileContent: 'two', origin: 'v2' });
  assert.deepEqual(await store.pointer(), { current: null, previous: null });

  await store.deploy('r1');
  const result = await store.deploy('r2');

  assert.equal(result.changed, true);
  assert.deepEqual(await store.pointer(), { current: 'r2', previous: 'r1' });
});

test('deploying the current release again is a no-op', async () => {
  const store = createReleaseStore({ dir, now: fixedNow });
  await store.create({ fileContent: 'one', origin: 'v1' });
  await store.create({ fileContent: 'two', origin: 'v2' });
  await store.deploy('r1');
  await store.deploy('r2');

  const result = await store.deploy('r2');

  assert.equal(result.changed, false);
  assert.deepEqual(await store.pointer(), { current: 'r2', previous: 'r1' });
});

test('deploying an unknown release fails', async () => {
  const store = createReleaseStore({ dir, now: fixedNow });
  await assert.rejects(store.deploy('r9'), { code: 'NOT_FOUND' });
});

test('a release id is only ever rN: paths outside the releases are refused', async () => {
  const store = createReleaseStore({ dir, now: fixedNow });
  await store.create({ fileContent: 'one', origin: 'v1' });
  // A complete-looking release one level up, reachable as '..' if ids were not checked.
  await writeFile(join(dir, 'pricing.js'), 'outside');
  await writeFile(join(dir, 'manifest.json'), JSON.stringify({ id: '..', hash: sha256('outside') }));

  for (const id of ['..', 'r1/..', '../releases/r1', 'r1 ', '']) {
    assert.equal(await store.get(id), null, `get ${JSON.stringify(id)}`);
    await assert.rejects(store.readSource(id), { code: 'NOT_FOUND' });
    await assert.rejects(store.deploy(id), { code: 'NOT_FOUND' });
  }
  assert.deepEqual(await store.pointer(), { current: null, previous: null });
});

test('deploy refuses a release whose file was changed after creation', async () => {
  const store = createReleaseStore({ dir, now: fixedNow });
  await store.create({ fileContent: 'one', origin: 'v1' });
  await store.create({ fileContent: 'two', origin: 'v2' });
  await store.deploy('r1');
  await writeFile(join(dir, 'releases', 'r2', 'pricing.js'), 'tampered');

  await assert.rejects(store.deploy('r2'), { code: 'INTEGRITY' });
  assert.deepEqual(await store.pointer(), { current: 'r1', previous: null });
});

test('rollback switches back to the previous release', async () => {
  const store = createReleaseStore({ dir, now: fixedNow });
  await store.create({ fileContent: 'one', origin: 'v1' });
  await store.create({ fileContent: 'two', origin: 'v2' });
  await store.deploy('r1');
  await store.deploy('r2');

  const result = await store.rollback({ from: 'r2', reason: 'tests failed' });

  assert.equal(result.changed, true);
  assert.deepEqual(await store.pointer(), { current: 'r1', previous: null });
});

test('a second rollback from the same release is a no-op', async () => {
  const store = createReleaseStore({ dir, now: fixedNow });
  await store.create({ fileContent: 'one', origin: 'v1' });
  await store.create({ fileContent: 'two', origin: 'v2' });
  await store.deploy('r1');
  await store.deploy('r2');
  await store.rollback({ from: 'r2', reason: 'first click' });

  const result = await store.rollback({ from: 'r2', reason: 'double click' });

  assert.equal(result.changed, false);
  assert.deepEqual(await store.pointer(), { current: 'r1', previous: null });
});

test('rollback with nothing to roll back to fails', async () => {
  const store = createReleaseStore({ dir, now: fixedNow });
  await store.create({ fileContent: 'one', origin: 'v1' });
  await store.deploy('r1');

  await assert.rejects(store.rollback({ from: 'r1', reason: 'x' }), { code: 'NO_PREVIOUS' });
});

test('the pointer survives a restart and leaves no temp files', async () => {
  const store = createReleaseStore({ dir, now: fixedNow });
  await store.create({ fileContent: 'one', origin: 'v1' });
  await store.deploy('r1');

  const reopened = createReleaseStore({ dir, now: fixedNow });

  assert.deepEqual(await reopened.pointer(), { current: 'r1', previous: null });
  const leftovers = (await readdir(dir)).filter((name) => name.includes('.tmp'));
  assert.deepEqual(leftovers, []);
  const releaseLeftovers = (await readdir(join(dir, 'releases'))).filter((n) => n.startsWith('.'));
  assert.deepEqual(releaseLeftovers, []);
});

test('deploy and rollback are written to the audit log', async () => {
  const store = createReleaseStore({ dir, now: fixedNow });
  await store.create({ fileContent: 'one', origin: 'v1' });
  await store.create({ fileContent: 'two', origin: 'v2' });
  await store.deploy('r1');
  await store.deploy('r2');
  await store.rollback({ from: 'r2', reason: 'tests failed' });

  const lines = (await readFile(join(dir, 'audit.jsonl'), 'utf8')).trim().split('\n');
  const entries = lines.map((line) => JSON.parse(line));

  assert.deepEqual(
    entries.map((e) => [e.action, e.from, e.to]),
    [
      ['create', null, 'r1'],
      ['create', null, 'r2'],
      ['deploy', null, 'r1'],
      ['deploy', 'r1', 'r2'],
      ['rollback', 'r2', 'r1'],
    ],
  );
  assert.equal(entries[4].reason, 'tests failed');
  assert.equal(entries[4].at, '2026-01-01T00:00:00.000Z');
  assert.deepEqual(await store.audit(), entries);
});
