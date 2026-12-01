import express from 'express';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cartProblem, isNonEmptyString } from './cart.js';
import { runIncident } from './incident.js';
import { createJobs, publicJob } from './jobs.js';
import { createMutex } from './mutex.js';
import { RELEASE_FILE, sha256 } from './releases.js';
import { parseScenario } from './scenarios.js';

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

/** A readable default name for a test case made from a cart: "TEE x2 with WELCOME5". */
export function cartLabel({ items, coupon }) {
  const goods = items.map((i) => `${i.sku} x${i.qty}`).join(', ') || 'empty cart';
  return `${goods}${coupon ? ` with ${coupon}` : ''}`;
}

/**
 * Builds the Express app. Every dependency is passed in so tests can use temp dirs and fakes.
 *  - store: the release store (lib/releases.js)
 *  - versionsDir: where the seed versions (v1, v2, ...) live
 *  - testRelease(fileContent, extraCases): runs every test case, plus the extra ones, in the
 *    sandbox (lib/runTests.js)
 *  - llm: live or replay client (lib/llm.js); only incidents use it
 *  - jobs: background incident jobs (lib/jobs.js)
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
  const caseLock = createMutex();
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

  const listCases = async () => (scenarios ? (await scenarios.all()).cases : []);

  /** A verified fix for this live release is waiting for approval: no new incident may hide it. */
  const fixPending = (current) => {
    const latest = jobs.latest();
    return latest?.status === 'ready' && latest.releaseId === current;
  };

  /**
   * Start an incident job. The source is read (hash-checked) before anything else happens. The
   * pointer at that moment is kept: approval ships the fix only while the live release is still
   * the broken one or the one it was rolled back to.
   */
  async function openIncident(incident) {
    const source = await store.readSource(incident.releaseId);
    const { current, previous } = await store.pointer();
    const meta = {
      kind: incident.kind,
      releaseId: incident.releaseId,
      report: incident.report,
      shipsOver: [current, previous].filter(Boolean),
    };
    return jobs.start(meta, (emit, { stage, waitFor }) =>
      runIncident({ incident, source, llm, runCases: testRelease, listCases, emit, stage, waitFor }),
    );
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
        incident: publicJob(jobs.latest()),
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

  // A failed run opens an incident on its own (the AI steps in), unless one is already open or a
  // verified fix for this release is waiting for approval.
  app.post(
    '/api/tests',
    route(async (_req, res) => {
      const { current } = await store.pointer();
      if (!current) throw new HttpError(409, 'no release is deployed');
      const result = await testRelease(await store.readSource(current));
      lastTest = { releaseId: current, at: new Date().toISOString(), ...result, incidentId: null };
      if (!result.passed && llm && !jobs.running() && !fixPending(current)) {
        const job = await openIncident({ kind: 'test', releaseId: current, testResult: lastTest });
        lastTest.incidentId = job.id;
      }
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

  // Report a quote as wrong. The AI steps in: it diagnoses and proposes the correct answer, then
  // waits for a human. Runs in the background; rollback never waits for it.
  app.post(
    '/api/incidents',
    route(async (req, res) => {
      if (!llm) throw new HttpError(503, 'no LLM client is configured');
      const { items, coupon } = parseCart(req.body);
      const { current } = await store.pointer();
      if (!current) throw new HttpError(503, 'no release is deployed');
      if (jobs.running()) throw new HttpError(409, 'another incident is still open');
      if (fixPending(current)) {
        throw new HttpError(409, `a verified fix for ${current} is waiting for approval; approve it first`);
      }
      const mod = await loadRelease(current);
      let actual;
      try {
        actual = mod.quote(items, coupon);
      } catch (err) {
        actual = { error: `${err.name}: ${err.message}` };
      }
      const report = { cart: coupon ? { items, coupon } : { items }, actual };
      const job = await openIncident({ kind: 'report', releaseId: current, report });
      res.status(202).json({ id: job.id });
    }),
  );

  const findJob = (id) => {
    const job = jobs.get(id);
    if (!job) throw new HttpError(404, `incident ${id} does not exist`);
    return job;
  };

  app.get(
    '/api/incidents/:id',
    route(async (req, res) => {
      res.json(publicJob(findJob(req.params.id)));
    }),
  );

  // The human accepts the AI's analysis: repair and verify. For a reported quote the body holds
  // the correct answer as the human confirmed it ({ expect } or { expectError }).
  app.post(
    '/api/incidents/:id/accept',
    route(async (req, res) => {
      const job = findJob(req.params.id);
      if (job.waiting !== 'accept') throw new HttpError(409, `incident ${job.id} is not waiting for acceptance`);
      let candidate = null;
      if (job.kind === 'report') {
        const { expect, expectError } = req.body ?? {};
        candidate = parseScenario({ name: `reported in ${job.id}`, ...job.report.cart, expect, expectError });
      }
      jobs.decide(job.id, 'accept', { candidate });
      res.status(202).json({ id: job.id });
    }),
  );

  app.post(
    '/api/incidents/:id/dismiss',
    route(async (req, res) => {
      const job = findJob(req.params.id);
      if (job.waiting !== 'accept') throw new HttpError(409, `incident ${job.id} is not waiting for acceptance`);
      jobs.decide(job.id, 'accept', { dismiss: true });
      res.status(202).json({ id: job.id });
    }),
  );

  // The human decides on the AI's recommendation: add the reported case to the test set or not.
  // Taken once; both outcomes are audited.
  app.post(
    '/api/incidents/:id/case',
    route((req, res) =>
      caseLock(async () => {
        const job = findJob(req.params.id);
        if (job.caseDecision) {
          res.json(job.caseDecision);
          return;
        }
        const candidate = job.result?.candidate;
        if (!candidate || !['ready', 'approved'].includes(job.status) || !job.result.review) {
          throw new HttpError(409, `incident ${job.id} has no reviewed test case to decide on`);
        }
        const { add, name } = req.body ?? {};
        if (add === true) {
          if (!scenarios) throw new HttpError(503, 'saving test cases is not configured');
          const [items, coupon] = candidate.args;
          const saved = await scenarios.add({
            name: isNonEmptyString(name) ? name : cartLabel({ items, coupon }),
            items,
            coupon,
            expect: candidate.expect,
            expectError: candidate.expectError,
          });
          job.caseDecision = { added: true, scenario: saved.name };
        } else {
          await store.note('skip-scenario', { scenario: candidate.name, incident: job.id });
          job.caseDecision = { added: false };
        }
        res.json(job.caseDecision);
      }),
    ),
  );

  // Server-sent events: replay what happened so far, then follow until the job is done.
  app.get(
    '/api/incidents/:id/events',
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
    '/api/incidents/:id/approve',
    route((req, res) =>
      approveLock(async () => {
        const job = findJob(req.params.id);
        if (job.approvedRelease) {
          res.json({ release: job.approvedRelease, pointer: await store.pointer() });
          return;
        }
        if (job.status !== 'ready') throw new HttpError(409, `incident ${job.id} is ${job.status}`);
        const { fileContent, hash } = job.result;
        if (sha256(fileContent) !== hash) {
          throw new HttpError(409, 'the patch does not match the verified hash; not deploying');
        }
        // The fix was made against job.releaseId. If some other release went live since, shipping
        // it would silently replace that release with a change nobody verified against it.
        const live = (await store.pointer()).current;
        if (!job.shipsOver.includes(live)) {
          throw new HttpError(409, `the live release changed since the incident opened (now ${live}); not deploying`);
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
