#!/usr/bin/env node
import http from 'node:http';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createApp, createDefaultToolExecutor } from '../server/app.js';
import { runArchived } from '../server/archive/archivedRun.js';
import { isCalendarDate } from '../server/archive/waybackArchive.js';
import { discoverSite } from '../server/discovery/discoverSite.js';
import { closeHeadlessBrowser, headersForSameHost, resolveSafeUrl } from '../server/discovery/fetcher.js';
import type { PublishedFindings } from '../server/discovery/publishedSources.js';
import { openVisibleBrowser } from '../server/discovery/visibleBrowser.js';
import { writePortableExportToDir } from '../server/export/portableExporter.js';
import type { PageLink } from '../server/growth/linkPatterns.js';
import { refreshSite, type RefreshReport } from '../server/growth/siteRefresh.js';
import { isRedirectedToAuthUrl } from '../server/healing/authGuard.js';
import { runStdioMcp } from '../server/mcp/stdioRunner.js';
import { assertSafeBindConfig } from '../server/middleware/security.js';
import { proxyForPage, useProxies, windowProxy } from '../server/proxy/proxyPool.js';
import { createRequestDesk } from '../server/requests/requestDesk.js';
import { createBlueprintStore, type BlueprintStore, type SaveSiteOptions } from '../server/store/blueprintStore.js';
import { resolveDefaultDataDir } from '../server/store/dataDir.js';
import { loadDotEnv } from '../server/store/envLoader.js';
import {
  createSessionVault,
  type PlaywrightStorageState,
} from '../server/store/sessionVault.js';
import { createWatchdogScheduler } from '../server/watchdog/scheduler.js';
import { effectOf, REQUEST_LIMITS, requestMessage } from '../shared/requests.js';
import type { SiteBlueprint } from '../shared/types.js';
import {
  installMcpClientConfig,
  type InstallMode,
  type McpClientName,
  buildPrintConfig,
} from './clientInstaller.js';
import { formatDoctorReport, runDoctorChecks } from './doctor.js';
import {
  extractCommandAndArgs,
  getCliVersion,
  getFlagValue,
  getPositionalArgs,
  hasFlag,
  printCommandHelp,
  printMainHelp,
  resolveCommandAlias,
} from './help.js';
import { openBrowserUrl } from './openBrowser.js';

const GLOBAL_VALUE_FLAGS = new Set(['--data-dir']);

const COMMAND_VALUE_FLAGS: Record<string, ReadonlySet<string>> = {
  serve: new Set(['--data-dir', '--port', '--host']),
  discover: new Set(['--data-dir', '--name', '--slug']),
  mcp: new Set(['--data-dir', '--slug', '--name']),
  export: new Set(['--data-dir', '--out']),
  login: new Set(['--data-dir']),
  'serve-mcp': new Set(['--data-dir']),
  doctor: new Set(['--data-dir', '--port']),
  list: new Set(['--data-dir']),
  status: new Set(['--data-dir']),
  install: new Set(['--data-dir', '--client', '--mode', '--config-path', '--base-url']),
  check: new Set(['--data-dir']),
  invoke: new Set(['--data-dir', '--at']),
};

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
  return urlHref(rawUrl).replaceAll('%24', '$').replaceAll('%60', '`');
}

function urlHref(rawUrl: string): string {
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

function resolveExplicitDataDir(args: string[]): string | undefined {
  const fromFlag = getFlagValue(args, '--data-dir');
  if (fromFlag) return path.resolve(fromFlag);
  const fromEnv = process.env.WEB2MCP_DATA_DIR;
  if (fromEnv && fromEnv.trim().length > 0) return path.resolve(fromEnv.trim());
  return undefined;
}

function refuse(message: string): never {
  console.error(`Error: ${message}`);
  process.exit(1);
}

function refuseSlug(slug: string): never {
  refuse(`slug "${slug}" belongs to another site.`);
}

function refuseOtherPage({ slug, url }: SiteBlueprint, asked: string, read: string, slugFlag?: string): void {
  if (![asked, read].map(normalizeUrlForLookup).includes(normalizeUrlForLookup(url))) {
    if (slugFlag) refuseSlug(slugFlag);
    refuse(`"${slug}" is saved for ${url}. Add --slug <name> to save this page as a site of its own.`);
  }
  if (isRedirectedToAuthUrl(url, read)) {
    refuse(`${url} redirected to a login page. "${slug}" was not changed. Run "web2mcp login ${slug}" and try again.`);
  }
  if (!headersForSameHost(url, read, {})) {
    refuse(`${url} redirected to ${new URL(read).host}. "${slug}" was not changed.`);
  }
}

async function discoverAndSave(
  store: BlueprintStore,
  url: string,
  args: string[],
  known: SiteBlueprint | undefined,
  options: { useHeadless?: boolean; sessionKeys: (string | undefined)[]; reason: string },
): Promise<SiteBlueprint> {
  const slug = getFlagValue(args, '--slug');
  const owner = slug ? await store.getSite(slug) : undefined;
  if (slug && owner && owner.id !== known?.id) refuseSlug(slug);

  const sessionVault = createSessionVault(store.dataDir);
  let storageState: PlaywrightStorageState | undefined;
  for (const key of new Set(options.sessionKeys)) {
    storageState = key ? await sessionVault.loadSession(key) : undefined;
    if (storageState) {
      console.error(`[web2mcp] loaded saved session for "${key}"`);
      break;
    }
  }
  console.error(`[web2mcp] discovering ${url}...`);
  const settings = await store.getSettings();
  const name = getFlagValue(args, '--name');
  let links: PageLink[] = [];
  let findings: PublishedFindings | undefined;
  const found = await discoverSite({
    url,
    name: name ?? known?.name,
    allowLocalhost: hasFlag(args, '--allow-localhost') || known?.allowLocalhost || settings.allowLocalhost,
    useHeadless: options.useHeadless || undefined,
    headers: known && headersForSameHost(known.url, url, known.headers),
    storageState,
    timeoutMs: settings.defaultTimeoutMs,
    maxRetries: settings.maxRetries,
    llmConfig: settings.llm,
    readPublished: true,
    compareWithBrowser: true,
    respectRobots: settings.respectRobots,
    ...(hasFlag(args, '--ai') ? { aiAssist: true } : {}),
    onPage: (page) => {
      links = page.links;
      if (known) refuseOtherPage(known, url, page.url, slug);
    },
    onPublished: (published) => {
      findings = published;
    },
  });
  const saveOptions: SaveSiteOptions = { reason: options.reason, source: 'discovery' };
  if (known && (owner || !slug)) {
    let report: RefreshReport = {};
    const refreshed = await store.mutateSite(
      known.id,
      (latest) => {
        const result = refreshSite(latest, { found, links, findings });
        report = result.report;
        return { ...result.site, name: name ?? latest.name };
      },
      saveOptions,
    );
    if (!refreshed) throw new Error(`Site "${known.slug}" was deleted while its page was being read.`);
    const earlier = (await store.listRevisions(known.id)).filter(({ version }) => version < refreshed.version).at(-1);
    const rollback = earlier ? ` Studio can roll it back to version ${earlier.version}.` : '';
    console.error(`[web2mcp] refreshed "${refreshed.slug}" to version ${refreshed.version}.${rollback}`);
    if (refreshed.url !== known.url) console.error(`[web2mcp]   new address: ${refreshed.url}`);
    for (const [what, names] of Object.entries(report)) {
      if (names.length) console.error(`[web2mcp]   ${what}: ${names.join(', ')}`);
    }
    return refreshed;
  }
  return store.saveSite({ ...found, slug: slug ?? found.slug }, { ...saveOptions, replaces: known?.id });
}

async function main(): Promise<void> {
  loadDotEnv();
  const argv = process.argv.slice(2);
  const { command: rawCommand, cmdArgs } = extractCommandAndArgs(argv, GLOBAL_VALUE_FLAGS);

  if (!rawCommand) {
    if (hasFlag(argv, '--version') || hasFlag(argv, '-v')) {
      console.log(`web2mcp v${getCliVersion()}`);
      process.exit(0);
    }
    if (hasFlag(argv, '--help') || hasFlag(argv, '-h')) {
      printMainHelp(console.log);
      process.exit(0);
    }
    printMainHelp(console.error);
    process.exit(1);
  }

  if (rawCommand === 'help') {
    const target = getPositionalArgs(cmdArgs, GLOBAL_VALUE_FLAGS)[0];
    if (!target) {
      printMainHelp(console.log);
      process.exit(0);
    }
    if (!printCommandHelp(target, console.log)) {
      console.error(`Unknown command: "${target}"`);
      printMainHelp(console.error);
      process.exit(1);
    }
    process.exit(0);
  }

  const command = rawCommand === 'serve-mcp' ? 'serve-mcp' : resolveCommandAlias(rawCommand);

  if (hasFlag(cmdArgs, '--help') || hasFlag(cmdArgs, '-h')) {
    if (printCommandHelp(command, console.log)) {
      process.exit(0);
    }
    printMainHelp(console.error);
    process.exit(1);
  }

  if (hasFlag(cmdArgs, '--version') || hasFlag(cmdArgs, '-v')) {
    console.log(`web2mcp v${getCliVersion()}`);
    process.exit(0);
  }

  const valueFlags = COMMAND_VALUE_FLAGS[command] ?? GLOBAL_VALUE_FLAGS;
  const positionals = getPositionalArgs(cmdArgs, valueFlags);
  const dataDir = resolveExplicitDataDir(argv);
  const store = createBlueprintStore(dataDir ?? resolveDefaultDataDir());
  useProxies({ store });

  switch (command) {
    case 'serve': {
      const port = Number.parseInt(getFlagValue(cmdArgs, '--port') ?? process.env.PORT ?? '4321', 10);
      const host = getFlagValue(cmdArgs, '--host') ?? process.env.HOST ?? '127.0.0.1';
      const baseUrl = process.env.PUBLIC_BASE_URL ?? `http://${host}:${port}`;
      assertSafeBindConfig(host, process.env);
      const { app, watchdog, requests, close } = createApp({ store, baseUrl, bindHost: host, startWatchdog: false });
      const server = http.createServer(app);
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => resolve());
      });
      await watchdog.start();
      const serverUrl = `http://${host}:${port}`;
      console.log(`web2mcp server listening at ${serverUrl}`);
      if (hasFlag(cmdArgs, '--open')) {
        const openHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
        openBrowserUrl(`http://${openHost}:${port}`);
      }
      let shuttingDown = false;
      const shutdown = () => {
        if (shuttingDown) return;
        shuttingDown = true;
        server.close();
        void requests.idle().then(() => setTimeout(() => process.exit(1), 5000).unref());
        void close().finally(() => {
          server.close(() => process.exit(0));
        });
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
      return;
    }

    case 'discover': {
      const url = positionals[0];
      if (!url) {
        console.error('Error: missing <url>');
        printCommandHelp('discover', console.error);
        process.exit(1);
      }
      const slug = getFlagValue(cmdArgs, '--slug');
      const known = slug ? await store.getSite(slug) : undefined;
      const { headers: _, ...saved } = await discoverAndSave(store, url, cmdArgs, known, {
        useHeadless: hasFlag(cmdArgs, '--headless') || known?.useHeadless,
        sessionKeys: known ? [known.id, known.slug, deriveSlugFromUrl(url)] : [],
        reason: `CLI discovery from ${url}`,
      });
      console.log(JSON.stringify(saved, null, 2));
      return;
    }

    case 'login': {
      const target = positionals[0];
      if (!target) {
        console.error('Error: missing <url-or-slug>');
        printCommandHelp('login', console.error);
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
      const isLoopback = await resolveSafeUrl(targetUrl, { allowLocalhost: true }).then(
        (resolved) => resolved.isLoopback,
        () => false,
      );
      const proxy = await proxyForPage({ url: new URL(targetUrl), isLoopback, hasLogin: true });
      const { context, page, close } = await openVisibleBrowser({
        proxy: proxy && windowProxy(proxy, isLoopback),
      }).catch((err: unknown) => {
        console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
      });
      try {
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
      } finally {
        await close();
      }
      return;
    }

    case 'mcp': {
      const target = positionals[0];
      if (!target) {
        console.error('Error: missing <url-or-slug>');
        printCommandHelp('mcp', console.error);
        process.exit(1);
      }

      const slugFlag = getFlagValue(cmdArgs, '--slug');
      const useHeadless = hasFlag(cmdArgs, '--headless');
      const allowLocalhost = hasFlag(cmdArgs, '--allow-localhost');
      const refresh = hasFlag(cmdArgs, '--refresh');
      const printConfig = hasFlag(cmdArgs, '--print-config');
      const codeModeFlag = hasFlag(cmdArgs, '--code-mode');
      const sessionVault = createSessionVault(store.dataDir);

      let blueprint = await store.getSite(target);
      let normalizedUrl: string;

      if (blueprint) {
        normalizedUrl = urlHref(blueprint.url);
      } else {
        let parsedUrl: URL;
        try {
          parsedUrl = new URL(target);
        } catch {
          console.error(`Error: "${target}" is neither a known site slug nor a valid URL.`);
          process.exit(1);
        }
        normalizedUrl = parsedUrl.toString();
        blueprint = slugFlag ? await store.getSite(slugFlag) : undefined;
        const wanted = normalizeUrlForLookup(target);
        blueprint ??= (await store.listSites()).find((s) => normalizeUrlForLookup(s.url) === wanted);
        if (!slugFlag) blueprint ??= await store.getSite(deriveSlugFromUrl(normalizedUrl));
        if (blueprint && normalizeUrlForLookup(blueprint.url) === wanted) normalizedUrl = urlHref(blueprint.url);
      }

      const derivedSlug = deriveSlugFromUrl(normalizedUrl);

      if (!blueprint || refresh) {
        blueprint = await discoverAndSave(store, normalizedUrl, cmdArgs, blueprint, {
          useHeadless: useHeadless || blueprint?.useHeadless,
          sessionKeys: [blueprint?.id, slugFlag, derivedSlug],
          reason: `Instant MCP CLI discovery from ${normalizedUrl}`,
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
        console.log(
          JSON.stringify(
            {
              slug: blueprint.slug,
              url: normalizedUrl,
              ...buildPrintConfig(serverKey, distCliPath, ['mcp', normalizedUrl, ...extraFlags]),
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
      const slug = positionals[0];
      if (!slug) {
        console.error('Error: missing <slug>');
        printCommandHelp('export', console.error);
        process.exit(1);
      }
      const site = await store.getSite(slug);
      if (!site) {
        console.error(`Error: site "${slug}" not found.`);
        process.exit(1);
      }
      const outDir = path.resolve(getFlagValue(cmdArgs, '--out') ?? `./web2mcp-export-${site.slug}`);
      const includeDocker = !hasFlag(cmdArgs, '--no-docker');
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
      const slug = positionals[0];
      if (!slug) {
        console.error('Error: missing <slug>');
        printCommandHelp('mcp', console.error);
        process.exit(1);
      }
      const codeModeFlag = hasFlag(cmdArgs, '--code-mode');
      await runStdioMcp(slug, store, codeModeFlag ? { codeMode: true } : undefined);
      return;
    }

    case 'doctor': {
      const rawPort = getFlagValue(cmdArgs, '--port') ?? process.env.PORT ?? '4321';
      const port = Number.parseInt(rawPort, 10);
      const asJson = hasFlag(cmdArgs, '--json');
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
      const asJson = hasFlag(cmdArgs, '--json');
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
      const asJson = hasFlag(cmdArgs, '--json');
      const slug = positionals[0];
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
      const slug = positionals[0];
      if (!slug) {
        console.error('Error: missing <slug>');
        printCommandHelp('install', console.error);
        process.exit(1);
      }
      const rawClient = getFlagValue(cmdArgs, '--client');
      if (rawClient !== 'claude' && rawClient !== 'cursor' && rawClient !== 'antigravity') {
        console.error('Error: --client must be one of claude, cursor, antigravity.');
        process.exit(1);
      }
      const rawMode = getFlagValue(cmdArgs, '--mode');
      let mode: InstallMode | undefined;
      if (rawMode !== undefined) {
        if (rawMode !== 'stdio' && rawMode !== 'http' && rawMode !== 'instant') {
          console.error('Error: --mode must be one of stdio, http, instant.');
          process.exit(1);
        }
        mode = rawMode;
      }
      const site = await store.getSite(slug);
      if (!site) {
        console.error(`Error: site "${slug}" not found.`);
        process.exit(1);
      }
      const codeModeFlag = hasFlag(cmdArgs, '--code-mode');
      const dryRun = hasFlag(cmdArgs, '--dry-run');
      const configPath = getFlagValue(cmdArgs, '--config-path');
      const baseUrl =
        getFlagValue(cmdArgs, '--base-url') ??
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
      const slug = positionals[0];
      if (!slug) {
        console.error('Error: missing <slug>');
        printCommandHelp('check', console.error);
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
      const result = await watchdog.checkSite(site, { full: true });
      console.log(JSON.stringify(result, null, 2));
      if (result.status === 'broken') {
        process.exit(2);
      }
      return;
    }

    case 'invoke': {
      const slug = positionals[0];
      const toolName = positionals[1];
      if (!slug || !toolName) {
        console.error('Error: missing <slug> or <tool>');
        printCommandHelp('invoke', console.error);
        process.exit(1);
      }
      const rawParamsArg = positionals[2];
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
      if (cmdArgs.some((arg) => arg === '--at' || arg.startsWith('--at='))) {
        const date = getFlagValue(cmdArgs, '--at');
        if (!date || !isCalendarDate(date)) refuse('--at needs a date like 2025-03-01.');
        const result = await runArchived(site, toolName, params, date, {
          sessionVault: createSessionVault(store.dataDir),
          baseUrl: process.env.WEB2MCP_ARCHIVE_URL?.trim() || undefined,
        });
        console.log(JSON.stringify(result, null, 2));
        if (!result.ok) process.exitCode = 2;
        return;
      }
      const autoHeal = !hasFlag(cmdArgs, '--no-heal');
      const dryRun = hasFlag(cmdArgs, '--dry-run');
      const executor = createDefaultToolExecutor(store);
      const tool = site.tools.find(({ name }) => name === toolName);
      if (tool && effectOf(tool) === 'changes' && !dryRun) {
        const desk = createRequestDesk({ store, executeToolFn: executor });
        const asked = await desk.propose(site, toolName, params, { origin: 'Command line' });
        console.error(requestMessage(asked));
        const request = await desk.waitFor(asked.id, REQUEST_LIMITS.callMs);
        console.error(requestMessage(request));
        console.log(JSON.stringify(request, null, 2));
        if (request.state !== 'accepted') process.exitCode = 2;
        return;
      }
      const result = await executor(site, toolName, params, {
        autoHeal,
        dryRun,
        acceptChange: hasFlag(cmdArgs, '--accept'),
        allowLocalhost: site.allowLocalhost,
      });
      console.log(JSON.stringify({ ...result, exits: undefined }, null, 2));
      if (!result.ok) {
        process.exit(2);
      }
      return;
    }

    default:
      console.error(`Unknown command: "${rawCommand}"`);
      printMainHelp(console.error);
      process.exit(1);
  }
}

main().then(closeHeadlessBrowser).catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
