/**
 * In-memory background jobs with an event log, so the dashboard can replay and follow progress
 * over server-sent events. A restart loses jobs, never releases (those are on disk).
 */
export function createJobs() {
  const jobs = new Map();
  let seq = 0;
  let latestId = null;

  function start(meta, work) {
    const id = `j${++seq}`;
    const listeners = new Set();
    const job = { id, ...meta, status: 'running', events: [], result: null, listeners };
    const emit = (event) => {
      job.events.push(event);
      for (const listener of listeners) listener(event);
    };
    job.done = (async () => {
      try {
        job.result = await work(emit);
        job.status = job.result.status;
      } catch (err) {
        job.result = { status: 'failed', reason: err.message };
        job.status = 'failed';
      }
      emit({ type: 'done', status: job.status, result: publicResult(job.result) });
    })();
    jobs.set(id, job);
    latestId = id;
    return job;
  }

  function subscribe(id, listener) {
    const job = jobs.get(id);
    job.listeners.add(listener);
    return () => job.listeners.delete(listener);
  }

  const get = (id) => jobs.get(id);
  const latest = () => (latestId ? jobs.get(latestId) : null);
  const running = () => [...jobs.values()].some((job) => job.status === 'running');

  return { start, get, latest, running, subscribe };
}

/** What the dashboard sees: everything except the file itself (it gets the diff). */
export function publicResult(result) {
  if (!result) return null;
  const { fileContent, ...rest } = result;
  return rest;
}

export function publicJob(job) {
  if (!job) return null;
  return {
    id: job.id,
    releaseId: job.releaseId,
    status: job.status,
    approvedRelease: job.approvedRelease ?? null,
    result: publicResult(job.result),
  };
}
