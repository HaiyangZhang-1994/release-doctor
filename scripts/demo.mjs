// Drives the whole flow through the HTTP API and fails loudly if any step goes wrong:
// v1 → v2 → a customer reports a wrong quote → the AI diagnoses and proposes the answer →
// roll back (no LLM) → accept → repair verified in the sandbox → approve → the AI reviews the
// reported case → add it → tests pass → v2 again: the saved case catches the regression.
// Usage: node scripts/demo.mjs [base URL]   (default http://127.0.0.1:8787)
// It expects a fresh data volume (`docker compose down -v` resets it).

const base = process.argv[2] ?? process.env.BASE_URL ?? 'http://127.0.0.1:8787';

async function call(method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status}: ${data.error}`);
  return data;
}

function step(text) {
  console.log(`\n▶ ${text}`);
}

function expect(condition, message) {
  if (!condition) throw new Error(`demo failed: ${message}`);
  console.log(`  ✓ ${message}`);
}

const seen = new Map(); // incident id → events already printed
const received = new Map(); // incident id → every event so far

/**
 * Follow an incident's server-sent events, printing what is new, until stop(event) is true.
 * Returns that event.
 */
async function follow(id, stop) {
  const controller = new AbortController();
  const res = await fetch(`${base}/api/incidents/${id}/events`, { signal: controller.signal });
  const decoder = new TextDecoder();
  let buffer = '';
  let index = 0;
  let inDiagnosis = false;
  try {
    for await (const chunk of res.body) {
      buffer += decoder.decode(chunk, { stream: true });
      let end;
      while ((end = buffer.indexOf('\n\n')) >= 0) {
        const event = JSON.parse(buffer.slice(0, end).replace(/^data: /, ''));
        buffer = buffer.slice(end + 2);
        if (index++ >= (seen.get(id) ?? 0)) {
          seen.set(id, index);
          received.set(id, [...(received.get(id) ?? []), event]);
          if (event.type === 'diagnosis') {
            if (!inDiagnosis) process.stdout.write('  AI diagnosis: ');
            inDiagnosis = true;
            process.stdout.write(event.text.replace(/\n/g, '\n  '));
          } else {
            if (inDiagnosis) process.stdout.write('\n');
            inDiagnosis = false;
            if (event.type === 'status') console.log(`  … ${event.message}`);
            if (event.type === 'expectation') console.log(`  AI's answer: ${JSON.stringify(event.expect ?? event.expectError)}\n    ${event.reasoning}`);
            if (event.type === 'attempt') console.log(`  attempt ${event.attempt}: ${event.outcome}`);
            if (event.type === 'review') console.log(`  AI review: ${event.recommendation} — ${event.reason}`);
          }
        }
        if (stop(event)) return event;
      }
    }
  } finally {
    controller.abort();
  }
  throw new Error('event stream ended early');
}

const state = await call('GET', '/api/state');
if (state.releases.length > 0) {
  throw new Error('the service already has releases; reset it first (docker compose down -v)');
}
if (state.llmMode !== 'replay') {
  // The checks below expect the recorded answers; a live model may word or decide things differently.
  throw new Error(`the demo needs the replay LLM, but the service runs ${state.llmMode}; start it with LLM_MODE=replay`);
}
console.log(`Release Doctor at ${base} (LLM: ${state.llmMode})`);

step('Create and deploy v1');
await call('POST', '/api/releases', { version: 'v1' });
await call('POST', '/api/releases/r1/deploy');
const v1Run = await call('POST', '/api/tests');
expect(v1Run.passed && v1Run.incidentId === null, `v1 passes all ${v1Run.total} cases; no incident`);

step('Deploy v2 (a new WELCOME5 coupon)');
await call('POST', '/api/releases', { version: 'v2' });
await call('POST', '/api/releases/r2/deploy');
const cart = { items: [{ sku: 'TEE', priceCents: 2500, qty: 2 }], coupon: 'WELCOME5' };
const wrong = await call('POST', '/shop/quote', cart);
expect(wrong.shipping === 0, 'a customer gets free shipping on a 45.00 order');

step('The customer reports the quote: the AI steps in');
const { id } = await call('POST', '/api/incidents', cart);
await follow(id, (e) => e.type === 'waiting');
expect((await call('GET', `/api/incidents/${id}`)).waiting === 'accept', 'diagnosed; the AI waits for a human');
const proposed = received.get(id).find((e) => e.type === 'expectation');
expect(proposed?.expect?.shipping === 599, 'the AI says shipping should be 5.99');

step('Roll back right away (deterministic, no LLM)');
const rollback = await call('POST', '/api/rollback', { from: 'r2', reason: 'customer report' });
expect(rollback.pointer.current === 'r1', 'r1 is live again while the incident goes on');

step('Accept the diagnosis and the answer: repair, verified in the sandbox');
await call('POST', `/api/incidents/${id}/accept`, { expect: proposed.expect });
const done = await follow(id, (e) => e.type === 'done');
expect(done.status === 'ready', `a verified fix is ready after ${done.result.attempts} attempt(s)`);
expect(
  done.result.verification.total === v1Run.total + 1 && done.result.verification.failed === 0,
  `it passes all ${done.result.verification.total} cases, the reported one included`,
);
console.log(`\n  diff:\n${done.result.diff.replace(/^/gm, '    ')}`);

step('Approve and deploy');
const approved = await call('POST', `/api/incidents/${id}/approve`);
expect(approved.pointer.current === approved.release.id, `${approved.release.id} is live`);

step("Decide on the AI's review of the reported case");
expect(done.result.review.recommendation === 'add', `recommended by ${done.result.review.by === 'model' ? 'the AI' : 'the checks'}: add it`);
const decision = await call('POST', `/api/incidents/${id}/case`, {
  add: true,
  name: 'WELCOME5 order below the threshold after discount pays shipping',
});
expect(decision.added, `added to the test set as "${decision.scenario}"`);
const retest = await call('POST', '/api/tests');
expect(retest.passed, `${retest.releaseId} passes ${retest.total}/${retest.total} cases`);

step('Regression check: v2 goes live again by mistake');
await call('POST', '/api/releases/r2/deploy');
const again = await call('POST', '/api/tests');
const caught = again.results.find((r) => r.name === decision.scenario);
expect(!again.passed && caught && !caught.pass, 'the saved case catches the regression');
expect(again.incidentId !== null, `and the AI steps in again (${again.incidentId})`);
await follow(again.incidentId, (e) => e.type === 'waiting');
await call('POST', `/api/incidents/${again.incidentId}/dismiss`);
console.log('  … dismissed: the known fix goes back instead');
await call('POST', `/api/releases/${approved.release.id}/deploy`);
expect((await call('POST', '/api/tests')).passed, `${approved.release.id} is live again and passes`);

console.log('\nDone. Open the dashboard to see the incident and the audit log.');
