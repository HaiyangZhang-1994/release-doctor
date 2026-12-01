import { scopeCheck } from './scopeCheck.js';
import { formatDiff, lineDiff } from './diff.js';

/** The failing cases of a test run, in the shape the model sees. */
export function summarizeFailures(testResult) {
  if (testResult.error) {
    return [{ name: `run ${testResult.error}`, error: testResult.message }];
  }
  return testResult.results
    .filter((r) => !r.pass)
    .map(({ name, expected, actual, error }) => ({ name, expected, actual, error }));
}

/**
 * Diagnose → propose → scope check → verify, retrying with feedback up to maxAttempts.
 * Pure orchestration: the LLM, the sandbox and the event sink are passed in.
 *
 *  - llm.diagnose({ source, failures, onText }) → diagnosis text (streamed through onText)
 *  - llm.propose({ source, failures, diagnosis, attempt, previous }) → { explanation, fileContent }
 *  - verify(fileContent) → the result of running the scenarios in the sandbox
 *  - emit(event) receives progress events for the dashboard
 *
 * Returns { status: 'ready', fileContent, hash, ... } or { status: 'failed', reason }.
 */
export async function runRepair({
  source,
  testResult,
  llm,
  verify,
  emit,
  check = scopeCheck,
  maxAttempts = 3,
  diagnosis: given,
}) {
  const failures = summarizeFailures(testResult);
  let diagnosis = given;
  if (diagnosis === undefined) {
    emit({ type: 'status', message: `Asking the model to diagnose ${failures.length} failing scenario(s)` });
    diagnosis = await llm.diagnose({
      source,
      failures,
      onText: (text) => emit({ type: 'diagnosis', text }),
    });
  }

  const previous = [];
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    emit({ type: 'status', message: `Attempt ${attempt}/${maxAttempts}: asking for a patch` });

    let patch;
    try {
      patch = await llm.propose({ source, failures, diagnosis, attempt, previous });
    } catch (err) {
      emit({ type: 'attempt', attempt, outcome: 'invalid', message: err.message });
      previous.push({ invalidOutput: err.message });
      continue;
    }

    const scope = check(patch.fileContent);
    if (!scope.ok) {
      emit({ type: 'attempt', attempt, outcome: 'rejected', explanation: patch.explanation, violations: scope.violations });
      previous.push({ fileContent: patch.fileContent, violations: scope.violations });
      continue;
    }

    emit({ type: 'status', message: `Attempt ${attempt}: verifying the patch in the sandbox` });
    const result = await verify(patch.fileContent);
    const remaining = summarizeFailures(result);
    emit({
      type: 'attempt',
      attempt,
      outcome: result.passed ? 'passed' : 'failed',
      explanation: patch.explanation,
      passedCount: result.total - result.failed,
      total: result.total,
      failures: remaining,
    });

    if (result.passed) {
      return {
        status: 'ready',
        attempts: attempt,
        diagnosis,
        explanation: patch.explanation,
        fileContent: patch.fileContent,
        hash: result.hash,
        verification: { total: result.total, failed: result.failed, results: result.results },
        diff: formatDiff(lineDiff(source, patch.fileContent)),
      };
    }
    previous.push({ fileContent: patch.fileContent, failures: remaining });
  }

  return { status: 'failed', diagnosis, reason: `no patch passed the tests in ${maxAttempts} attempts` };
}
