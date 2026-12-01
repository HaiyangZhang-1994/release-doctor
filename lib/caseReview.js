import { isDeepStrictEqual } from 'node:util';

/**
 * Facts about a candidate test case, computed without the model:
 *  - duplicateOf: an existing case with exactly the same input
 *  - failsOnBroken: it fails on the broken release, i.e. it would have caught this bug
 *  - passesOnFix: the verified fix passes it
 *  - alsoFailingOnBroken: existing cases that caught the broken release too
 * brokenRun and fixedRun are test runs that included the candidate.
 */
export function caseChecks({ candidate, existing, brokenRun, fixedRun }) {
  const passed = (run, name) => run.results.find((r) => r.name === name)?.pass === true;
  const duplicate = existing.find((c) => c.call === candidate.call && isDeepStrictEqual(c.args, candidate.args));
  return {
    duplicateOf: duplicate?.name ?? null,
    failsOnBroken: !passed(brokenRun, candidate.name),
    passesOnFix: passed(fixedRun, candidate.name),
    alsoFailingOnBroken: existing.filter((c) => !passed(brokenRun, c.name)).map((c) => c.name),
  };
}

/**
 * Should the candidate join the test set? The checks settle the clear cases; the model judges
 * coverage only when they leave it open. Either way it is a recommendation: a human decides.
 * Returns { recommendation: 'add' | 'skip', reason, by: 'checks' | 'model', checks }.
 */
export async function reviewCandidate({ candidate, existing, brokenRun, fixedRun, llm }) {
  const checks = caseChecks({ candidate, existing, brokenRun, fixedRun });
  const byChecks = (recommendation, reason) => ({ recommendation, reason, by: 'checks', checks });

  if (checks.duplicateOf) {
    return byChecks('skip', `It has the same input as the existing case "${checks.duplicateOf}".`);
  }
  if (!checks.failsOnBroken) {
    return byChecks('skip', 'It passes on the broken release, so it would not have caught this bug.');
  }
  if (!checks.passesOnFix) {
    return byChecks('skip', 'The fix does not pass it; settle the expected answer first.');
  }
  try {
    const summary = existing.map(({ name, args, expect, expectError }) => ({ name, args, expect, expectError }));
    const { recommendation, reason } = await llm.reviewCase({ candidate, existing: summary, checks });
    return { recommendation, reason, by: 'model', checks };
  } catch (err) {
    return byChecks(
      'add',
      `The model review failed (${err.message}). The checks found no duplicate, and the case catches the bug.`,
    );
  }
}
