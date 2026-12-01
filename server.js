import { fileURLToPath } from 'node:url';
import { createApp } from './lib/app.js';
import { createReleaseStore } from './lib/releases.js';
import { runTests } from './lib/runTests.js';

const root = fileURLToPath(new URL('.', import.meta.url));
const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '127.0.0.1';
const dataDir = process.env.DATA_DIR ?? `${root}data`;

const store = createReleaseStore({ dir: dataDir });
const scenariosFile = `${root}scenarios/pricing.json`;
const testRelease = (fileContent) => runTests({ fileContent, scenariosFile });
const app = createApp({ store, versionsDir: `${root}versions`, testRelease });

app.listen(port, host, () => {
  console.log(`Release Doctor on http://${host}:${port} (data: ${dataDir})`);
});
