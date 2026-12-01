import { reviewCandidate } from './caseReview.js';
import { runRepair, summarizeFailures } from './repair.js';

/**
 * One incident, from detection to a reviewed fix. The model advises at every step; every step
 * with consequences waits for a human:
 *
 *  1. diagnosing          the model explains the failure (streamed); for a reported quote it
 *                         also proposes the correct answer, worked out from the specification
 *  2. awaiting-acceptance waits for the human: accept (for a report, with the confirmed answer)
 *                         or dismiss. Nothing runs before this.
 *  3. repairing           patch → scope check → sandbox → retry, against every case plus the
 *                         reported one
 *  4. reviewing           should the reported case join the test set? checks, then the model
 *
 * Approving the fix and adding the case are separate human actions on the finished incident.
 *
 * incident: { kind: 'test', testResult } or { kind: 'report', report: { cart, actual } }
 * runCases(fileContent, extraCases) runs every test case plus the extra ones in the sandbox.
 */
export async function runIncident({ incident, source, llm, runCases, listCases, emit, stage, waitFor, maxAttempts }) {
  const { kind } = incident;

  stage('diagnosing');
  const failures =
    kind === 'report'
      ? [{ name: 'reported quote', args: argsOf(incident.report.cart), actual: incident.report.actual }]
      : summarizeFailures(incident.testResult);
  emit({ type: 'status', message: kind === 'report' ? 'Diagnosing the reported quote' : `Diagnosing ${failures.length} failing case(s)` });
  const diagnosis = await llm.diagnose({
    kind,
    source,
    failures,
    onText: (text) => emit({ type: 'diagnosis', text }),
  });

  if (kind === 'report') {
    emit({ type: 'status', message: 'Working out the correct answer from the specification' });
    try {
      const proposal = await llm.expectation({ source, report: incident.report, diagnosis });
      emit({ type: 'expectation', ...proposal });
    } catch (err) {
      emit({ type: 'expectation', error: err.message });
    }
  }

  stage('awaiting-acceptance');
  const decision = await waitFor('accept');
  if (decision.dismiss) return { status: 'dismissed', diagnosis };

  // For a report, the case with the human-confirmed answer runs alongside every existing case.
  const candidate = decision.candidate ?? null;
  const extra = candidate ? [candidate] : [];

  stage('repairing');
  const brokenRun = await runCases(source, extra);
  if (brokenRun.passed) {
    return {
      status: 'failed',
      diagnosis,
      candidate,
      reason: 'the release already passes every case, including the reported one: check the expected answer',
    };
  }
  const repair = await runRepair({
    source,
    testResult: brokenRun,
    llm,
    verify: (fileContent) => runCases(fileContent, extra),
    emit,
    diagnosis,
    maxAttempts,
  });
  if (repair.status !== 'ready') return { ...repair, candidate };

  stage('reviewing');
  let review;
  if (candidate) {
    emit({ type: 'status', message: 'Reviewing whether the reported case should join the test set' });
    review = await reviewCandidate({
      candidate,
      existing: await listCases(),
      brokenRun,
      fixedRun: repair.verification,
      llm,
    });
  } else {
    review = { applicable: false, reason: 'The failing cases are already in the test set; there is no new case to add.' };
  }
  emit({ type: 'review', ...review });
  return { ...repair, candidate, review };
}

/** The quote() arguments for a cart, as test cases store them. */
export const argsOf = ({ items, coupon }) => (coupon ? [items, coupon] : [items]);
