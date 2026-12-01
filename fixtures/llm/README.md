# Replay fixtures

Recorded model answers used when `LLM_MODE=replay` (the default without an API key), so the demo and
the tests run offline and deterministically.

- `diagnosis.md`: the streamed diagnosis
- `attempt-N/pricing.js` and `attempt-N/explanation.md`: the patch for attempt N

These were written by hand to mirror a realistic run: attempt 1 misses the fractional-quantity case
and fails verification; attempt 2 passes. To replace them with a live recording, run the service with
`ANTHROPIC_API_KEY` set and copy the answers here.
