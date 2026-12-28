#!/usr/bin/env node
import http from 'node:http';
import path from 'node:path';
import { createApp, createDefaultToolExecutor } from '../server/app.js';
import { discoverSite } from '../server/discovery/discoverSite.js';
import { runStdioMcp } from '../server/mcp/stdioRunner.js';
import { assertSafeBindConfig } from '../server/middleware/security.js';
import { createBlueprintStore } from '../server/store/blueprintStore.js';
import { loadDotEnv } from '../server/store/envLoader.js';
import { createWatchdogScheduler } from '../server/watchdog/scheduler.js';

function printUsage(): void {
  console.error(`web2mcp CLI

Usage:
  web2mcp serve [--port 4321] [--host 127.0.0.1] [--data-dir <path>]
  web2mcp discover <url> [--name "Site Name"] [--slug my-site] [--allow-localhost] [--headless] [--data-dir <path>]
  web2mcp serve-mcp <slug> [--data-dir <path>]
  web2mcp check <slug> [--data-dir <path>]
  web2mcp invoke <slug> <tool> [jsonParams] [--no-heal] [--dry-run] [--data-dir <path>]
`);
}

function getFlagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) {
    return args[idx + 1];
  }
  return undefined;
}

function hasFlag(args: string[], flag: string): boolean {
  return args.includes(flag);
}

function resolveDataDir(args: string[]): string | undefined {
  const fromFlag = getFlagValue(args, '--data-dir');
  if (fromFlag) return path.resolve(fromFlag);
  const fromEnv = process.env.WEB2MCP_DATA_DIR;
  if (fromEnv && fromEnv.trim().length > 0) return path.resolve(fromEnv.trim());
  return undefined;
}

async function main(): Promise<void> {
  loadDotEnv();
  const args = process.argv.slice(2);
  const command = args[0];

  if (!command || command === '--help' || command === '-h') {
    printUsage();
    process.exit(command ? 0 : 1);
  }

  const dataDir = resolveDataDir(args);
  const store = createBlueprintStore(dataDir);

  switch (command) {
    case 'serve': {
      const port = Number.parseInt(getFlagValue(args, '--port') ?? process.env.PORT ?? '4321', 10);
      const host = getFlagValue(args, '--host') ?? process.env.HOST ?? '127.0.0.1';
      const baseUrl = process.env.PUBLIC_BASE_URL ?? `http://${host}:${port}`;
      assertSafeBindConfig(host, process.env);
      const { app, watchdog, close } = createApp({ store, baseUrl, bindHost: host, startWatchdog: false });
      const server = http.createServer(app);
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => resolve());
      });
      await watchdog.start();
      console.log(`web2mcp server listening at http://${host}:${port}`);
      let shuttingDown = false;
      const shutdown = () => {
        if (shuttingDown) return;
        shuttingDown = true;
        setTimeout(() => process.exit(1), 5000).unref();
        void close().finally(() => {
          server.close(() => process.exit(0));
        });
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
      return;
    }

    case 'discover': {
      const url = args[1];
      if (!url) {
        console.error('Error: missing <url>');
        printUsage();
        process.exit(1);
      }
      const name = getFlagValue(args, '--name');
      const slug = getFlagValue(args, '--slug');
      const allowLocalhost = hasFlag(args, '--allow-localhost');
      const useHeadless = hasFlag(args, '--headless');
      const settings = await store.getSettings();

      const bp = await discoverSite({
        url,
        name,
        allowLocalhost: allowLocalhost || settings.allowLocalhost,
        useHeadless,
        timeoutMs: settings.defaultTimeoutMs,
        maxRetries: settings.maxRetries,
      });
      if (slug) {
        bp.slug = slug;
      }
      const saved = await store.saveSite(bp, {
        reason: `CLI discovery from ${url}`,
        source: 'discovery',
      });
      console.log(JSON.stringify(saved, null, 2));
      return;
    }

    case 'serve-mcp': {
      const slug = args[1];
      if (!slug) {
        console.error('Error: missing <slug>');
        printUsage();
        process.exit(1);
      }
      await runStdioMcp(slug, store);
      return;
    }

    case 'check': {
      const slug = args[1];
      if (!slug) {
        console.error('Error: missing <slug>');
        printUsage();
        process.exit(1);
      }
      const site = await store.getSite(slug);
      if (!site) {
        console.error(`Error: site "${slug}" not found.`);
        process.exit(1);
      }
      const watchdog = createWatchdogScheduler({
        store,
        executeToolFn: createDefaultToolExecutor(store),
      });
      const result = await watchdog.checkSite(site);
      console.log(JSON.stringify(result, null, 2));
      if (result.status === 'broken') {
        process.exit(2);
      }
      return;
    }

    case 'invoke': {
      const slug = args[1];
      const toolName = args[2];
      if (!slug || !toolName) {
        console.error('Error: missing <slug> or <tool>');
        printUsage();
        process.exit(1);
      }
      const rawParamsArg = args[3] && !args[3].startsWith('--') ? args[3] : undefined;
      let params: Record<string, unknown> = {};
      if (rawParamsArg) {
        try {
          params = JSON.parse(rawParamsArg) as Record<string, unknown>;
        } catch (err) {
          console.error(`Error: invalid JSON params: ${err instanceof Error ? err.message : String(err)}`);
          process.exit(1);
        }
      }
      const site = await store.getSite(slug);
      if (!site) {
        console.error(`Error: site "${slug}" not found.`);
        process.exit(1);
      }
      const autoHeal = !hasFlag(args, '--no-heal');
      const dryRun = hasFlag(args, '--dry-run');
      const executor = createDefaultToolExecutor(store);
      const result = await executor(site, toolName, params, {
        autoHeal,
        dryRun,
        allowLocalhost: site.allowLocalhost,
      });
      console.log(JSON.stringify(result, null, 2));
      if (!result.ok) {
        process.exit(2);
      }
      return;
    }

    default:
      console.error(`Unknown command: "${command}"`);
      printUsage();
      process.exit(1);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
