// Runs inside the sandbox. It may read only its own directory, which holds this file, cases.json and
// the module under test. It prints one JSON object on stdout.
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

const describe = (err) => `${err?.name ?? 'Error'}: ${err?.message ?? String(err)}${err?.code ? ` (${err.code})` : ''}`;

const cases = JSON.parse(readFileSync(new URL('./cases.json', import.meta.url), 'utf8'));

let mod;
try {
  mod = await import('./pricing.js');
} catch (err) {
  process.stdout.write(JSON.stringify({ loadError: describe(err) }));
  process.exit(0);
}

const results = [];
for (const c of cases) {
  const result = { name: c.name, pass: false };
  if (c.expect !== undefined) result.expected = c.expect;
  else result.expected = { error: c.expectError };
  try {
    if (typeof mod[c.call] !== 'function') throw new TypeError(`${c.call} is not exported`);
    const actual = await mod[c.call](...structuredClone(c.args));
    result.actual = actual;
    if (c.expectError) result.error = `expected ${c.expectError}, but it returned a value`;
    else result.pass = isDeepStrictEqual(actual, c.expect);
  } catch (err) {
    if (c.expectError && err?.name === c.expectError) result.pass = true;
    else result.error = describe(err);
  }
  results.push(result);
}

process.stdout.write(JSON.stringify({ results }));
