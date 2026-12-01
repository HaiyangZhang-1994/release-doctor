// Drives the whole flow through the HTTP API and fails loudly if any step goes wrong:
// v1 → v2 → tests fail → rollback → AI repair → approve → tests pass.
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

/** Follow the repair's server-sent events until it is done, printing progress. */
async function followRepair(id) {
  const res = await fetch(`${base}/api/repairs/${id}/events`);
  const decoder = new TextDecoder();
  let buffer = '';
  let printedDiagnosis = false;
  for await (const chunk of res.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let index;
    while ((index = buffer.indexOf('\n\n')) >= 0) {
      const event = JSON.parse(buffer.slice(0, index).replace(/^data: /, ''));
      buffer = buffer.slice(index + 2);
      if (event.type === 'diagnosis') {
        if (!printedDiagnosis) process.stdout.write('  diagnosis: ');
        printedDiagnosis = true;
        process.stdout.write(event.text.replace(/\n/g, '\n  '));
      } else if (event.type === 'status') {
        console.log(`\n  … ${event.message}`);
      } else if (event.type === 'attempt') {
        console.log(`  attempt ${event.attempt}: ${event.outcome}`);
      } else if (event.type === 'done') {
        return event;
      }
    }
  }
  throw new Error('event stream ended before the repair was done');
}

const state = await call('GET', '/api/state');
if (state.releases.length > 0) {
  throw new Error('the service already has releases; reset it first (docker compose down -v)');
}
console.log(`Release Doctor at ${base} (LLM: ${state.llmMode})`);

step('Create and deploy v1');
await call('POST', '/api/releases', { version: 'v1' });
await call('POST', '/api/releases/r1/deploy');
expect((await call('POST', '/api/tests')).passed, 'v1 passes all scenarios');

step('Create and deploy v2 (new coupon, two regressions)');
await call('POST', '/api/releases', { version: 'v2' });
await call('POST', '/api/releases/r2/deploy');
const failed = await call('POST', '/api/tests');
expect(!failed.passed, `v2 fails ${failed.failed}/${failed.total} scenarios`);

step('A customer gets a wrong WELCOME5 quote; save it as a test case');
const cart = { items: [{ sku: 'TEE', priceCents: 2500, qty: 2 }], coupon: 'WELCOME5' };
const wrong = await call('POST', '/shop/quote', cart);
expect(wrong.shipping === 0, 'v2 gives free shipping on a 45.00 order');
await call('POST', '/api/scenarios', {
  name: 'WELCOME5 below the threshold after discount pays shipping',
  ...cart,
  expect: { subtotal: 5000, discount: 500, shipping: 599, total: 5099 },
});
const withSaved = await call('POST', '/api/tests');
expect(
  withSaved.total === failed.total + 1 && withSaved.failed === failed.failed + 1,
  `the saved case runs too: ${withSaved.failed}/${withSaved.total} fail`,
);

step('Roll back (deterministic, no LLM)');
const rollback = await call('POST', '/api/rollback', { from: 'r2', reason: 'tests failed' });
expect(rollback.pointer.current === 'r1', 'r1 is live again');

step('Repair with AI in the sandbox');
const { id } = await call('POST', '/api/repairs');
const done = await followRepair(id);
expect(done.status === 'ready', `a verified fix is ready after ${done.result.attempts} attempt(s)`);
console.log(`\n  diff:\n${done.result.diff.replace(/^/gm, '    ')}`);

step('Approve and deploy');
const approved = await call('POST', `/api/repairs/${id}/approve`);
expect(approved.pointer.current === approved.release.id, `${approved.release.id} is live`);
const retest = await call('POST', '/api/tests');
expect(retest.passed, `${retest.releaseId} passes ${retest.total}/${retest.total} scenarios`);

console.log('\nDone. Open the dashboard to see the audit log.');
