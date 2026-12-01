import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { scopeCheck } from '../lib/scopeCheck.js';

const v1 = await readFile(new URL('../versions/v1/pricing.js', import.meta.url), 'utf8');
const v2 = await readFile(new URL('../versions/v2/pricing.js', import.meta.url), 'utf8');

test('accepts the shipped versions', () => {
  assert.deepEqual(scopeCheck(v1), { ok: true, violations: [] });
  assert.deepEqual(scopeCheck(v2), { ok: true, violations: [] });
});

const malicious = {
  'static import': "import fs from 'node:fs';\nexport function quote() {}",
  'dynamic import': "export async function quote() { await import('node:net'); }",
  require: "export function quote() { return require('fs'); }",
  process: 'export function quote() { return process.env; }',
  globalThis: 'export function quote() { return globalThis.fetch; }',
  fetch: "export function quote() { fetch('http://evil.example'); }",
  eval: "export function quote() { return eval('1'); }",
  'Function constructor': "export function quote() { return Function('return this')(); }",
  'constructor chain': "export function quote() { return [].constructor.constructor('return process')(); }",
  timers: 'export function quote() { setTimeout(() => {}, 1e9); }',
  'Reflect with a built name':
    "const F = Reflect.get(() => 0, 'con' + 'structor');\nexport function quote() { return F('return 1')(); }",
  Proxy: 'export function quote() { return new Proxy({}, {}); }',
};

for (const [name, code] of Object.entries(malicious)) {
  test(`rejects ${name}`, () => {
    const result = scopeCheck(code);
    assert.equal(result.ok, false);
    assert.ok(result.violations.length > 0);
  });
}

test('rejects a file without the quote export', () => {
  const result = scopeCheck('export function price() { return 1; }');
  assert.equal(result.ok, false);
  assert.match(result.violations.join(), /quote/);
});

test('rejects an oversized file', () => {
  const big = `export function quote() {}\n// ${'x'.repeat(30_000)}`;
  assert.equal(scopeCheck(big).ok, false);
});

test('rejects non-string input', () => {
  assert.equal(scopeCheck(undefined).ok, false);
});
