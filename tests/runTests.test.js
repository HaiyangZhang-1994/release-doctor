import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runTests } from '../lib/runTests.js';
import { sha256 } from '../lib/releases.js';
import { tempDir } from './helpers.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const scenariosFile = join(root, 'scenarios', 'pricing.json');
const v1 = await readFile(join(root, 'versions', 'v1', 'pricing.js'), 'utf8');
const v2 = await readFile(join(root, 'versions', 'v2', 'pricing.js'), 'utf8');

let tmp;
beforeEach(async () => {
  tmp = await tempDir('sandbox-root-');
});
afterEach(async () => {
  await tmp.cleanup();
});

const run = (fileContent, opts = {}) =>
  runTests({ fileContent, scenariosFile, tmpRoot: tmp.dir, ...opts });

test('v1 passes every scenario and the result names the tested hash', async () => {
  const result = await run(v1);
  assert.equal(result.error, undefined);
  assert.equal(result.passed, true);
  assert.equal(result.total, 8);
  assert.equal(result.failed, 0);
  assert.equal(result.hash, sha256(v1));
});

test('v2 fails the free-shipping and quantity scenarios with details', async () => {
  const result = await run(v2);
  assert.equal(result.passed, false);
  const failed = result.results.filter((r) => !r.pass);
  assert.deepEqual(
    failed.map((r) => r.name),
    [
      'a discount that drops the order below the threshold brings shipping back',
      'zero quantity is rejected',
      'fractional quantity is rejected',
    ],
  );
  assert.deepEqual(failed[0].expected, { subtotal: 5000, discount: 500, shipping: 599, total: 5099 });
  assert.deepEqual(failed[0].actual, { subtotal: 5000, discount: 500, shipping: 0, total: 4500 });
  assert.match(failed[1].error, /expected RangeError/);
});

test('the sandbox directory is removed afterwards', async () => {
  await run(v1);
  assert.deepEqual(await readdir(tmp.dir), []);
});

test('an endless loop is killed at the time limit', async () => {
  const started = Date.now();
  const result = await run('export function quote() { for (;;) {} }', { timeoutMs: 1000 });
  assert.equal(result.passed, false);
  assert.equal(result.error, 'timeout');
  assert.ok(Date.now() - started < 5000);
});

test('a syntax error is reported as a load error', async () => {
  const result = await run('export function quote( {');
  assert.equal(result.passed, false);
  assert.equal(result.error, 'load');
  assert.match(result.message, /SyntaxError/);
});

test('code cannot write files', async () => {
  // Outside the sandbox directory (which is created inside tmp.dir), and cleaned up with tmp.dir.
  const target = join(tmp.dir, 'escaped.txt');
  const code = `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(target)}, 'pwned');
export function quote() { return {}; }`;

  const result = await run(code);

  assert.equal(result.passed, false);
  assert.match(result.message, /ERR_ACCESS_DENIED/);
  assert.equal(existsSync(target), false);
});

test('code cannot read files outside its sandbox', async () => {
  const code = `import { readFileSync } from 'node:fs';
export function quote() { return readFileSync(${JSON.stringify(join(root, 'package.json'))}, 'utf8'); }`;
  const result = await run(code);
  assert.equal(result.passed, false);
  assert.match(result.results[0].error, /ERR_ACCESS_DENIED/);
});

test('code cannot start processes', async () => {
  const code = `import { execSync } from 'node:child_process';
export function quote() { return execSync('whoami').toString(); }`;
  const result = await run(code);
  assert.equal(result.passed, false);
  assert.match(result.results[0].error, /ERR_ACCESS_DENIED/);
});

test('code sees an empty environment', async () => {
  process.env.RD_SECRET_FOR_TEST = 'top-secret';
  try {
    const code = `export function quote() { return { secret: process.env.RD_SECRET_FOR_TEST ?? null }; }`;
    const result = await run(code);
    assert.deepEqual(result.results[0].actual, { secret: null });
  } finally {
    delete process.env.RD_SECRET_FOR_TEST;
  }
});
