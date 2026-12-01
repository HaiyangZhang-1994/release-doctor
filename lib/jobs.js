/**
 * In-memory background jobs with an event log, so the dashboard can replay and follow progress
 * over server-sent events. A job can pause for a human decision (waitFor / decide). A restart
 * loses jobs, never releases (those are on disk).
 */
export function createJobs() {
  const jobs = new Map();
  let seq = 0;
  let latestId = null;

  function start(meta, work) {
    const id = `j${++seq}`;
    const listeners = new Set();
    const job = { id, ...meta, status: 'running', stage: null, waiting: null, events: [], result: null, listeners };
    // A listener is an observer (an SSE client): if it fails it is dropped, and the job goes on.
    const emit = (event) => {
      job.events.push(event);
      for (const listener of listeners) {
        try {
          listener(event);
        } catch {
          listeners.delete(listener);
        }
      }
    };
    const stage = (name) => {
      job.stage = name;
      emit({ type: 'stage', stage: name });
    };
    const waitFor = (name) =>
      new Promise((resolve) => {
        job.waiting = name;
        job.resolveDecision = (value) => {
          job.waiting = null;
          job.resolveDecision = null;
          resolve(value);
        };
        emit({ type: 'waiting', for: name });
      });
    job.done = (async () => {
      try {
        job.result = await work(emit, { stage, waitFor });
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

  /** Hand a human decision to a job waiting for it. Returns false if it is not waiting for that. */
  function decide(id, name, value) {
    const job = jobs.get(id);
    if (!job || job.waiting !== name) return false;
    job.resolveDecision(value);
    return true;
  }

  function subscribe(id, listener) {
    const job = jobs.get(id);
    job.listeners.add(listener);
    return () => job.listeners.delete(listener);
  }

  const get = (id) => jobs.get(id);
  const latest = () => (latestId ? jobs.get(latestId) : null);
  const running = () => [...jobs.values()].some((job) => job.status === 'running');

  return { start, get, latest, running, subscribe, decide };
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
    kind: job.kind ?? null,
    releaseId: job.releaseId,
    report: job.report ?? null,
    status: job.status,
    stage: job.stage,
    waiting: job.waiting,
    approvedRelease: job.approvedRelease ?? null,
    caseDecision: job.caseDecision ?? null,
    result: publicResult(job.result),
  };
}
