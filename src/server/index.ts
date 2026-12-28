import http from 'node:http';
import { createApp } from './app.js';

const PORT = Number.parseInt(process.env.PORT ?? '4321', 10);
const HOST = process.env.HOST ?? '127.0.0.1';
const BASE_URL = process.env.PUBLIC_BASE_URL ?? `http://${HOST}:${PORT}`;

async function main(): Promise<void> {
  const { app, watchdog } = createApp({
    startWatchdog: false,
    baseUrl: BASE_URL,
  });

  const server = http.createServer(app);

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(PORT, HOST, () => {
      server.off('error', reject);
      resolve();
    });
  });

  console.log(`web2mcp server listening at http://${HOST}:${PORT}`);
  console.log(`Drift Lab:   http://${HOST}:${PORT}/lab/shop  |  http://${HOST}:${PORT}/lab/jobs`);
  console.log(`REST API:    http://${HOST}:${PORT}/api/sites`);
  console.log(`MCP HTTP:    http://${HOST}:${PORT}/mcp/<slug>`);

  await watchdog.start();

  const shutdown = (signal: string) => {
    console.log(`\nReceived ${signal}, shutting down gracefully...`);
    watchdog.stop();
    server.close(() => {
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 5000).unref();
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('Failed to start web2mcp server:', err);
  process.exit(1);
});
