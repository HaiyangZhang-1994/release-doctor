// Runs inside the sandbox. It may read only its own directory, which holds this file, cases.json and
// the module under test. It prints one JSON object on stdout.
//
// The module under test shares this process, so it must not be able to change how results are
// computed or reported. The parent starts this process with frozen intrinsics and no code
// generation from strings; here every tool the harness needs is captured before the module is
// loaded, and the parent judges the results again on its own.
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

const stringify = JSON.stringify;
const parse = JSON.parse;
const clone = structuredClone;
const deepEqual = isDeepStrictEqual;
const out = process.stdout;
const write = out.write.bind(out);

const describe = (err) => `${err?.name ?? 'Error'}: ${err?.message ?? String(err)}${err?.code ? ` (${err.code})` : ''}`;

const cases = parse(readFileSync(new URL('./cases.json', import.meta.url), 'utf8'));

let mod;
try {
  mod = await import('./pricing.js');
} catch (err) {
  write(stringify({ loadError: describe(err) }));
  process.exitCode = 0;
}

if (mod) {
  const results = [];
  for (const c of cases) {
    const result = { name: c.name, pass: false };
    if (c.expect !== undefined) result.expected = c.expect;
    else result.expected = { error: c.expectError };
    try {
      if (typeof mod[c.call] !== 'function') throw new TypeError(`${c.call} is not exported`);
      const value = await mod[c.call](...clone(c.args));
      // Only plain data counts: what is reported must be exactly what was returned.
      const actual = value === undefined ? undefined : parse(stringify(value));
      if (!deepEqual(actual, value)) throw new TypeError('quote must return plain JSON data');
      result.actual = actual;
      if (c.expectError) result.error = `expected ${c.expectError}, but it returned a value`;
      else result.pass = deepEqual(actual, c.expect);
    } catch (err) {
      const name = typeof err?.name === 'string' ? err.name : 'Error';
      result.thrown = name;
      if (c.expectError && name === c.expectError) result.pass = true;
      else result.error = describe(err);
    }
    results.push(result);
  }
  write(stringify({ results }));
}
