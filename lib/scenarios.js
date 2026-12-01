import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cartProblem } from './cart.js';
import { createMutex } from './mutex.js';
import { StoreError } from './releases.js';

const EXPECT_KEYS = ['subtotal', 'discount', 'shipping', 'total'];
const MAX_SAVED = 200;

const bad = (message) => new StoreError('BAD_REQUEST', message);

/**
 * Turns a user's input into a test case in the runner's format, or throws BAD_REQUEST.
 * The expected result always comes from the human: a case records what the shop *should* answer.
 */
export function parseScenario(input) {
  const { name, items, coupon, expect, expectError } = input ?? {};
  const trimmed = typeof name === 'string' ? name.trim() : '';
  if (trimmed.length === 0 || trimmed.length > 120) throw bad('name must be 1 to 120 characters');
  const problem = cartProblem({ items, coupon });
  if (problem) throw bad(problem);
  if ((expect === undefined) === (expectError === undefined)) {
    throw bad('give either expect (the correct quote) or expectError, not both');
  }
  const scenario = { name: trimmed, call: 'quote', args: coupon ? [items, coupon] : [items] };
  if (expectError !== undefined) {
    if (typeof expectError !== 'string' || !/^[A-Z][A-Za-z]{0,40}Error$/.test(expectError)) {
      throw bad('expectError must be an error name such as RangeError');
    }
    scenario.expectError = expectError;
  } else {
    const keys = expect && typeof expect === 'object' && !Array.isArray(expect) ? Object.keys(expect) : [];
    const exact = keys.length === EXPECT_KEYS.length && EXPECT_KEYS.every((k) => keys.includes(k));
    if (!exact || !EXPECT_KEYS.every((k) => Number.isInteger(expect[k]) && expect[k] >= 0)) {
      throw bad(`expect must have exactly ${EXPECT_KEYS.join(', ')} as non-negative integer cents`);
    }
    scenario.expect = Object.fromEntries(EXPECT_KEYS.map((k) => [k, expect[k]]));
  }
  return scenario;
}

/**
 * The test cases: the built-in ones shipped in the repository, plus cases saved at runtime in
 * `<dir>/scenarios.json`. Saving only appends: no case can be changed or deleted, so a failing
 * case can never be edited away. The file is replaced atomically, and every save is audited.
 */
export function createScenarioStore({ builtinFile, dir, record, now = () => new Date() }) {
  const savedFile = join(dir, 'scenarios.json');
  const withLock = createMutex();

  async function builtin() {
    const { description, cases } = JSON.parse(await readFile(builtinFile, 'utf8'));
    return { description, cases: cases.map((c) => ({ ...c, source: 'built-in' })) };
  }

  async function saved() {
    try {
      return JSON.parse(await readFile(savedFile, 'utf8')).cases;
    } catch (err) {
      if (err.code === 'ENOENT') return [];
      throw err;
    }
  }

  async function all() {
    const { description, cases } = await builtin();
    return { description, cases: [...cases, ...(await saved())] };
  }

  function add(input) {
    return withLock(async () => {
      const scenario = parseScenario(input);
      const existing = await saved();
      const names = [...(await builtin()).cases, ...existing].map((c) => c.name);
      if (names.includes(scenario.name)) {
        throw new StoreError('CONFLICT', `a test case named "${scenario.name}" already exists`);
      }
      if (existing.length >= MAX_SAVED) throw bad(`at most ${MAX_SAVED} saved test cases`);
      const entry = { ...scenario, source: 'saved', savedAt: now().toISOString() };
      await mkdir(dir, { recursive: true });
      const tmp = `${savedFile}.tmp-${randomUUID()}`;
      await writeFile(tmp, `${JSON.stringify({ cases: [...existing, entry] }, null, 2)}\n`);
      await rename(tmp, savedFile);
      await record('add-scenario', { scenario: entry.name });
      return entry;
    });
  }

  return { all, add };
}
