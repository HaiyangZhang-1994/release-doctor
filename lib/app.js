import express from 'express';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RELEASE_FILE } from './releases.js';

const publicDir = fileURLToPath(new URL('../public', import.meta.url));

const STATUS_BY_CODE = { NOT_FOUND: 404, NO_PREVIOUS: 409, INTEGRITY: 500, BAD_REQUEST: 400 };

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const isNonEmptyString = (v) => typeof v === 'string' && v.length > 0 && v.length <= 200;

function parseCart(body) {
  const { items, coupon } = body ?? {};
  if (!Array.isArray(items) || items.length > 100) throw new HttpError(400, 'items must be an array');
  for (const item of items) {
    if (
      !item ||
      !isNonEmptyString(item.sku) ||
      !Number.isInteger(item.priceCents) ||
      item.priceCents < 0 ||
      typeof item.qty !== 'number'
    ) {
      throw new HttpError(400, 'each item needs sku, integer priceCents and numeric qty');
    }
  }
  if (coupon !== undefined && coupon !== null && !isNonEmptyString(coupon)) {
    throw new HttpError(400, 'coupon must be a string');
  }
  return { items, coupon: coupon ?? undefined };
}

/**
 * Builds the Express app. Every dependency is passed in so tests can use temp dirs and fakes.
 *  - store: the release store (lib/releases.js)
 *  - versionsDir: where the seed versions (v1, v2, ...) live
 *  - testRelease(fileContent): runs the scenarios in the sandbox (lib/runTests.js)
 */
export function createApp({ store, versionsDir, testRelease }) {
  let lastTest = null;
  const app = express();
  app.use(express.json({ limit: '256kb' }));
  app.use(express.static(publicDir));

  // Released code is loaded from its verified source as a data: URL, cached by hash.
  const modules = new Map();
  async function loadRelease(id) {
    const manifest = await store.get(id);
    if (!modules.has(manifest.hash)) {
      const source = await store.readSource(id);
      const url = `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
      modules.set(manifest.hash, await import(url));
    }
    return modules.get(manifest.hash);
  }

  async function seedVersions() {
    const entries = await readdir(versionsDir, { withFileTypes: true });
    return entries.filter((e) => e.isDirectory()).map((e) => e.name);
  }

  const route = (handler) => async (req, res, next) => {
    try {
      await handler(req, res);
    } catch (err) {
      next(err);
    }
  };

  app.get(
    '/api/state',
    route(async (_req, res) => {
      res.json({
        pointer: await store.pointer(),
        releases: await store.list(),
        versions: await seedVersions(),
        lastTest,
        audit: (await store.audit()).slice(-20),
      });
    }),
  );

  app.post(
    '/api/tests',
    route(async (_req, res) => {
      const { current } = await store.pointer();
      if (!current) throw new HttpError(409, 'no release is deployed');
      const result = await testRelease(await store.readSource(current));
      lastTest = { releaseId: current, at: new Date().toISOString(), ...result };
      res.json(lastTest);
    }),
  );

  app.post(
    '/api/releases',
    route(async (req, res) => {
      const { version } = req.body ?? {};
      if (!(await seedVersions()).includes(version)) {
        throw new HttpError(400, `unknown version: ${version}`);
      }
      const fileContent = await readFile(join(versionsDir, version, RELEASE_FILE), 'utf8');
      res.status(201).json(await store.create({ fileContent, origin: version }));
    }),
  );

  app.post(
    '/api/releases/:id/deploy',
    route(async (req, res) => {
      res.json(await store.deploy(req.params.id));
    }),
  );

  app.post(
    '/api/rollback',
    route(async (req, res) => {
      const { from, reason } = req.body ?? {};
      if (!isNonEmptyString(from)) throw new HttpError(400, 'from is required');
      res.json(await store.rollback({ from, reason: isNonEmptyString(reason) ? reason : 'manual' }));
    }),
  );

  // The business endpoint: what customers hit, served by whichever release is live.
  app.post(
    '/shop/quote',
    route(async (req, res) => {
      const { current } = await store.pointer();
      if (!current) throw new HttpError(503, 'no release is deployed');
      const { items, coupon } = parseCart(req.body);
      const mod = await loadRelease(current);
      try {
        res.json(mod.quote(items, coupon));
      } catch (err) {
        if (err instanceof RangeError) throw new HttpError(400, err.message);
        throw err;
      }
    }),
  );

  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    const status = err.status ?? STATUS_BY_CODE[err.code] ?? 500;
    res.status(status).json({ error: err.message, code: err.code });
  });

  return app;
}
