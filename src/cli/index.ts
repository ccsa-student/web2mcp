#!/usr/bin/env node
import http from 'node:http';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createApp, createDefaultToolExecutor } from '../server/app.js';
import { discoverSite } from '../server/discovery/discoverSite.js';
import { detectHeadlessEnvironment } from '../server/discovery/headlessBrowser.js';
import { writePortableExportToDir } from '../server/export/portableExporter.js';
import { runStdioMcp } from '../server/mcp/stdioRunner.js';
import { assertSafeBindConfig } from '../server/middleware/security.js';
import { createBlueprintStore } from '../server/store/blueprintStore.js';
import { loadDotEnv } from '../server/store/envLoader.js';
import {
  createSessionVault,
  type PlaywrightStorageState,
} from '../server/store/sessionVault.js';
import { createWatchdogScheduler } from '../server/watchdog/scheduler.js';
import {
  installMcpClientConfig,
  type InstallMode,
  type McpClientName,
} from './clientInstaller.js';
import { formatDoctorReport, runDoctorChecks } from './doctor.js';

function printUsage(): void {
  console.error(`web2mcp CLI

Usage:
  web2mcp serve [--port 4321] [--host 127.0.0.1] [--data-dir <path>]
  web2mcp discover <url> [--name "Site Name"] [--slug my-site] [--allow-localhost] [--headless] [--data-dir <path>]
  web2mcp mcp <url> [--slug <slug>] [--name "Site Name"] [--headless] [--allow-localhost] [--refresh] [--print-config] [--code-mode] [--data-dir <path>]
  web2mcp export <slug> [--out <dir>] [--no-docker] [--data-dir <path>]
  web2mcp login <url-or-slug> [--data-dir <path>]
  web2mcp serve-mcp <slug> [--code-mode] [--data-dir <path>]
  web2mcp check <slug> [--data-dir <path>]
  web2mcp invoke <slug> <tool> [jsonParams] [--no-heal] [--dry-run] [--data-dir <path>]
  web2mcp doctor [--data-dir <path>] [--port 4321] [--json]
  web2mcp list [--data-dir <path>] [--json]
  web2mcp status [slug] [--data-dir <path>] [--json]
  web2mcp install <slug> --client claude|cursor|antigravity [--mode stdio|http|instant] [--code-mode] [--dry-run] [--config-path <path>] [--base-url <url>] [--data-dir <path>]
`);
}

function waitForEnter(promptText: string): Promise<void> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stderr,
    });
    rl.question(promptText, () => {
      rl.close();
      resolve();
    });
  });
}

function deriveSlugFromUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const cleaned = parsed.hostname
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '');
    return cleaned || 'site';
  } catch {
    return 'site';
  }
}

function normalizeUrlForLookup(rawUrl: string): string {
  try {
    return new URL(rawUrl).toString();
  } catch {
    return rawUrl.trim();
  }
}

function resolveDistCliPath(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(currentDir, '..', '..', 'dist', 'cli', 'index.js');
}

interface LoginBrowserContext {
  newPage(): Promise<{ goto(url: string, options?: { waitUntil?: string }): Promise<unknown> }>;
  storageState(): Promise<PlaywrightStorageState>;
  close(): Promise<void>;
}

interface LoginBrowser {
  newContext(): Promise<LoginBrowserContext>;
  close(): Promise<void>;
}

interface LoginPlaywrightModule {
  chromium?: {
    launch(options: Record<string, unknown>): Promise<LoginBrowser>;
  };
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

    case 'login': {
      const target = args[1];
      if (!target) {
        console.error('Error: missing <url-or-slug>');
        printUsage();
        process.exit(1);
      }

      let matchedSite = await store.getSite(target);
      let targetUrl: string;
      if (matchedSite) {
        targetUrl = matchedSite.url;
      } else {
        let parsedUrl: URL;
        try {
          parsedUrl = new URL(target);
        } catch {
          console.error(`Error: "${target}" is neither a known site slug nor a valid URL.`);
          process.exit(1);
        }
        targetUrl = parsedUrl.toString();
        const allSites = await store.listSites();
        matchedSite =
          allSites.find((s) => s.url === targetUrl) ??
          allSites.find((s) => s.origin === parsedUrl.origin);
      }

      const siteId = matchedSite ? matchedSite.id : deriveSlugFromUrl(targetUrl);
      const env = detectHeadlessEnvironment();
      if (!env.playwrightAvailable) {
        console.error('Error: playwright-core is not available.');
        process.exit(1);
      }

      const moduleName = 'playwright-core';
      const pw = (await import(moduleName)) as LoginPlaywrightModule;
      if (!pw?.chromium) {
        console.error('Error: playwright-core chromium launcher is unavailable.');
        process.exit(1);
      }

      const launchOptions: Record<string, unknown> = { headless: false };
      if (env.browserPath) {
        launchOptions.executablePath = env.browserPath;
      }

      const browser = await pw.chromium.launch(launchOptions);
      try {
        const context = await browser.newContext();
        const page = await context.newPage();
        await page.goto(targetUrl, { waitUntil: 'domcontentloaded' });
        console.error(`Opened ${targetUrl} in browser. Complete sign-in, then press Enter to save session.`);
        await waitForEnter('');
        const storageState = await context.storageState();
        const vault = createSessionVault(store.dataDir);
        const status = await vault.saveSession(siteId, storageState);
        console.log(
          JSON.stringify(
            {
              siteId,
              ...(matchedSite ? { slug: matchedSite.slug } : {}),
              url: targetUrl,
              ...status,
            },
            null,
            2,
          ),
        );
        await context.close().catch(() => undefined);
      } finally {
        await browser.close().catch(() => undefined);
      }
      return;
    }

    case 'mcp': {
      const rawUrl = args[1];
      if (!rawUrl || rawUrl.startsWith('--')) {
        console.error('Error: missing <url>');
        printUsage();
        process.exit(1);
      }
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(rawUrl);
      } catch {
        console.error(`Error: invalid URL "${rawUrl}".`);
        process.exit(1);
      }
      const normalizedUrl = parsedUrl.toString();
      const slugFlag = getFlagValue(args, '--slug');
      const nameFlag = getFlagValue(args, '--name');
      const useHeadless = hasFlag(args, '--headless');
      const allowLocalhost = hasFlag(args, '--allow-localhost');
      const refresh = hasFlag(args, '--refresh');
      const printConfig = hasFlag(args, '--print-config');
      const codeModeFlag = hasFlag(args, '--code-mode');
      const derivedSlug = deriveSlugFromUrl(normalizedUrl);
      const sessionVault = createSessionVault(store.dataDir);
      const settings = await store.getSettings();

      let blueprint = slugFlag ? await store.getSite(slugFlag) : undefined;
      if (!blueprint) {
        blueprint = await store.getSite(derivedSlug);
      }
      if (!blueprint) {
        const allSites = await store.listSites();
        blueprint = allSites.find((s) => normalizeUrlForLookup(s.url) === normalizedUrl);
      }

      if (!blueprint || refresh) {
        const candidateKeys = Array.from(
          new Set([blueprint?.id, slugFlag, derivedSlug].filter((k): k is string => Boolean(k))),
        );
        let storageState: PlaywrightStorageState | undefined;
        for (const key of candidateKeys) {
          storageState = await sessionVault.loadSession(key);
          if (storageState) {
            console.error(`[web2mcp] loaded saved session for "${key}"`);
            break;
          }
        }
        console.error(`[web2mcp] discovering ${normalizedUrl}...`);
        const discovered = await discoverSite({
          url: normalizedUrl,
          name: nameFlag ?? blueprint?.name,
          allowLocalhost: allowLocalhost || blueprint?.allowLocalhost || settings.allowLocalhost,
          useHeadless: useHeadless || blueprint?.useHeadless,
          headers: blueprint?.headers,
          storageState,
          timeoutMs: settings.defaultTimeoutMs,
          maxRetries: settings.maxRetries,
        });
        if (slugFlag) {
          discovered.slug = slugFlag;
        } else if (blueprint) {
          discovered.id = blueprint.id;
          discovered.slug = blueprint.slug;
        }
        blueprint = await store.saveSite(discovered, {
          reason: `Instant MCP CLI discovery from ${normalizedUrl}`,
          source: 'discovery',
        });
        console.error(`[web2mcp] saved blueprint "${blueprint.slug}" (${blueprint.tools.length} tool(s))`);
      } else {
        console.error(`[web2mcp] using cached blueprint "${blueprint.slug}" (${blueprint.tools.length} tool(s))`);
      }

      if (printConfig) {
        const serverKey = `web2mcp-${blueprint.slug}`;
        const distCliPath = resolveDistCliPath();
        const extraFlags: string[] = [];
        if (slugFlag) extraFlags.push('--slug', slugFlag);
        if (useHeadless) extraFlags.push('--headless');
        if (allowLocalhost) extraFlags.push('--allow-localhost');
        if (codeModeFlag || blueprint.mcpCodeMode) extraFlags.push('--code-mode');
        if (dataDir) extraFlags.push('--data-dir', dataDir);
        const npxArgs = ['web2mcp', 'mcp', normalizedUrl, ...extraFlags];
        const localArgs = [distCliPath, 'mcp', normalizedUrl, ...extraFlags];
        console.log(
          JSON.stringify(
            {
              slug: blueprint.slug,
              url: normalizedUrl,
              npx: {
                mcpServers: {
                  [serverKey]: {
                    command: 'npx',
                    args: npxArgs,
                  },
                },
              },
              local: {
                mcpServers: {
                  [serverKey]: {
                    command: 'node',
                    args: localArgs,
                  },
                },
              },
            },
            null,
            2,
          ),
        );
        return;
      }

      await runStdioMcp(blueprint.slug, store, {
        sessionVault,
        ...(codeModeFlag ? { codeMode: true } : {}),
      });
      return;
    }

    case 'export': {
      const slug = args[1];
      if (!slug || slug.startsWith('--')) {
        console.error('Error: missing <slug>');
        printUsage();
        process.exit(1);
      }
      const site = await store.getSite(slug);
      if (!site) {
        console.error(`Error: site "${slug}" not found.`);
        process.exit(1);
      }
      const outDir = path.resolve(getFlagValue(args, '--out') ?? `./web2mcp-export-${site.slug}`);
      const includeDocker = !hasFlag(args, '--no-docker');
      const bundle = await writePortableExportToDir(site, outDir, { includeDocker });
      console.log(
        JSON.stringify(
          {
            outDir,
            slug: bundle.slug,
            files: bundle.files.map((f) => f.path),
            redactedHeaders: bundle.redactedHeaders,
            envVars: bundle.envVars,
          },
          null,
          2,
        ),
      );
      return;
    }

    case 'serve-mcp': {
      const slug = args[1];
      if (!slug || slug.startsWith('--')) {
        console.error('Error: missing <slug>');
        printUsage();
        process.exit(1);
      }
      const codeModeFlag = hasFlag(args, '--code-mode');
      await runStdioMcp(slug, store, codeModeFlag ? { codeMode: true } : undefined);
      return;
    }

    case 'doctor': {
      const rawPort = getFlagValue(args, '--port') ?? process.env.PORT ?? '4321';
      const port = Number.parseInt(rawPort, 10);
      const asJson = hasFlag(args, '--json');
      const sessionVault = createSessionVault(store.dataDir);
      const report = await runDoctorChecks({
        dataDir: store.dataDir,
        port,
        store,
        sessionVault,
      });
      if (asJson) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(formatDoctorReport(report));
      }
      if (!report.ok) {
        process.exit(1);
      }
      return;
    }

    case 'list': {
      const asJson = hasFlag(args, '--json');
      const sites = await store.listSites();
      const rows = sites.map((site) => ({
        id: site.id,
        slug: site.slug,
        name: site.name,
        url: site.url,
        status: site.status,
        version: site.version,
        toolCount: site.tools.length,
        mcpCodeMode: Boolean(site.mcpCodeMode),
        lastCheckedAt: site.lastCheckedAt,
        lastHealedAt: site.lastHealedAt,
      }));
      if (asJson) {
        console.log(JSON.stringify(rows, null, 2));
        return;
      }
      if (rows.length === 0) {
        console.log('No registered sites.');
        return;
      }
      for (const row of rows) {
        const modeTag = row.mcpCodeMode ? ' [code-mode]' : '';
        console.log(
          `${row.slug}\t${row.status}\tv${row.version}\t${row.toolCount} tool(s)${modeTag}\t${row.url}`,
        );
      }
      return;
    }

    case 'status': {
      const asJson = hasFlag(args, '--json');
      const slug = args[1] && !args[1].startsWith('--') ? args[1] : undefined;
      const sessionVault = createSessionVault(store.dataDir);

      if (slug) {
        const site = await store.getSite(slug);
        if (!site) {
          console.error(`Error: site "${slug}" not found.`);
          process.exit(1);
        }
        const session = await sessionVault.getSessionStatus(site.id);
        const recentHeals = await store.listHealEvents({ siteId: site.id, limit: 5 });
        const payload = {
          id: site.id,
          slug: site.slug,
          name: site.name,
          url: site.url,
          status: site.status,
          version: site.version,
          toolCount: site.tools.length,
          mcpCodeMode: Boolean(site.mcpCodeMode),
          lastCheckedAt: site.lastCheckedAt,
          lastHealedAt: site.lastHealedAt,
          lastError: site.lastError,
          session,
          recentHeals,
        };
        if (asJson) {
          console.log(JSON.stringify(payload, null, 2));
          return;
        }
        console.log(`${site.slug} (${site.name})`);
        console.log(`  Status: ${site.status} (v${site.version}, ${site.tools.length} tool(s))`);
        console.log(`  URL: ${site.url}`);
        console.log(`  Code mode: ${site.mcpCodeMode ? 'enabled' : 'disabled'}`);
        console.log(
          `  Session: ${session.hasSession ? `saved (${session.cookieCount ?? 0} cookies${session.expiresAt ? `, expires ${session.expiresAt}` : ''})` : 'none'}`,
        );
        if (site.lastCheckedAt) console.log(`  Last checked: ${site.lastCheckedAt}`);
        if (site.lastHealedAt) console.log(`  Last healed: ${site.lastHealedAt}`);
        if (site.lastError) console.log(`  Last error: ${site.lastError}`);
        console.log(`  Recent heal events: ${recentHeals.length}`);
        return;
      }

      const sites = await store.listSites();
      const byStatus: Record<string, number> = {
        healthy: 0,
        healed: 0,
        degraded: 0,
        broken: 0,
        discovering: 0,
      };
      let totalTools = 0;
      let sessionCount = 0;
      let expiredSessionCount = 0;
      const nowMs = Date.now();
      for (const site of sites) {
        byStatus[site.status] = (byStatus[site.status] ?? 0) + 1;
        totalTools += site.tools.length;
        const session = await sessionVault.getSessionStatus(site.id);
        if (session.hasSession) {
          sessionCount += 1;
          if (session.expiresAt) {
            const expMs = Date.parse(session.expiresAt);
            if (Number.isFinite(expMs) && expMs <= nowMs) {
              expiredSessionCount += 1;
            }
          }
        }
      }
      const recentHeals = await store.listHealEvents({ limit: 10 });
      const payload = {
        dataDir: store.dataDir,
        totalSites: sites.length,
        totalTools,
        byStatus,
        sessions: {
          saved: sessionCount,
          expired: expiredSessionCount,
        },
        recentHealsCount: recentHeals.length,
        recentHeals,
      };
      if (asJson) {
        console.log(JSON.stringify(payload, null, 2));
        return;
      }
      console.log(`web2mcp status (${store.dataDir})`);
      console.log(`  Sites: ${sites.length} (${totalTools} tool(s))`);
      console.log(
        `  By status: healthy=${byStatus.healthy}, healed=${byStatus.healed}, degraded=${byStatus.degraded}, broken=${byStatus.broken}, discovering=${byStatus.discovering}`,
      );
      console.log(`  Sessions: ${sessionCount} saved, ${expiredSessionCount} expired`);
      console.log(`  Recent heal events: ${recentHeals.length}`);
      return;
    }

    case 'install': {
      const slug = args[1];
      if (!slug || slug.startsWith('--')) {
        console.error('Error: missing <slug>');
        printUsage();
        process.exit(1);
      }
      const rawClient = getFlagValue(args, '--client');
      if (rawClient !== 'claude' && rawClient !== 'cursor' && rawClient !== 'antigravity') {
        console.error('Error: --client must be one of claude, cursor, antigravity.');
        printUsage();
        process.exit(1);
      }
      const rawMode = getFlagValue(args, '--mode');
      let mode: InstallMode | undefined;
      if (rawMode !== undefined) {
        if (rawMode !== 'stdio' && rawMode !== 'http' && rawMode !== 'instant') {
          console.error('Error: --mode must be one of stdio, http, instant.');
          printUsage();
          process.exit(1);
        }
        mode = rawMode;
      }
      const site = await store.getSite(slug);
      if (!site) {
        console.error(`Error: site "${slug}" not found.`);
        process.exit(1);
      }
      const codeModeFlag = hasFlag(args, '--code-mode');
      const dryRun = hasFlag(args, '--dry-run');
      const configPath = getFlagValue(args, '--config-path');
      const baseUrl =
        getFlagValue(args, '--base-url') ??
        process.env.PUBLIC_BASE_URL ??
        `http://127.0.0.1:${process.env.PORT ?? '4321'}`;
      const authEnabled = Boolean(process.env.WEB2MCP_API_TOKEN?.trim());
      const result = await installMcpClientConfig({
        client: rawClient as McpClientName,
        slug: site.slug,
        mode,
        codeMode: codeModeFlag ? true : Boolean(site.mcpCodeMode),
        dryRun,
        configPath,
        baseUrl,
        dataDir: dataDir ?? store.dataDir,
        siteUrl: site.url,
        authEnabled,
      });
      console.log(JSON.stringify(result, null, 2));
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
