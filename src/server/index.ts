import http from 'node:http';
import { createApp } from './app.js';
import { assertSafeBindConfig } from './middleware/security.js';
import { createBlueprintStore } from './store/blueprintStore.js';
import { loadDotEnv } from './store/envLoader.js';

loadDotEnv();

const PORT = Number.parseInt(process.env.PORT ?? '4321', 10);
const HOST = process.env.HOST ?? '127.0.0.1';
const BASE_URL = process.env.PUBLIC_BASE_URL ?? `http://${HOST}:${PORT}`;

async function main(): Promise<void> {
  assertSafeBindConfig(HOST, process.env);

  const store = createBlueprintStore(process.env.UNLATCH_DATA_DIR?.trim() || undefined);

  const { app, watchdog, requests, close } = createApp({
    store,
    startWatchdog: false,
    baseUrl: BASE_URL,
    bindHost: HOST,
  });

  const server = http.createServer(app);

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(PORT, HOST, () => {
      server.off('error', reject);
      resolve();
    });
  });

  console.log(`unlatch server listening at http://${HOST}:${PORT}`);
  console.log(
    `Drift Lab:   http://${HOST}:${PORT}/lab/shop  |  http://${HOST}:${PORT}/lab/jobs  |  http://${HOST}:${PORT}/lab/spa  |  http://${HOST}:${PORT}/lab/auth`,
  );
  console.log(`REST API:    http://${HOST}:${PORT}/api/sites`);
  console.log(`MCP HTTP:    http://${HOST}:${PORT}/mcp/<slug>`);

  await watchdog.start();

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\nReceived ${signal}, shutting down gracefully...`);
    server.close();
    void requests.idle().then(() => setTimeout(() => process.exit(1), 5000).unref());
    void close()
      .catch((err) => {
        console.error('Error closing resources:', err);
      })
      .finally(() => {
        server.close(() => {
          process.exit(0);
        });
      });
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('Failed to start unlatch server:', err);
  process.exit(1);
});
