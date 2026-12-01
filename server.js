import { fileURLToPath } from 'node:url';
import { createApp } from './lib/app.js';
import { createReleaseStore } from './lib/releases.js';

const root = fileURLToPath(new URL('.', import.meta.url));
const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '127.0.0.1';
const dataDir = process.env.DATA_DIR ?? `${root}data`;

const store = createReleaseStore({ dir: dataDir });
const app = createApp({ store, versionsDir: `${root}versions` });

app.listen(port, host, () => {
  console.log(`Release Doctor on http://${host}:${port} (data: ${dataDir})`);
});
