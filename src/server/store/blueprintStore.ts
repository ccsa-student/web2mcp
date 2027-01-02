import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { isSensitiveHeaderName } from '../../shared/headerNames.js';
import { effectOf } from '../../shared/requests.js';
import type {
  AppSettings,
  BlueprintRevision,
  CapturedApiEndpoint,
  HealEvent,
  LlmProviderConfig,
  ProxySettings,
  PublicAppSettings,
  PublicWebhookConfig,
  RevisionSource,
  SiteBlueprint,
  ToolReference,
  ToolSpec,
  WebhookConfig,
} from '../../shared/types.js';
import { resolveEffectiveLlmConfig } from '../healing/tier3LlmHealer.js';
import { saveRepair } from '../healing/saveRepair.js';
import { toolResponseCache } from '../healing/responseCache.js';
import { resolveDefaultDataDir } from './dataDir.js';
import { createSecretCrypto, isEncryptedSecret } from './secretCrypto.js';

export class StoreHttpError extends Error {
  statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'StoreHttpError';
    this.statusCode = statusCode;
  }
}

export const MAX_HEAL_EVENTS = 500;
const FILE_LOCK_STALE_MS = 15_000;
const FILE_LOCK_MAX_WAIT_MS = 10_000;
const MOST_ACCEPTED = 50;

export interface UpdateSiteToolMutation {
  tool: ToolSpec;
  capturedApis?: CapturedApiEndpoint[];
  status?: SiteBlueprint['status'];
  lastHealedAt?: string;
  lastCheckedAt?: string;
  clearLastError?: boolean;
  reason: string;
  source: RevisionSource;
  healEventId?: string;
}

export interface UpdateSiteToolResult {
  blueprint: SiteBlueprint;
  fromVersion: number;
  toVersion: number;
}

export interface SaveSiteOptions {
  reason?: string;
  source?: RevisionSource;
  healEventId?: string;
  createRevision?: boolean;
  replaces?: string;
}

export interface ListHealEventsFilter {
  siteId?: string;
  toolName?: string;
  status?: HealEvent['status'];
  limit?: number;
}

export interface UpdateSettingsPatch {
  llm?: Partial<LlmProviderConfig>;
  webhook?: Partial<WebhookConfig>;
  watchdogIntervalSeconds?: number;
  watchdogEnabled?: boolean;
  allowLocalhost?: boolean;
  defaultTimeoutMs?: number;
  maxRetries?: number;
  respectRobots?: boolean;
  answerInAiApp?: boolean;
}

export interface BlueprintStore {
  readonly dataDir: string;
  listSites(): Promise<SiteBlueprint[]>;
  getSite(idOrSlug: string): Promise<SiteBlueprint | undefined>;
  saveSite(blueprint: SiteBlueprint, options?: SaveSiteOptions): Promise<SiteBlueprint>;
  updateSiteToolAtomic(
    siteId: string,
    toolName: string,
    mutator: (
      latestBlueprint: SiteBlueprint,
      latestTool: ToolSpec | undefined,
    ) => UpdateSiteToolMutation | null,
  ): Promise<UpdateSiteToolResult | undefined>;
  mutateSite(
    idOrSlug: string,
    mutator: (latest: SiteBlueprint) => SiteBlueprint | null,
    options: SaveSiteOptions,
  ): Promise<SiteBlueprint | undefined>;
  updateSiteStatus(
    siteId: string,
    patch: Partial<Pick<SiteBlueprint, 'status' | 'lastCheckedAt' | 'lastHealedAt' | 'lastError'>>,
  ): Promise<SiteBlueprint | undefined>;
  markTool(siteId: string, toolId: string, needsLook: string | undefined): Promise<void>;
  getReference(siteId: string, toolId: string): Promise<ToolReference | undefined>;
  saveReference(siteId: string, toolId: string, reference: ToolReference): Promise<void>;
  acceptDoubt(siteId: string, toolId: string, doubt: string): Promise<void>;
  deleteSite(siteId: string): Promise<boolean>;
  listRevisions(siteId: string): Promise<BlueprintRevision[]>;
  getRevision(siteId: string, version: number): Promise<BlueprintRevision | undefined>;
  saveRevision(
    siteId: string,
    blueprint: SiteBlueprint,
    meta: { reason: string; source: RevisionSource; healEventId?: string },
  ): Promise<BlueprintRevision>;
  rollbackSite(
    siteId: string,
    targetVersion: number,
    reason?: string,
  ): Promise<{ blueprint: SiteBlueprint; revision: BlueprintRevision } | undefined>;
  appendHealEvent(event: HealEvent): Promise<HealEvent>;
  updateHealEvent(eventId: string, patch: Partial<HealEvent>): Promise<HealEvent | undefined>;
  approvePendingHeal(
    siteIdOrSlug: string,
    eventId: string,
  ): Promise<{ site: SiteBlueprint; healEvent: HealEvent }>;
  rejectPendingHeal(siteIdOrSlug: string, eventId: string): Promise<HealEvent>;
  listHealEvents(filter?: ListHealEventsFilter): Promise<HealEvent[]>;
  getHealEvent(eventId: string): Promise<HealEvent | undefined>;
  getSettings(): Promise<AppSettings>;
  getPublicSettings(): Promise<PublicAppSettings>;
  updateSettings(patch: UpdateSettingsPatch): Promise<AppSettings>;
  updateProxies(change: (current: ProxySettings) => ProxySettings): Promise<ProxySettings>;
}

const DEFAULT_WEBHOOK_CONFIG: WebhookConfig = {
  enabled: false,
  notifyOnHeal: true,
  notifyOnFailure: true,
  notifyOnAuthExpired: true,
};

const NO_PROXIES: ProxySettings = { enabled: false, direct: [], list: [] };

const DEFAULT_SETTINGS: AppSettings = {
  llm: {
    provider: 'none',
    enabled: false,
    timeoutMs: 20000,
  },
  webhook: { ...DEFAULT_WEBHOOK_CONFIG },
  watchdogIntervalSeconds: 60,
  watchdogEnabled: false,
  allowLocalhost: false,
  defaultTimeoutMs: 12000,
  maxRetries: 2,
  updatedAt: new Date(0).toISOString(),
};

function deepClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function keepChanges(restoredTools: ToolSpec[], currentTools: ToolSpec[]): ToolSpec[] {
  const changing = currentTools
    .filter((tool) => effectOf(tool) === 'changes')
    .flatMap(({ id, name }) => [id, name]);
  return restoredTools.map((tool) =>
    changing.includes(tool.id) || changing.includes(tool.name) ? { ...tool, effect: 'changes' } : tool,
  );
}

export function maskApiKey(apiKey?: string): string | undefined {
  if (!apiKey || apiKey.trim().length === 0) return undefined;
  const trimmed = apiKey.trim();
  if (trimmed.length <= 6) {
    return '***';
  }
  return `${trimmed.slice(0, 3)}***${trimmed.slice(-3)}`;
}

export function maskSettings({ proxies: _, ...settings }: AppSettings): PublicAppSettings {
  const { apiKey, ...restLlm } = settings.llm;
  const storedKey = apiKey && apiKey.trim().length > 0 ? apiKey.trim() : undefined;
  const { config: effective, apiKeyFromEnv } = resolveEffectiveLlmConfig(settings.llm);
  const hasApiKey = Boolean(storedKey || effective.apiKey);

  const rawWebhook: WebhookConfig = {
    ...DEFAULT_WEBHOOK_CONFIG,
    ...(settings.webhook ?? {}),
  };
  const { secret, ...restWebhook } = rawWebhook;
  const storedSecret = secret && secret.trim().length > 0 ? secret.trim() : undefined;
  const publicWebhook: PublicWebhookConfig = {
    ...restWebhook,
    hasSecret: Boolean(storedSecret),
    ...(storedSecret ? { secretMasked: maskApiKey(storedSecret) } : {}),
  };

  return {
    ...settings,
    llm: {
      ...restLlm,
      hasApiKey,
      apiKeyFromEnv,
      ...(storedKey ? { apiKeyMasked: maskApiKey(storedKey) } : {}),
    },
    webhook: publicWebhook,
  };
}

async function ensureDir(dirPath: string): Promise<void> {
  await fsp.mkdir(dirPath, { recursive: true });
}

export async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  const dir = path.dirname(filePath);
  await ensureDir(dir);
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  await fsp.writeFile(tmpPath, payload, 'utf8');

  let lastErr: unknown;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await fsp.rename(tmpPath, filePath);
      return;
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') {
        await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
        continue;
      }
      break;
    }
  }

  try {
    if (fs.existsSync(tmpPath)) {
      await fsp.unlink(tmpPath);
    }
  } catch {
    void 0;
  }
  throw lastErr;
}

async function readJsonFile<T>(filePath: string, fallback: T): Promise<T> {
  try {
    const raw = await fsp.readFile(filePath, 'utf8');
    return JSON.parse(raw) as T;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      return deepClone(fallback);
    }
    throw err;
  }
}

export function createBlueprintStore(
  dataDir: string = resolveDefaultDataDir(),
): BlueprintStore {
  const resolvedDir = path.resolve(dataDir);
  const sitesFile = path.join(resolvedDir, 'sites.json');
  const revisionsDir = path.join(resolvedDir, 'revisions');
  const locksDir = path.join(resolvedDir, '.locks');
  const eventsFile = path.join(resolvedDir, 'heal-events.json');
  const settingsFile = path.join(resolvedDir, 'settings.json');
  const secretCrypto = createSecretCrypto(resolvedDir);

  async function acquireFileLock(key: string): Promise<() => Promise<void>> {
    await ensureDir(locksDir);
    const safeKey = key.replace(/[^a-zA-Z0-9_-]/g, '_');
    const lockPath = path.join(locksDir, `${safeKey}.lock`);
    const startedAt = Date.now();
    let attempt = 0;

    while (true) {
      try {
        const handle = await fsp.open(lockPath, 'wx');
        try {
          await handle.writeFile(
            JSON.stringify({ pid: process.pid, createdAt: Date.now() }),
            'utf8',
          );
        } finally {
          await handle.close().catch(() => undefined);
        }
        return async () => {
          try {
            await fsp.unlink(lockPath);
          } catch (err) {
            const code = (err as NodeJS.ErrnoException)?.code;
            if (code !== 'ENOENT') {
              void 0;
            }
          }
        };
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== 'EEXIST') {
          throw err;
        }
        try {
          const stat = await fsp.stat(lockPath);
          if (Date.now() - stat.mtimeMs > FILE_LOCK_STALE_MS) {
            await fsp.unlink(lockPath).catch(() => undefined);
            continue;
          }
        } catch (statErr) {
          const statCode = (statErr as NodeJS.ErrnoException)?.code;
          if (statCode === 'ENOENT') {
            continue;
          }
        }
        if (Date.now() - startedAt > FILE_LOCK_MAX_WAIT_MS) {
          throw new Error(`Timed out waiting for file lock "${safeKey}"`);
        }
        const delayMs = Math.min(100, 15 + attempt * 10 + Math.floor(Math.random() * 15));
        attempt++;
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }

  const locks = new Map<string, Promise<unknown>>();
  function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = locks.get(key) ?? Promise.resolve();
    const runWithFileLock = async (): Promise<T> => {
      const release = await acquireFileLock(key);
      try {
        return await fn();
      } finally {
        await release();
      }
    };
    const next = prev.then(runWithFileLock, runWithFileLock);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    locks.set(key, tail);
    return next;
  }

  function revisionFileFor(siteId: string): string {
    const safeId = siteId.replace(/[^a-zA-Z0-9_-]/g, '_');
    return path.join(revisionsDir, `${safeId}.json`);
  }

  function referenceFileFor(siteId: string): string {
    const safeId = siteId.replace(/[^a-zA-Z0-9_-]/g, '_');
    return path.join(resolvedDir, 'references', `${safeId}.json`);
  }

  const readReferences = (siteId: string): Promise<Record<string, ToolReference>> =>
    readJsonFile(referenceFileFor(siteId), {});

  const writeReference = (siteId: string, toolId: string, change: (earlier?: ToolReference) => ToolReference): Promise<void> =>
    withLock(`ref:${siteId}`, async () => {
      const references = await readReferences(siteId);
      await atomicWriteJson(referenceFileFor(siteId), { ...references, [toolId]: change(references[toolId]) });
    });

  async function encryptBlueprintHeaders(blueprint: SiteBlueprint): Promise<SiteBlueprint> {
    const cloned = deepClone(blueprint);
    if (!cloned.headers) {
      return cloned;
    }
    const encryptedHeaders: Record<string, string> = {};
    for (const [key, value] of Object.entries(cloned.headers)) {
      if (isSensitiveHeaderName(key) && typeof value === 'string' && value.length > 0) {
        encryptedHeaders[key] = await secretCrypto.encryptSecret(value);
      } else {
        encryptedHeaders[key] = value;
      }
    }
    cloned.headers = encryptedHeaders;
    return cloned;
  }

  async function decryptBlueprintHeaders(blueprint: SiteBlueprint): Promise<SiteBlueprint> {
    const cloned = deepClone(blueprint);
    if (!cloned.headers) {
      return cloned;
    }
    const decryptedHeaders: Record<string, string> = {};
    for (const [key, value] of Object.entries(cloned.headers)) {
      if (typeof value === 'string' && isEncryptedSecret(value)) {
        decryptedHeaders[key] = await secretCrypto.decryptSecret(value);
      } else {
        decryptedHeaders[key] = value;
      }
    }
    cloned.headers = decryptedHeaders;
    return cloned;
  }

  async function readSitesRaw(): Promise<SiteBlueprint[]> {
    const rawSites = await readJsonFile<SiteBlueprint[]>(sitesFile, []);
    return Promise.all(rawSites.map((site) => decryptBlueprintHeaders(site)));
  }

  async function writeSitesEncrypted(sites: SiteBlueprint[]): Promise<void> {
    const encrypted = await Promise.all(sites.map((site) => encryptBlueprintHeaders(site)));
    await atomicWriteJson(sitesFile, encrypted);
  }

  async function readRevisionsRaw(siteId: string): Promise<BlueprintRevision[]> {
    const rawRevisions = await readJsonFile<BlueprintRevision[]>(revisionFileFor(siteId), []);
    return Promise.all(
      rawRevisions.map(async (rev) => ({
        ...rev,
        blueprint: await decryptBlueprintHeaders(rev.blueprint),
      })),
    );
  }

  async function writeRevisionsEncrypted(
    siteId: string,
    revisions: BlueprintRevision[],
  ): Promise<void> {
    const encrypted = await Promise.all(
      revisions.map(async (rev) => ({
        ...rev,
        blueprint: await encryptBlueprintHeaders(rev.blueprint),
      })),
    );
    await atomicWriteJson(revisionFileFor(siteId), encrypted);
  }

  async function readEventsRaw(): Promise<HealEvent[]> {
    return readJsonFile<HealEvent[]>(eventsFile, []);
  }

  async function encryptSettingsForDisk(settings: AppSettings): Promise<AppSettings> {
    const disk = deepClone(settings);
    if (disk.llm.apiKey && disk.llm.apiKey.trim().length > 0) {
      disk.llm.apiKey = await secretCrypto.encryptSecret(disk.llm.apiKey.trim());
    }
    if (disk.webhook?.secret && disk.webhook.secret.trim().length > 0) {
      disk.webhook.secret = await secretCrypto.encryptSecret(disk.webhook.secret.trim());
    }
    for (const proxy of disk.proxies?.list ?? []) {
      if (proxy.username) proxy.username = await secretCrypto.encryptSecret(proxy.username);
      if (proxy.password) proxy.password = await secretCrypto.encryptSecret(proxy.password);
    }
    return disk;
  }

  async function readSettingsDecrypted(): Promise<{
    settings: AppSettings;
    hadLegacyPlaintext: boolean;
  }> {
    const stored = await readJsonFile<Partial<AppSettings>>(settingsFile, {});
    const merged: AppSettings = {
      ...deepClone(DEFAULT_SETTINGS),
      ...stored,
      llm: {
        ...deepClone(DEFAULT_SETTINGS.llm),
        ...(stored.llm ?? {}),
      },
      webhook: {
        ...deepClone(DEFAULT_WEBHOOK_CONFIG),
        ...(stored.webhook ?? {}),
      },
    };

    let hadLegacyPlaintext = false;

    if (merged.llm.apiKey && merged.llm.apiKey.trim().length > 0) {
      if (isEncryptedSecret(merged.llm.apiKey)) {
        merged.llm.apiKey = await secretCrypto.decryptSecret(merged.llm.apiKey);
      } else {
        hadLegacyPlaintext = true;
      }
    }

    if (merged.webhook?.secret && merged.webhook.secret.trim().length > 0) {
      if (isEncryptedSecret(merged.webhook.secret)) {
        merged.webhook.secret = await secretCrypto.decryptSecret(merged.webhook.secret);
      } else {
        hadLegacyPlaintext = true;
      }
    }

    for (const proxy of merged.proxies?.list ?? []) {
      for (const key of ['username', 'password'] as const) {
        const value = proxy[key];
        if (!value) continue;
        if (isEncryptedSecret(value)) proxy[key] = await secretCrypto.decryptSecret(value);
        else hadLegacyPlaintext = true;
      }
    }

    return { settings: merged, hadLegacyPlaintext };
  }

  async function saveRevisionInternal(
    siteId: string,
    blueprint: SiteBlueprint,
    meta: { reason: string; source: RevisionSource; healEventId?: string },
  ): Promise<BlueprintRevision> {
    const revisions = await readRevisionsRaw(siteId);
    const existing = revisions.find((r) => r.version === blueprint.version);
    if (existing) {
      return deepClone(existing);
    }
    const revision: BlueprintRevision = {
      id: `rev_${crypto.randomUUID().slice(0, 12)}`,
      siteId,
      version: blueprint.version,
      reason: meta.reason,
      source: meta.source,
      blueprint: deepClone(blueprint),
      createdAt: new Date().toISOString(),
      ...(meta.healEventId ? { healEventId: meta.healEventId } : {}),
    };
    revisions.push(revision);
    revisions.sort((a, b) => a.version - b.version);
    await writeRevisionsEncrypted(siteId, revisions);
    return deepClone(revision);
  }

  const nextVersion = (site: SiteBlueprint): Promise<number> =>
    withLock(`rev:${site.id}`, async () => {
      const revisions = await readRevisionsRaw(site.id);
      const next = Math.max(site.version, ...revisions.map(({ version }) => version)) + 1;
      const recorded = revisions.find(({ version }) => version === site.version);
      if (!recorded || recorded.blueprint.createdAt === site.createdAt) return next;
      const reason = 'Site before the next change';
      await saveRevisionInternal(site.id, { ...site, version: next }, { reason, source: 'discovery' });
      return next + 1;
    });

  const store: BlueprintStore = {
    dataDir: resolvedDir,

    async listSites(): Promise<SiteBlueprint[]> {
      const sites = await readSitesRaw();
      return sites
        .map((s) => deepClone(s))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    },

    async getSite(idOrSlug: string): Promise<SiteBlueprint | undefined> {
      const sites = await readSitesRaw();
      const found = sites.find((s) => s.id === idOrSlug || s.slug === idOrSlug);
      return found ? deepClone(found) : undefined;
    },

    async saveSite(
      blueprint: SiteBlueprint,
      options: SaveSiteOptions = {},
    ): Promise<SiteBlueprint> {
      return withLock('sites', async () => {
        const sites = await readSitesRaw();
        const now = new Date().toISOString();
        const replaced = sites.filter(
          ({ id, slug }) => id === blueprint.id || slug === blueprint.slug || id === options.replaces,
        );
        const saved: SiteBlueprint = {
          ...deepClone(blueprint),
          tools: keepChanges(deepClone(blueprint.tools), replaced.flatMap(({ tools }) => tools)),
          createdAt: blueprint.createdAt || now,
          updatedAt: now,
        };
        const idx = sites.findIndex((s) => s.id === saved.id);
        if (idx >= 0) {
          sites[idx] = saved;
        } else {
          sites.push(saved);
        }
        await writeSitesEncrypted(sites);

        const shouldCreateRevision = options.createRevision ?? true;
        if (shouldCreateRevision) {
          await withLock(`rev:${saved.id}`, async () => {
            await saveRevisionInternal(saved.id, saved, {
              reason: options.reason ?? (idx >= 0 ? 'Blueprint updated' : 'Initial discovery'),
              source: options.source ?? (idx >= 0 ? 'manual' : 'discovery'),
              healEventId: options.healEventId,
            });
          });
        }

        return deepClone(saved);
      });
    },

    async updateSiteToolAtomic(
      siteId: string,
      toolName: string,
      mutator: (
        latestBlueprint: SiteBlueprint,
        latestTool: ToolSpec | undefined,
      ) => UpdateSiteToolMutation | null,
    ): Promise<UpdateSiteToolResult | undefined> {
      return withLock('sites', async () => {
        const sites = await readSitesRaw();
        const idx = sites.findIndex((s) => s.id === siteId || s.slug === siteId);
        if (idx < 0) return undefined;

        const current = sites[idx];
        const toolIdx = current.tools.findIndex((t) => t.name === toolName);
        const latestTool = toolIdx >= 0 ? deepClone(current.tools[toolIdx]) : undefined;
        const mutation = mutator(deepClone(current), latestTool);
        if (!mutation || latestTool?.id !== mutation.tool.id) return undefined;

        const toVersion = await nextVersion(current);
        const fromVersion = toVersion - 1;
        const now = new Date().toISOString();
        const updated = deepClone(current);
        updated.tools[toolIdx] = deepClone({ ...mutation.tool, effect: current.tools[toolIdx].effect });

        if (mutation.capturedApis && mutation.capturedApis.length > 0) {
          const mergedApis = [...(updated.capturedApis ?? [])];
          const seen = new Set(mergedApis.map((ep) => `${ep.method} ${ep.url}`));
          let room = 30 - mergedApis.filter(({ source }) => !source).length;
          for (const ep of mutation.capturedApis) {
            if (room <= 0) break;
            const key = `${ep.method} ${ep.url}`;
            if (seen.has(key)) continue;
            seen.add(key);
            mergedApis.push(deepClone(ep));
            room -= 1;
          }
          updated.capturedApis = mergedApis;
        }

        updated.version = toVersion;
        if (mutation.status !== undefined) {
          updated.status = mutation.status;
        }
        if (mutation.lastHealedAt !== undefined) {
          updated.lastHealedAt = mutation.lastHealedAt;
        }
        if (mutation.lastCheckedAt !== undefined) {
          updated.lastCheckedAt = mutation.lastCheckedAt;
        }
        if (mutation.clearLastError) {
          delete updated.lastError;
        }
        updated.updatedAt = now;

        sites[idx] = updated;
        await writeSitesEncrypted(sites);

        await withLock(`rev:${updated.id}`, async () => {
          await saveRevisionInternal(updated.id, updated, {
            reason: mutation.reason,
            source: mutation.source,
            healEventId: mutation.healEventId,
          });
        });

        return {
          blueprint: deepClone(updated),
          fromVersion,
          toVersion,
        };
      });
    },

    async mutateSite(
      idOrSlug: string,
      mutator: (latest: SiteBlueprint) => SiteBlueprint | null,
      options: SaveSiteOptions,
    ): Promise<SiteBlueprint | undefined> {
      return withLock('sites', async () => {
        const sites = await readSitesRaw();
        const idx = sites.findIndex((s) => s.id === idOrSlug || s.slug === idOrSlug);
        if (idx < 0) return undefined;

        const current = sites[idx];
        const mutated = mutator(deepClone(current));
        if (!mutated) return undefined;

        const updated: SiteBlueprint = {
          ...deepClone(mutated),
          id: current.id,
          createdAt: current.createdAt,
          updatedAt: new Date().toISOString(),
          version: await nextVersion(current),
        };
        sites[idx] = updated;
        await writeSitesEncrypted(sites);

        if (options.createRevision ?? true) {
          await withLock(`rev:${updated.id}`, async () => {
            await saveRevisionInternal(updated.id, updated, {
              reason: options.reason ?? 'Blueprint updated',
              source: options.source ?? 'manual',
              healEventId: options.healEventId,
            });
          });
        }

        return deepClone(updated);
      });
    },

    async updateSiteStatus(
      siteId: string,
      patch: Partial<Pick<SiteBlueprint, 'status' | 'lastCheckedAt' | 'lastHealedAt' | 'lastError'>>,
    ): Promise<SiteBlueprint | undefined> {
      return withLock('sites', async () => {
        const sites = await readSitesRaw();
        const idx = sites.findIndex((s) => s.id === siteId || s.slug === siteId);
        if (idx < 0) return undefined;
        const updated: SiteBlueprint = {
          ...sites[idx],
          ...patch,
          updatedAt: new Date().toISOString(),
        };
        if (patch.lastError === undefined && 'lastError' in patch) {
          delete updated.lastError;
        }
        sites[idx] = updated;
        await writeSitesEncrypted(sites);
        return deepClone(updated);
      });
    },

    async markTool(siteId, toolId, needsLook) {
      await withLock('sites', async () => {
        const sites = await readSitesRaw();
        const site = sites.find(({ id }) => id === siteId);
        const tool = site?.tools.find(({ id }) => id === toolId);
        if (!site || !tool) return;
        tool.needsLook = needsLook;
        const marked = site.tools.find((each) => each.needsLook);
        site.status = marked ? 'degraded' : 'healthy';
        site.lastError = marked && `${marked.name}: ${marked.needsLook}`;
        site.lastCheckedAt = new Date().toISOString();
        site.updatedAt = site.lastCheckedAt;
        await writeSitesEncrypted(sites);
      });
    },

    async getReference(siteId, toolId) {
      return (await readReferences(siteId))[toolId];
    },

    async saveReference(siteId, toolId, reference) {
      await writeReference(siteId, toolId, (earlier) => ({
        ...reference,
        ...(earlier?.accepted ? { accepted: earlier.accepted } : {}),
      }));
    },

    async acceptDoubt(siteId, toolId, doubt) {
      await writeReference(siteId, toolId, (earlier = { recipe: '', learnedAt: '', count: 0, rows: [] }) => ({
        ...earlier,
        accepted: [...new Set([...(earlier.accepted ?? []), doubt])].slice(-MOST_ACCEPTED),
      }));
    },

    async deleteSite(siteId: string): Promise<boolean> {
      return withLock('sites', async () => {
        const sites = await readSitesRaw();
        const idx = sites.findIndex((s) => s.id === siteId || s.slug === siteId);
        if (idx < 0) return false;
        const [removed] = sites.splice(idx, 1);
        await writeSitesEncrypted(sites);

        for (const file of [revisionFileFor(removed.id), referenceFileFor(removed.id)]) {
          await fsp.rm(file, { force: true }).catch(() => undefined);
        }
        return true;
      });
    },

    async listRevisions(siteId: string): Promise<BlueprintRevision[]> {
      const revisions = await readRevisionsRaw(siteId);
      return revisions.map((r) => deepClone(r)).sort((a, b) => a.version - b.version);
    },

    async getRevision(siteId: string, version: number): Promise<BlueprintRevision | undefined> {
      const revisions = await readRevisionsRaw(siteId);
      const found = revisions.find((r) => r.version === version);
      return found ? deepClone(found) : undefined;
    },

    async saveRevision(
      siteId: string,
      blueprint: SiteBlueprint,
      meta: { reason: string; source: RevisionSource; healEventId?: string },
    ): Promise<BlueprintRevision> {
      return withLock(`rev:${siteId}`, async () => {
        return saveRevisionInternal(siteId, blueprint, meta);
      });
    },

    async rollbackSite(
      siteId: string,
      targetVersion: number,
      reason?: string,
    ): Promise<{ blueprint: SiteBlueprint; revision: BlueprintRevision } | undefined> {
      return withLock('sites', async () => {
        const sites = await readSitesRaw();
        const idx = sites.findIndex((s) => s.id === siteId || s.slug === siteId);
        if (idx < 0) return undefined;
        const current = sites[idx];
        const revisions = await readRevisionsRaw(current.id);
        const target = revisions.find((r) => r.version === targetVersion);
        if (!target) return undefined;

        const now = new Date().toISOString();
        const restored: SiteBlueprint = {
          ...deepClone(target.blueprint),
          id: current.id,
          agentGrowth: current.agentGrowth,
          published: current.published,
          tools: keepChanges(target.blueprint.tools, current.tools),
          version: await nextVersion(current),
          updatedAt: now,
        };
        sites[idx] = restored;
        await writeSitesEncrypted(sites);

        const revision = await withLock(`rev:${current.id}`, async () =>
          saveRevisionInternal(current.id, restored, {
            reason: reason ?? `Rolled back to revision v${targetVersion}`,
            source: 'rollback',
          }),
        );

        return {
          blueprint: deepClone(restored),
          revision,
        };
      });
    },

    async appendHealEvent(event: HealEvent): Promise<HealEvent> {
      return withLock('heal-events', async () => {
        const events = await readEventsRaw();
        const record = deepClone(event);
        events.push(record);
        const bounded =
          events.length > MAX_HEAL_EVENTS
            ? events.slice(events.length - MAX_HEAL_EVENTS)
            : events;
        await atomicWriteJson(eventsFile, bounded);
        return deepClone(record);
      });
    },

    async updateHealEvent(
      eventId: string,
      patch: Partial<HealEvent>,
    ): Promise<HealEvent | undefined> {
      return withLock('heal-events', async () => {
        const events = await readEventsRaw();
        const idx = events.findIndex((e) => e.id === eventId);
        if (idx < 0) return undefined;
        const next: HealEvent = {
          ...deepClone(events[idx]),
          ...deepClone(patch),
          id: events[idx].id,
        };
        if ('proposedTool' in patch && patch.proposedTool === undefined) {
          delete next.proposedTool;
        }
        if ('toVersion' in patch && patch.toVersion === undefined) {
          delete next.toVersion;
        }
        if ('resolvedAt' in patch && patch.resolvedAt === undefined) {
          delete next.resolvedAt;
        }
        events[idx] = next;
        await atomicWriteJson(eventsFile, events);
        return deepClone(next);
      });
    },

    async approvePendingHeal(
      siteIdOrSlug: string,
      eventId: string,
    ): Promise<{ site: SiteBlueprint; healEvent: HealEvent }> {
      const site = await store.getSite(siteIdOrSlug);
      if (!site) {
        throw new StoreHttpError(404, `Site "${siteIdOrSlug}" not found`);
      }

      return withLock('heal-events', async () => {
        const events = await readEventsRaw();
        const idx = events.findIndex((e) => e.id === eventId);
        if (idx < 0) {
          throw new StoreHttpError(404, `Heal event "${eventId}" not found`);
        }
        const existing = events[idx];
        if (existing.siteId !== site.id) {
          throw new StoreHttpError(
            404,
            `Heal event "${eventId}" does not belong to site "${siteIdOrSlug}"`,
          );
        }
        if (existing.status !== 'pending') {
          throw new StoreHttpError(
            409,
            `Heal event "${eventId}" is not pending (status: "${existing.status}")`,
          );
        }
        if (!existing.proposedTool) {
          throw new StoreHttpError(
            409,
            `Heal event "${eventId}" does not contain a proposed tool recipe`,
          );
        }

        const { proposedTool: proposed, toolName } = existing;
        const recorded = (await readRevisionsRaw(site.id))
          .filter(({ version }) => version <= existing.fromVersion)
          .at(-1);
        const base =
          existing.baseTool ??
          recorded?.blueprint.tools.find(({ id, name }) => id === proposed.id && name === toolName);
        if (!base) {
          throw new StoreHttpError(
            409,
            `This repair of "${toolName}" cannot be applied, because the version it was made for is no longer on record. Reject it, and the next run that needs a repair proposes a new one`,
          );
        }

        const now = new Date().toISOString();
        const source: RevisionSource =
          existing.winningTier === 1
            ? 'heal_tier1'
            : existing.winningTier === 2
              ? 'heal_tier2'
              : existing.winningTier === 3
                ? 'heal_tier3'
                : 'manual';

        const repair = {
          base,
          repaired: { ...proposed, lastVerifiedAt: now },
          diffs: existing.diffs,
        };
        const saved = await saveRepair(store, site.id, repair, () => ({
          status: 'healed',
          lastHealedAt: now,
          lastCheckedAt: now,
          clearLastError: true,
          reason: `Approved pending heal for "${existing.toolName}" (${existing.id})`,
          source,
          healEventId: existing.id,
        }));
        if (saved === 'removed') {
          throw new StoreHttpError(404, `Tool "${toolName}" no longer exists`);
        }
        if (saved === 'changed') {
          throw new StoreHttpError(
            409,
            `"${toolName}" was changed after this repair was proposed, so the repair was not applied and the tool stays as it is. Reject it, and the next run that needs a repair proposes a new one`,
          );
        }

        toolResponseCache.invalidateSite(site.id);

        const updatedEvent: HealEvent = {
          ...deepClone(existing),
          status: 'healed',
          toVersion: saved.toVersion,
          diffs: saved.diffs,
          canaryNotes: [...(existing.canaryNotes ?? []), ...saved.notes],
          resolvedAt: now,
        };
        delete updatedEvent.proposedTool;
        delete updatedEvent.baseTool;
        events[idx] = updatedEvent;
        await atomicWriteJson(eventsFile, events);

        return {
          site: saved.blueprint,
          healEvent: deepClone(updatedEvent),
        };
      });
    },

    async rejectPendingHeal(siteIdOrSlug: string, eventId: string): Promise<HealEvent> {
      const site = await store.getSite(siteIdOrSlug);
      if (!site) {
        throw new StoreHttpError(404, `Site "${siteIdOrSlug}" not found`);
      }

      return withLock('heal-events', async () => {
        const events = await readEventsRaw();
        const idx = events.findIndex((e) => e.id === eventId);
        if (idx < 0) {
          throw new StoreHttpError(404, `Heal event "${eventId}" not found`);
        }
        const existing = events[idx];
        if (existing.siteId !== site.id) {
          throw new StoreHttpError(
            404,
            `Heal event "${eventId}" does not belong to site "${siteIdOrSlug}"`,
          );
        }
        if (existing.status !== 'pending') {
          throw new StoreHttpError(
            409,
            `Heal event "${eventId}" is not pending (status: "${existing.status}")`,
          );
        }

        const now = new Date().toISOString();
        const updatedEvent: HealEvent = {
          ...deepClone(existing),
          status: 'rejected',
          resolvedAt: now,
        };
        delete updatedEvent.proposedTool;
        delete updatedEvent.baseTool;
        events[idx] = updatedEvent;
        await atomicWriteJson(eventsFile, events);
        return deepClone(updatedEvent);
      });
    },

    async listHealEvents(filter: ListHealEventsFilter = {}): Promise<HealEvent[]> {
      let events = await readEventsRaw();
      if (filter.siteId) {
        events = events.filter((e) => e.siteId === filter.siteId);
      }
      if (filter.toolName) {
        events = events.filter((e) => e.toolName === filter.toolName);
      }
      if (filter.status) {
        events = events.filter((e) => e.status === filter.status);
      }
      events.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
      if (filter.limit !== undefined && filter.limit >= 0) {
        events = events.slice(0, filter.limit);
      }
      return events.map((e) => deepClone(e));
    },

    async getHealEvent(eventId: string): Promise<HealEvent | undefined> {
      const events = await readEventsRaw();
      const found = events.find((e) => e.id === eventId);
      return found ? deepClone(found) : undefined;
    },

    async getSettings(): Promise<AppSettings> {
      const { settings, hadLegacyPlaintext } = await readSettingsDecrypted();
      if (hadLegacyPlaintext) {
        try {
          await withLock('settings', async () => {
            const latest = await readSettingsDecrypted();
            if (latest.hadLegacyPlaintext) {
              const encrypted = await encryptSettingsForDisk(latest.settings);
              await atomicWriteJson(settingsFile, encrypted);
            }
          });
        } catch {
          void 0;
        }
      }
      return settings;
    },

    async getPublicSettings(): Promise<PublicAppSettings> {
      const full = await this.getSettings();
      return maskSettings(full);
    },

    async updateSettings(patch: UpdateSettingsPatch): Promise<AppSettings> {
      return withLock('settings', async () => {
        const { settings: current } = await readSettingsDecrypted();
        const nextLlm: LlmProviderConfig = {
          ...current.llm,
          ...(patch.llm ?? {}),
        };
        if (patch.llm && 'apiKey' in patch.llm) {
          if (!patch.llm.apiKey || patch.llm.apiKey.trim() === '') {
            delete nextLlm.apiKey;
          } else {
            nextLlm.apiKey = patch.llm.apiKey.trim();
          }
        }
        if (patch.llm) {
          const providerChanged =
            patch.llm.provider !== undefined && patch.llm.provider !== current.llm.provider;
          if ('baseUrl' in patch.llm) {
            if (!patch.llm.baseUrl || patch.llm.baseUrl.trim() === '') {
              delete nextLlm.baseUrl;
            } else {
              nextLlm.baseUrl = patch.llm.baseUrl.trim();
            }
          } else if (providerChanged) {
            delete nextLlm.baseUrl;
          }
        }

        const currentWebhook: WebhookConfig = {
          ...deepClone(DEFAULT_WEBHOOK_CONFIG),
          ...(current.webhook ?? {}),
        };
        const nextWebhook: WebhookConfig = {
          ...currentWebhook,
          ...(patch.webhook ?? {}),
        };
        if (patch.webhook && 'secret' in patch.webhook) {
          const incomingSecret = patch.webhook.secret;
          if (incomingSecret === undefined || incomingSecret.trim() === '') {
            delete nextWebhook.secret;
          } else {
            const trimmedSecret = incomingSecret.trim();
            const currentMasked = maskApiKey(currentWebhook.secret);
            if (trimmedSecret === currentMasked || trimmedSecret === '***') {
              if (currentWebhook.secret) {
                nextWebhook.secret = currentWebhook.secret;
              } else {
                delete nextWebhook.secret;
              }
            } else {
              nextWebhook.secret = trimmedSecret;
            }
          }
        }
        if (patch.webhook && 'url' in patch.webhook) {
          if (!patch.webhook.url || patch.webhook.url.trim() === '') {
            delete nextWebhook.url;
          } else {
            nextWebhook.url = patch.webhook.url.trim();
          }
        }

        const updated: AppSettings = {
          ...current,
          ...(patch.watchdogIntervalSeconds !== undefined
            ? { watchdogIntervalSeconds: patch.watchdogIntervalSeconds }
            : {}),
          ...(patch.watchdogEnabled !== undefined
            ? { watchdogEnabled: patch.watchdogEnabled }
            : {}),
          ...(patch.allowLocalhost !== undefined
            ? { allowLocalhost: patch.allowLocalhost }
            : {}),
          ...(patch.defaultTimeoutMs !== undefined
            ? { defaultTimeoutMs: patch.defaultTimeoutMs }
            : {}),
          ...(patch.maxRetries !== undefined ? { maxRetries: patch.maxRetries } : {}),
          ...(patch.respectRobots !== undefined ? { respectRobots: patch.respectRobots } : {}),
          ...(patch.answerInAiApp !== undefined ? { answerInAiApp: patch.answerInAiApp } : {}),
          llm: nextLlm,
          webhook: nextWebhook,
          updatedAt: new Date().toISOString(),
        };
        const encryptedForDisk = await encryptSettingsForDisk(updated);
        await atomicWriteJson(settingsFile, encryptedForDisk);
        return deepClone(updated);
      });
    },

    async updateProxies(change: (current: ProxySettings) => ProxySettings): Promise<ProxySettings> {
      return withLock('settings', async () => {
        const { settings } = await readSettingsDecrypted();
        const proxies = change(settings.proxies ?? NO_PROXIES);
        const updatedAt = new Date().toISOString();
        await atomicWriteJson(settingsFile, await encryptSettingsForDisk({ ...settings, proxies, updatedAt }));
        return proxies;
      });
    },
  };

  return store;
}

export const blueprintStore: BlueprintStore = createBlueprintStore();

export function updateHealEvent(
  eventId: string,
  patch: Partial<HealEvent>,
): Promise<HealEvent | undefined> {
  return blueprintStore.updateHealEvent(eventId, patch);
}

export function approvePendingHeal(
  siteIdOrSlug: string,
  eventId: string,
): Promise<{ site: SiteBlueprint; healEvent: HealEvent }> {
  return blueprintStore.approvePendingHeal(siteIdOrSlug, eventId);
}

export function rejectPendingHeal(siteIdOrSlug: string, eventId: string): Promise<HealEvent> {
  return blueprintStore.rejectPendingHeal(siteIdOrSlug, eventId);
}
