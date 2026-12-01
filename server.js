import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createApp } from './lib/app.js';
import { createLiveLlm, createReplayLlm } from './lib/llm.js';
import { createReleaseStore } from './lib/releases.js';
import { runTests } from './lib/runTests.js';
import { createScenarioStore } from './lib/scenarios.js';

const root = fileURLToPath(new URL('.', import.meta.url));
const port = Number(process.env.PORT ?? 8787);
const host = process.env.HOST ?? '127.0.0.1';
const dataDir = process.env.DATA_DIR ?? `${root}data`;
const scenariosFile = `${root}scenarios/pricing.json`;

// live when an API key is present, unless LLM_MODE=replay; replay needs no key.
// Empty strings (as Docker Compose passes unset variables) count as unset.
const apiKey = process.env.ANTHROPIC_API_KEY || undefined;
const llmMode = process.env.LLM_MODE || (apiKey ? 'live' : 'replay');
if (!['live', 'replay'].includes(llmMode)) {
  console.error(`LLM_MODE must be live or replay, not ${llmMode}`);
  process.exit(1);
}
if (llmMode === 'live' && !apiKey) {
  console.error('LLM_MODE=live needs ANTHROPIC_API_KEY');
  process.exit(1);
}
const { description: spec } = JSON.parse(readFileSync(scenariosFile, 'utf8'));
const llm =
  llmMode === 'live'
    ? createLiveLlm({ apiKey, model: process.env.LLM_MODEL, spec })
    : createReplayLlm({ fixturesDir: `${root}fixtures/llm` });

const store = createReleaseStore({ dir: dataDir });
const scenarios = createScenarioStore({ builtinFile: scenariosFile, dir: dataDir, record: store.note });
// Every run, including a repair's verification, uses the built-in and the saved cases, plus the
// reported case of the incident being repaired.
const testRelease = async (fileContent, extra = []) =>
  runTests({ fileContent, cases: [...(await scenarios.all()).cases, ...extra] });
const app = createApp({ store, scenarios, versionsDir: `${root}versions`, testRelease, llm });

app.listen(port, host, () => {
  console.log(`Release Doctor on http://${host}:${port} (data: ${dataDir}, LLM: ${llmMode})`);
});
