import { spawn } from 'node:child_process';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { RELEASE_FILE, sha256 } from './releases.js';

const childScript = fileURLToPath(new URL('./sandbox/child.js', import.meta.url));
const MAX_OUTPUT = 1024 * 1024;

/**
 * Runs the scenarios against `fileContent` in a separate Node process:
 *  - Node's permission model: it may read only its own temp directory; no writes, no child
 *    processes, no worker threads, no native addons
 *  - frozen intrinsics and no code generation from strings (no eval, no Function constructor),
 *    so the code under test cannot rewrite the harness it shares the process with
 *  - an empty environment (no API keys), a 64 MB heap and a wall-clock time limit
 *  - the temp directory is deleted afterwards
 *
 * The network is not blocked by Node's permission model; see DESIGN.md.
 *
 * The verdict is the parent's: the child's report must name every case in order, and each case is
 * judged again here from its expected value. A run with no cases verifies nothing and fails.
 *
 * The cases come from `cases`, or from `scenariosFile` when no cases are given.
 *
 * Returns { passed, total, failed, results, hash, durationMs } and, when the run itself failed,
 * error ('empty' | 'timeout' | 'load' | 'crash') with a message.
 */
export async function runTests({ fileContent, cases, scenariosFile, timeoutMs = 5000, tmpRoot = tmpdir() }) {
  const hash = sha256(fileContent);
  const scenarios = cases ? { cases } : JSON.parse(await readFile(scenariosFile, 'utf8'));
  const total = scenarios.cases.length;
  if (total === 0) {
    return { hash, total, durationMs: 0, passed: false, failed: 0, results: [], error: 'empty', message: 'there are no cases to run' };
  }
  const dir = await mkdtemp(join(tmpRoot, 'sandbox-'));
  const started = Date.now();
  try {
    await writeFile(join(dir, RELEASE_FILE), fileContent);
    await writeFile(join(dir, 'cases.json'), JSON.stringify(scenarios.cases));
    await writeFile(join(dir, 'package.json'), '{ "type": "module" }');
    await copyFile(childScript, join(dir, 'child.js'));

    const run = await spawnLimited(dir, timeoutMs);
    const base = { hash, total, durationMs: Date.now() - started };
    const broken = (error, message) => ({ ...base, passed: false, failed: total, results: [], error, message });
    if (run.timedOut) return broken('timeout', `killed after ${timeoutMs} ms`);
    if (run.spawnError) return broken('crash', `could not start the sandbox: ${run.spawnError}`);
    let output;
    try {
      output = JSON.parse(run.stdout);
    } catch {
      return broken('crash', `exit code ${run.code}: ${run.stderr.slice(-2000) || 'no output'}`);
    }
    if (typeof output?.loadError === 'string') return broken('load', output.loadError);
    const problem = reportProblem(output, scenarios.cases);
    if (problem) return broken('crash', `the sandbox report cannot be trusted: ${problem}`);
    const results = output.results.map((r, i) => ({ ...r, pass: r.pass === true && judge(scenarios.cases[i], r) }));
    const failed = results.filter((r) => !r.pass).length;
    return { ...base, passed: failed === 0, failed, results };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Why the child's report cannot be used, or null. It needs one result per case, in order. */
export function reportProblem(output, cases) {
  if (!Array.isArray(output?.results)) return 'no results';
  if (output.results.length !== cases.length) return `${output.results.length} results for ${cases.length} cases`;
  const i = output.results.findIndex((r, k) => !r || r.name !== cases[k].name);
  return i === -1 ? null : `result ${i + 1} does not name the case "${cases[i].name}"`;
}

/** The parent's own verdict on one case, from what the child says was returned or thrown. */
export function judge(c, r) {
  if (c.expectError) return r.thrown === c.expectError;
  return r.thrown === undefined && isDeepStrictEqual(r.actual, c.expect);
}

function spawnLimited(dir, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [
        '--permission',
        `--allow-fs-read=${dir}`,
        '--frozen-intrinsics',
        '--disallow-code-generation-from-strings',
        '--no-warnings',
        '--max-old-space-size=64',
        join(dir, 'child.js'),
      ],
      { cwd: dir, env: {}, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    );
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const cap = (text, chunk) => (text.length < MAX_OUTPUT ? text + chunk : text);
    child.stdout.on('data', (chunk) => (stdout = cap(stdout, chunk)));
    child.stderr.on('data', (chunk) => (stderr = cap(stderr, chunk)));
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.on('error', (err) => finish({ code: null, stdout, stderr, timedOut, spawnError: err.message }));
    child.on('close', (code) => finish({ code, stdout, stderr, timedOut }));
  });
}
