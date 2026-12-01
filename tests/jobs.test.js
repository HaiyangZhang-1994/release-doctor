import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createJobs, publicJob } from '../lib/jobs.js';

test('a job can wait for a human decision and receive it', async () => {
  const jobs = createJobs();
  const job = jobs.start({ kind: 'report' }, async (emit, { stage, waitFor }) => {
    stage('awaiting-acceptance');
    const decision = await waitFor('accept');
    return { status: 'ready', decision };
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(job.stage, 'awaiting-acceptance');
  assert.equal(job.waiting, 'accept');
  assert.equal(jobs.running(), true, 'a waiting job still blocks a second incident');
  assert.equal(jobs.decide(job.id, 'approve', {}), false, 'only the awaited decision is accepted');
  assert.equal(jobs.decide(job.id, 'accept', { ok: 1 }), true);
  assert.equal(jobs.decide(job.id, 'accept', { ok: 2 }), false, 'a decision is taken once');

  await job.done;
  assert.deepEqual(job.result.decision, { ok: 1 });
  assert.equal(job.waiting, null);
  assert.equal(jobs.running(), false);
});

test('stages are emitted as events and shown publicly', async () => {
  const jobs = createJobs();
  const job = jobs.start({ kind: 'test', releaseId: 'r2' }, async (emit, { stage }) => {
    stage('diagnosing');
    return { status: 'failed', reason: 'x' };
  });
  await job.done;
  assert.deepEqual(job.events[0], { type: 'stage', stage: 'diagnosing' });
  const shown = publicJob(job);
  assert.equal(shown.kind, 'test');
  assert.equal(shown.stage, 'diagnosing');
  assert.equal(shown.waiting, null);
});

test('a listener that throws neither fails the job nor stops the others', async () => {
  const jobs = createJobs();
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const job = jobs.start({ kind: 'test' }, async (emit) => {
    await gate;
    emit({ type: 'status', message: 'working' });
    return { status: 'ready' };
  });
  const seen = [];
  jobs.subscribe(job.id, () => {
    throw new Error('the client went away');
  });
  jobs.subscribe(job.id, (event) => seen.push(event.type));
  release();
  await job.done;

  assert.equal(job.status, 'ready');
  assert.deepEqual(seen, ['status', 'done']);
});
