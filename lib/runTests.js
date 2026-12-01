import { spawn } from 'node:child_process';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RELEASE_FILE, sha256 } from './releases.js';

const childScript = fileURLToPath(new URL('./sandbox/child.js', import.meta.url));
const MAX_OUTPUT = 1024 * 1024;

/**
 * Runs the scenarios against `fileContent` in a separate Node process:
 *  - Node's permission model: it may read only its own temp directory; no writes, no child
 *    processes, no worker threads, no native addons
 *  - an empty environment (no API keys), a 64 MB heap and a wall-clock time limit
 *  - the temp directory is deleted afterwards
 *
 * The cases come from `cases`, or from `scenariosFile` when no cases are given.
 *
 * Returns { passed, total, failed, results, hash, durationMs } and, when the run itself failed,
 * error ('timeout' | 'load' | 'crash') with a message.
 */
export async function runTests({ fileContent, cases, scenariosFile, timeoutMs = 5000, tmpRoot = tmpdir() }) {
  const hash = sha256(fileContent);
  const scenarios = cases ? { cases } : JSON.parse(await readFile(scenariosFile, 'utf8'));
  const dir = await mkdtemp(join(tmpRoot, 'sandbox-'));
  const started = Date.now();
  try {
    await writeFile(join(dir, RELEASE_FILE), fileContent);
    await writeFile(join(dir, 'cases.json'), JSON.stringify(scenarios.cases));
    await writeFile(join(dir, 'package.json'), '{ "type": "module" }');
    await copyFile(childScript, join(dir, 'child.js'));

    const run = await spawnLimited(dir, timeoutMs);
    const base = { hash, total: scenarios.cases.length, durationMs: Date.now() - started };
    if (run.timedOut) {
      return { ...base, passed: false, failed: base.total, results: [], error: 'timeout', message: `killed after ${timeoutMs} ms` };
    }
    let output;
    try {
      output = JSON.parse(run.stdout);
    } catch {
      const message = `exit code ${run.code}: ${run.stderr.slice(-2000) || 'no output'}`;
      return { ...base, passed: false, failed: base.total, results: [], error: 'crash', message };
    }
    if (output.loadError) {
      return { ...base, passed: false, failed: base.total, results: [], error: 'load', message: output.loadError };
    }
    const failed = output.results.filter((r) => !r.pass).length;
    return { ...base, passed: failed === 0, failed, results: output.results };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function spawnLimited(dir, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      ['--permission', `--allow-fs-read=${dir}`, '--max-old-space-size=64', join(dir, 'child.js')],
      { cwd: dir, env: {}, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    );
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const cap = (text, chunk) => (text.length < MAX_OUTPUT ? text + chunk : text);
    child.stdout.on('data', (chunk) => (stdout = cap(stdout, chunk)));
    child.stderr.on('data', (chunk) => (stderr = cap(stderr, chunk)));
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
  });
}
