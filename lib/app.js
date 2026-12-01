import express from 'express';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cartProblem, isNonEmptyString } from './cart.js';
import { createJobs, publicJob } from './jobs.js';
import { createMutex } from './mutex.js';
import { runRepair } from './repair.js';
import { RELEASE_FILE, sha256 } from './releases.js';

const publicDir = fileURLToPath(new URL('../public', import.meta.url));

const STATUS_BY_CODE = {
  NOT_FOUND: 404,
  NO_PREVIOUS: 409,
  CONFLICT: 409,
  INTEGRITY: 500,
  BAD_REQUEST: 400,
};

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function parseCart(body) {
  const { items, coupon } = body ?? {};
  const problem = cartProblem({ items, coupon });
  if (problem) throw new HttpError(400, problem);
  return { items, coupon: coupon ?? undefined };
}

/**
 * Builds the Express app. Every dependency is passed in so tests can use temp dirs and fakes.
 *  - store: the release store (lib/releases.js)
 *  - versionsDir: where the seed versions (v1, v2, ...) live
 *  - testRelease(fileContent): runs the scenarios in the sandbox (lib/runTests.js)
 *  - llm: live or replay client (lib/llm.js); only the repair flow uses it
 *  - jobs: background repair jobs (lib/jobs.js)
 *  - scenarios: the test cases, built-in and saved (lib/scenarios.js); testRelease runs them
 */
export function createApp({
  store,
  versionsDir,
  testRelease,
  llm = null,
  jobs = createJobs(),
  scenarios = null,
}) {
  let lastTest = null;
  const approveLock = createMutex();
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
        repair: publicJob(jobs.latest()),
        llmMode: llm?.mode ?? null,
        scenarios: scenarios
          ? (await scenarios.all()).cases.map(({ name, source }) => ({ name, source }))
          : [],
        audit: (await store.audit()).slice(-20),
      });
    }),
  );

  // Save a test case, typically a cart whose quote was wrong. The human gives the correct
  // answer; saving only appends, so no existing case can be changed to make a release pass.
  app.post(
    '/api/scenarios',
    route(async (req, res) => {
      if (!scenarios) throw new HttpError(503, 'saving test cases is not configured');
      res.status(201).json(await scenarios.add(req.body));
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

  // Start an AI repair of the release that failed the last test run. Runs in the background;
  // rollback never waits for it and never depends on it.
  app.post(
    '/api/repairs',
    route(async (_req, res) => {
      if (!llm) throw new HttpError(503, 'no LLM client is configured');
      if (!lastTest || lastTest.passed) throw new HttpError(409, 'the last test run did not fail');
      if (jobs.running()) throw new HttpError(409, 'a repair is already running');
      const failed = lastTest;
      const source = await store.readSource(failed.releaseId);
      const job = jobs.start({ releaseId: failed.releaseId }, (emit) =>
        runRepair({ source, testResult: failed, llm, verify: testRelease, emit }),
      );
      res.status(202).json({ id: job.id });
    }),
  );

  const findJob = (id) => {
    const job = jobs.get(id);
    if (!job) throw new HttpError(404, `repair ${id} does not exist`);
    return job;
  };

  app.get(
    '/api/repairs/:id',
    route(async (req, res) => {
      res.json(publicJob(findJob(req.params.id)));
    }),
  );

  // Server-sent events: replay what happened so far, then follow until the job is done.
  app.get(
    '/api/repairs/:id/events',
    route(async (req, res) => {
      const job = findJob(req.params.id);
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      const send = (event) => {
        res.write(`data: ${JSON.stringify(event)}\n\n`);
        if (event.type === 'done') res.end();
      };
      const past = [...job.events];
      past.forEach(send);
      if (past.at(-1)?.type === 'done') return;
      const unsubscribe = jobs.subscribe(job.id, send);
      req.on('close', unsubscribe);
    }),
  );

  // Human approval: create a release from the verified file and deploy it. Refuses unless the
  // file's hash is the hash the sandbox verified. Idempotent.
  app.post(
    '/api/repairs/:id/approve',
    route((req, res) =>
      approveLock(async () => {
        const job = findJob(req.params.id);
        if (job.approvedRelease) {
          res.json({ release: job.approvedRelease, pointer: await store.pointer() });
          return;
        }
        if (job.status !== 'ready') throw new HttpError(409, `repair ${job.id} is ${job.status}`);
        const { fileContent, hash } = job.result;
        if (sha256(fileContent) !== hash) {
          throw new HttpError(409, 'the patch does not match the verified hash; not deploying');
        }
        const release = await store.create({ fileContent, origin: `repair of ${job.releaseId}` });
        if (release.hash !== hash) {
          throw new HttpError(409, `release ${release.id} does not match the verified hash; not deploying`);
        }
        const { pointer } = await store.deploy(release.id);
        job.approvedRelease = release;
        job.status = 'approved';
        res.json({ release, pointer });
      }),
    ),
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
