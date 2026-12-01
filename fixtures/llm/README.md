# Replay fixtures

Recorded model answers used when `LLM_MODE=replay` (the default without an API key), so the demo and
the tests run offline and deterministically.

- `diagnosis-test.md`: the streamed diagnosis when v2 fails its tests
- `diagnosis-report.md`: the streamed diagnosis when the WELCOME5 cart is reported as wrong
- `expectation.json`: the model's proposed correct answer for that reported cart
- `attempt-N/pricing.js` and `attempt-N/explanation.md`: the patch for attempt N
- `review.json`: the model's recommendation on adding the reported cart as a test case

These were written by hand to mirror a realistic run: attempt 1 misses the fractional-quantity case
and fails verification; attempt 2 passes. They answer the demo's inputs only: reporting another cart
in replay mode still shows the WELCOME5 answer, which the human corrects before it is used. To
replace them with a live recording, run the service with `ANTHROPIC_API_KEY` set and copy the
answers here.
