import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, writeFile, appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createMutex } from './mutex.js';

export const RELEASE_FILE = 'pricing.js';

export class StoreError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export const sha256 = (text) => createHash('sha256').update(text).digest('hex');

/**
 * Releases live in `<dir>/releases/<id>/` and are never modified after creation.
 * `<dir>/pointer.json` says which release is live; it is replaced atomically (temp file + rename).
 * Every change is appended to `<dir>/audit.jsonl`.
 */
export function createReleaseStore({ dir, now = () => new Date() }) {
  const releasesDir = join(dir, 'releases');
  const pointerFile = join(dir, 'pointer.json');
  const auditFile = join(dir, 'audit.jsonl');
  const withLock = createMutex();

  async function ensureDirs() {
    await mkdir(releasesDir, { recursive: true });
  }

  async function writeAtomic(file, text) {
    const tmp = `${file}.tmp-${randomUUID()}`;
    await writeFile(tmp, text);
    await rename(tmp, file);
  }

  async function record(action, from, to, extra = {}) {
    const entry = { at: now().toISOString(), action, from, to, ...extra };
    await appendFile(auditFile, `${JSON.stringify(entry)}\n`);
  }

  // Ids come from URLs; only rN may ever become a path.
  const validId = (id) => typeof id === 'string' && /^r\d+$/.test(id);

  async function get(id) {
    if (!validId(id)) return null;
    try {
      return JSON.parse(await readFile(join(releasesDir, id, 'manifest.json'), 'utf8'));
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
  }

  async function list() {
    await ensureDirs();
    const ids = (await readdir(releasesDir)).filter((name) => /^r\d+$/.test(name));
    ids.sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
    return Promise.all(ids.map(get));
  }

  async function pointer() {
    try {
      return JSON.parse(await readFile(pointerFile, 'utf8'));
    } catch (err) {
      if (err.code === 'ENOENT') return { current: null, previous: null };
      throw err;
    }
  }

  async function readSource(id) {
    const manifest = await get(id);
    if (!manifest) throw new StoreError('NOT_FOUND', `release ${id} does not exist`);
    const text = await readFile(join(releasesDir, id, RELEASE_FILE), 'utf8');
    if (sha256(text) !== manifest.hash) {
      throw new StoreError('INTEGRITY', `release ${id} does not match its recorded hash`);
    }
    return text;
  }

  function create({ fileContent, origin }) {
    return withLock(async () => {
      await ensureDirs();
      const existing = await list();
      const id = `r${existing.length + 1}`;
      const manifest = {
        id,
        hash: sha256(fileContent),
        origin,
        createdAt: now().toISOString(),
      };
      // Build the release in a hidden temp directory, then rename it into place in one step.
      const tmp = join(releasesDir, `.tmp-${randomUUID()}`);
      await mkdir(tmp);
      try {
        await writeFile(join(tmp, RELEASE_FILE), fileContent);
        await writeFile(join(tmp, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
        await rename(tmp, join(releasesDir, id));
      } catch (err) {
        await rm(tmp, { recursive: true, force: true });
        throw err;
      }
      await record('create', null, id, { origin });
      return manifest;
    });
  }

  function deploy(id) {
    return withLock(async () => {
      // Hash-checked like every read: a changed file never becomes the live release.
      await readSource(id);
      const current = await pointer();
      if (current.current === id) return { changed: false, pointer: current };
      const next = { current: id, previous: current.current };
      await writeAtomic(pointerFile, JSON.stringify(next));
      await record('deploy', current.current, id);
      return { changed: true, pointer: next };
    });
  }

  /** Switch back to the previous release. A no-op unless `from` is still the live release. */
  function rollback({ from, reason }) {
    return withLock(async () => {
      const current = await pointer();
      if (current.current !== from) return { changed: false, pointer: current };
      if (!current.previous) {
        throw new StoreError('NO_PREVIOUS', `no release to roll back to from ${from}`);
      }
      const next = { current: current.previous, previous: null };
      await writeAtomic(pointerFile, JSON.stringify(next));
      await record('rollback', from, next.current, { reason });
      return { changed: true, pointer: next };
    });
  }

  /** Audit an action that is not a release change (for example a saved test case). */
  function note(action, extra = {}) {
    return withLock(() => record(action, null, null, extra));
  }

  async function audit() {
    try {
      const text = await readFile(auditFile, 'utf8');
      return text
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    } catch (err) {
      if (err.code === 'ENOENT') return [];
      throw err;
    }
  }

  return { create, get, list, readSource, pointer, deploy, rollback, note, audit };
}
