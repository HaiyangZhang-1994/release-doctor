import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMutex } from '../lib/mutex.js';

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('runs one task at a time, in order', async () => {
  const lock = createMutex();
  const log = [];
  const task = (name) => async () => {
    log.push(`${name} start`);
    await tick();
    log.push(`${name} end`);
    return name;
  };

  const results = await Promise.all([lock(task('a')), lock(task('b'))]);

  assert.deepEqual(results, ['a', 'b']);
  assert.deepEqual(log, ['a start', 'a end', 'b start', 'b end']);
});

test('a failing task does not block the next one', async () => {
  const lock = createMutex();
  const failed = lock(async () => {
    throw new Error('boom');
  });
  await assert.rejects(failed, /boom/);
  assert.equal(await lock(async () => 'next'), 'next');
});
