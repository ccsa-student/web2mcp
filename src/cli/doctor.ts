import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import type { SiteStatus } from '../shared/types.js';
import { detectHeadlessEnvironment } from '../server/discovery/headlessBrowser.js';
import {
  createBlueprintStore,
  type BlueprintStore,
} from '../server/store/blueprintStore.js';
import {
  createSessionVault,
  type SessionVault,
} from '../server/store/sessionVault.js';

export type DoctorCheckStatus = 'ok' | 'warn' | 'fail';

export interface DoctorCheck {
  id: string;
  name: string;
  status: DoctorCheckStatus;
  summary: string;
  details?: Record<string, unknown>;
}

export interface DoctorReport {
  ok: boolean;
  checkedAt: string;
  dataDir: string;
  port: number;
  checks: DoctorCheck[];
}

export interface RunDoctorChecksOptions {
  dataDir?: string;
  port?: number;
  store?: BlueprintStore;
  sessionVault?: SessionVault;
  env?: NodeJS.ProcessEnv;
}

const LLM_ENV_KEYS = [
  'OPENROUTER_API_KEY',
  'GEMINI_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'UNLATCH_LLM_API_KEY',
] as const;

function hasNonEmptyEnv(env: NodeJS.ProcessEnv, key: string): boolean {
  const val = env[key];
  return typeof val === 'string' && val.trim().length > 0;
}

function checkNodeVersion(): DoctorCheck {
  const rawVersion = process.versions.node;
  const major = Number.parseInt(rawVersion.split('.')[0] ?? '0', 10);
  const ok = Number.isFinite(major) && major >= 20;
  return {
    id: 'node-version',
    name: 'Node.js runtime',
    status: ok ? 'ok' : 'fail',
    summary: ok
      ? `Node.js v${rawVersion} (>= 20 required)`
      : `Node.js v${rawVersion} is unsupported (>= 20 required)`,
    details: { version: rawVersion, major, minimumMajor: 20 },
  };
}

function checkHeadlessBrowser(): DoctorCheck {
  const status = detectHeadlessEnvironment();
  if (status.ready) {
    return {
      id: 'headless-browser',
      name: 'Playwright & headless browser',
      status: 'ok',
      summary: `Ready (${status.browserName ?? 'Chromium'}${status.playwrightVersion ? `, playwright-core ${status.playwrightVersion}` : ''})`,
      details: {
        playwrightAvailable: status.playwrightAvailable,
        playwrightVersion: status.playwrightVersion,
        browserAvailable: status.browserAvailable,
        browserName: status.browserName,
        browserPath: status.browserPath,
        ready: status.ready,
      },
    };
  }
  const missing: string[] = [];
  if (!status.playwrightAvailable) missing.push('playwright-core');
  if (!status.browserAvailable) missing.push('Edge/Chrome binary');
  return {
    id: 'headless-browser',
    name: 'Playwright & headless browser',
    status: 'warn',
    summary: `Incomplete: missing ${missing.join(', ')} (SPA/auth rendering unavailable)`,
    details: {
      playwrightAvailable: status.playwrightAvailable,
      playwrightVersion: status.playwrightVersion,
      browserAvailable: status.browserAvailable,
      browserName: status.browserName,
      browserPath: status.browserPath,
      ready: status.ready,
    },
  };
}

async function checkDataDirWritable(dataDir: string): Promise<DoctorCheck> {
  const probeName = `.doctor-probe-${process.pid}-${crypto.randomUUID()}`;
  const probePath = path.join(dataDir, probeName);
  try {
    await fsp.mkdir(dataDir, { recursive: true });
    await fsp.writeFile(probePath, 'ok', 'utf8');
    await fsp.unlink(probePath);
    return {
      id: 'data-dir',
      name: 'Data directory',
      status: 'ok',
      summary: `Writable: ${dataDir}`,
      details: { dataDir, writable: true },
    };
  } catch (err) {
    await fsp.unlink(probePath).catch(() => undefined);
    const message = err instanceof Error ? err.message : String(err);
    return {
      id: 'data-dir',
      name: 'Data directory',
      status: 'fail',
      summary: `Not writable (${dataDir}): ${message}`,
      details: { dataDir, writable: false, error: message },
    };
  }
}

async function checkPortAvailability(port: number): Promise<DoctorCheck> {
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    return {
      id: 'port-availability',
      name: 'Server port',
      status: 'fail',
      summary: `Invalid port: ${port}`,
      details: { port, available: false },
    };
  }
  return new Promise<DoctorCheck>((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        resolve({
          id: 'port-availability',
          name: 'Server port',
          status: 'warn',
          summary: `Port ${port} on 127.0.0.1 is currently in use`,
          details: { port, host: '127.0.0.1', available: false, code: err.code },
        });
      } else {
        resolve({
          id: 'port-availability',
          name: 'Server port',
          status: 'fail',
          summary: `Unable to bind 127.0.0.1:${port}: ${err.message}`,
          details: { port, host: '127.0.0.1', available: false, code: err.code },
        });
      }
    });
    server.listen(port, '127.0.0.1', () => {
      server.close(() => {
        resolve({
          id: 'port-availability',
          name: 'Server port',
          status: 'ok',
          summary: `Port ${port} on 127.0.0.1 is available`,
          details: { port, host: '127.0.0.1', available: true },
        });
      });
    });
  });
}

async function checkLlmReadiness(
  store: BlueprintStore,
  env: NodeJS.ProcessEnv,
): Promise<DoctorCheck> {
  const envKeysPresent: Record<string, boolean> = {};
  const presentNames: string[] = [];
  for (const key of LLM_ENV_KEYS) {
    const present = hasNonEmptyEnv(env, key);
    envKeysPresent[key] = present;
    if (present) presentNames.push(key);
  }

  let configuredProvider = 'none';
  let llmEnabled = false;
  let storedKeyPresent = false;
  try {
    const settings = await store.getSettings();
    configuredProvider = settings.llm.provider;
    llmEnabled = settings.llm.enabled;
    storedKeyPresent = Boolean(settings.llm.apiKey && settings.llm.apiKey.trim().length > 0);
  } catch {
    void 0;
  }

  const hasAnyKey = storedKeyPresent || presentNames.length > 0;
  const details = {
    configuredProvider,
    enabled: llmEnabled,
    storedKeyPresent,
    envKeysPresent,
  };

  if (hasAnyKey) {
    const keyDesc =
      presentNames.length > 0
        ? `env keys present: ${presentNames.join(', ')}`
        : 'stored API key present';
    return {
      id: 'llm-config',
      name: 'LLM healing (Tier 3)',
      status: 'ok',
      summary: `Provider "${configuredProvider}" (${llmEnabled ? 'enabled' : 'disabled'}), ${keyDesc}`,
      details,
    };
  }

  if (configuredProvider === 'ollama') {
    return {
      id: 'llm-config',
      name: 'LLM healing (Tier 3)',
      status: 'ok',
      summary: `Provider "ollama" (${llmEnabled ? 'enabled' : 'disabled'}), local endpoint`,
      details,
    };
  }

  return {
    id: 'llm-config',
    name: 'LLM healing (Tier 3)',
    status: 'warn',
    summary: `No LLM API key detected (Tier 1 & Tier 2 deterministic healing remain active)`,
    details,
  };
}

function checkSecurityFlags(env: NodeJS.ProcessEnv): DoctorCheck {
  const apiTokenSet = hasNonEmptyEnv(env, 'UNLATCH_API_TOKEN');
  const sessionSecretSet = hasNonEmptyEnv(env, 'UNLATCH_SESSION_SECRET');
  const details = { apiTokenSet, sessionSecretSet };

  if (apiTokenSet && sessionSecretSet) {
    return {
      id: 'security-env',
      name: 'Security env flags',
      status: 'ok',
      summary: 'UNLATCH_API_TOKEN and UNLATCH_SESSION_SECRET are configured',
      details,
    };
  }

  const unset: string[] = [];
  if (!apiTokenSet) unset.push('UNLATCH_API_TOKEN');
  if (!sessionSecretSet) unset.push('UNLATCH_SESSION_SECRET');

  return {
    id: 'security-env',
    name: 'Security env flags',
    status: 'warn',
    summary: `Unset: ${unset.join(', ')} (recommended before non-loopback deployment)`,
    details,
  };
}

async function checkRegisteredSites(store: BlueprintStore): Promise<DoctorCheck> {
  const counts: Record<SiteStatus, number> = {
    healthy: 0,
    healed: 0,
    degraded: 0,
    broken: 0,
    discovering: 0,
  };
  try {
    const sites = await store.listSites();
    let totalTools = 0;
    for (const site of sites) {
      counts[site.status] = (counts[site.status] ?? 0) + 1;
      totalTools += site.tools.length;
    }
    const attention = counts.broken + counts.degraded;
    return {
      id: 'registered-sites',
      name: 'Registered sites',
      status: attention > 0 ? 'warn' : 'ok',
      summary:
        sites.length === 0
          ? '0 registered sites'
          : `${sites.length} site(s), ${totalTools} tool(s) (healthy: ${counts.healthy}, healed: ${counts.healed}, degraded: ${counts.degraded}, broken: ${counts.broken})`,
      details: { total: sites.length, totalTools, byStatus: counts },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      id: 'registered-sites',
      name: 'Registered sites',
      status: 'fail',
      summary: `Failed to read site store: ${message}`,
      details: { error: message },
    };
  }
}

async function checkSessionVault(
  store: BlueprintStore,
  sessionVault: SessionVault,
): Promise<DoctorCheck> {
  try {
    const siteIds = new Set<string>();
    try {
      const sites = await store.listSites();
      for (const site of sites) {
        siteIds.add(site.id);
      }
    } catch {
      void 0;
    }

    try {
      const entries = await fsp.readdir(sessionVault.sessionsDir);
      for (const entry of entries) {
        if (entry.endsWith('.enc.json')) {
          siteIds.add(entry.slice(0, -'.enc.json'.length));
        }
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT') {
        throw err;
      }
    }

    const nowMs = Date.now();
    let sessionCount = 0;
    const expiredSiteIds: string[] = [];

    for (const id of siteIds) {
      const status = await sessionVault.getSessionStatus(id);
      if (!status.hasSession) continue;
      sessionCount += 1;
      if (status.expiresAt) {
        const expMs = Date.parse(status.expiresAt);
        if (Number.isFinite(expMs) && expMs <= nowMs) {
          expiredSiteIds.push(id);
        }
      }
    }

    if (expiredSiteIds.length > 0) {
      return {
        id: 'session-vault',
        name: 'Session vault',
        status: 'warn',
        summary: `${sessionCount} saved session(s), ${expiredSiteIds.length} expired (${expiredSiteIds.join(', ')})`,
        details: { sessionCount, expiredCount: expiredSiteIds.length, expiredSiteIds },
      };
    }

    return {
      id: 'session-vault',
      name: 'Session vault',
      status: 'ok',
      summary: `${sessionCount} saved session(s), 0 expired`,
      details: { sessionCount, expiredCount: 0, expiredSiteIds: [] },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      id: 'session-vault',
      name: 'Session vault',
      status: 'fail',
      summary: `Failed to inspect session vault: ${message}`,
      details: { error: message },
    };
  }
}

export async function runDoctorChecks(
  options: RunDoctorChecksOptions = {},
): Promise<DoctorReport> {
  const env = options.env ?? process.env;
  const store = options.store ?? createBlueprintStore(options.dataDir);
  const dataDir = store.dataDir;
  const sessionVault = options.sessionVault ?? createSessionVault(dataDir);
  const port = options.port ?? Number.parseInt(env.PORT ?? '4321', 10);

  const checks: DoctorCheck[] = [
    checkNodeVersion(),
    checkHeadlessBrowser(),
    await checkDataDirWritable(dataDir),
    await checkPortAvailability(port),
    await checkLlmReadiness(store, env),
    checkSecurityFlags(env),
    await checkRegisteredSites(store),
    await checkSessionVault(store, sessionVault),
  ];

  return {
    ok: checks.every((check) => check.status !== 'fail'),
    checkedAt: new Date().toISOString(),
    dataDir,
    port,
    checks,
  };
}

export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = [
    `unlatch doctor (${report.checkedAt})`,
    `Data dir: ${report.dataDir}`,
    `Port: ${report.port}`,
    '',
  ];

  for (const check of report.checks) {
    const tag = check.status === 'ok' ? 'OK  ' : check.status === 'warn' ? 'WARN' : 'FAIL';
    lines.push(`[${tag}] ${check.name}: ${check.summary}`);
  }

  const okCount = report.checks.filter((c) => c.status === 'ok').length;
  const warnCount = report.checks.filter((c) => c.status === 'warn').length;
  const failCount = report.checks.filter((c) => c.status === 'fail').length;
  lines.push('');
  lines.push(
    `Result: ${report.ok ? 'READY' : 'ACTION REQUIRED'} (${okCount} ok, ${warnCount} warn, ${failCount} fail)`,
  );

  return lines.join('\n');
}
