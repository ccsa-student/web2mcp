import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type {
  AppSettings,
  BlueprintRevision,
  HealEvent,
  LlmProviderConfig,
  PublicAppSettings,
  RevisionSource,
  SiteBlueprint,
} from '../../shared/types.js';

export interface SaveSiteOptions {
  reason?: string;
  source?: RevisionSource;
  healEventId?: string;
  createRevision?: boolean;
}

export interface ListHealEventsFilter {
  siteId?: string;
  toolName?: string;
  status?: HealEvent['status'];
  limit?: number;
}

export interface UpdateSettingsPatch {
  llm?: Partial<LlmProviderConfig>;
  watchdogIntervalSeconds?: number;
  watchdogEnabled?: boolean;
  allowLocalhost?: boolean;
  defaultTimeoutMs?: number;
  maxRetries?: number;
}

export interface BlueprintStore {
  readonly dataDir: string;
  listSites(): Promise<SiteBlueprint[]>;
  getSite(idOrSlug: string): Promise<SiteBlueprint | undefined>;
  saveSite(blueprint: SiteBlueprint, options?: SaveSiteOptions): Promise<SiteBlueprint>;
  updateSiteStatus(
    siteId: string,
    patch: Partial<Pick<SiteBlueprint, 'status' | 'lastCheckedAt' | 'lastHealedAt' | 'lastError'>>,
  ): Promise<SiteBlueprint | undefined>;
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
  listHealEvents(filter?: ListHealEventsFilter): Promise<HealEvent[]>;
  getHealEvent(eventId: string): Promise<HealEvent | undefined>;
  getSettings(): Promise<AppSettings>;
  getPublicSettings(): Promise<PublicAppSettings>;
  updateSettings(patch: UpdateSettingsPatch): Promise<AppSettings>;
}

const DEFAULT_SETTINGS: AppSettings = {
  llm: {
    provider: 'none',
    enabled: false,
    timeoutMs: 20000,
  },
  watchdogIntervalSeconds: 60,
  watchdogEnabled: false,
  allowLocalhost: true,
  defaultTimeoutMs: 12000,
  maxRetries: 2,
  updatedAt: new Date(0).toISOString(),
};

function deepClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function maskApiKey(apiKey?: string): string | undefined {
  if (!apiKey || apiKey.trim().length === 0) return undefined;
  const trimmed = apiKey.trim();
  if (trimmed.length <= 6) {
    return '***';
  }
  return `${trimmed.slice(0, 3)}***${trimmed.slice(-3)}`;
}

export function maskSettings(settings: AppSettings): PublicAppSettings {
  const { apiKey, ...restLlm } = settings.llm;
  const hasApiKey = Boolean(apiKey && apiKey.trim().length > 0);
  return {
    ...settings,
    llm: {
      ...restLlm,
      hasApiKey,
      ...(hasApiKey ? { apiKeyMasked: maskApiKey(apiKey) } : {}),
    },
  };
}

async function ensureDir(dirPath: string): Promise<void> {
  await fsp.mkdir(dirPath, { recursive: true });
}

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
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

  // Cleanup temp file on failure
  try {
    if (fs.existsSync(tmpPath)) {
      await fsp.unlink(tmpPath);
    }
  } catch {
    // ignore cleanup error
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
  dataDir: string = path.resolve(process.cwd(), 'data'),
): BlueprintStore {
  const resolvedDir = path.resolve(dataDir);
  const sitesFile = path.join(resolvedDir, 'sites.json');
  const revisionsDir = path.join(resolvedDir, 'revisions');
  const eventsFile = path.join(resolvedDir, 'heal-events.json');
  const settingsFile = path.join(resolvedDir, 'settings.json');

  // Simple in-process lock queue per key to avoid concurrent read-modify-write races
  const locks = new Map<string, Promise<unknown>>();
  function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = locks.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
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

  async function readSitesRaw(): Promise<SiteBlueprint[]> {
    return readJsonFile<SiteBlueprint[]>(sitesFile, []);
  }

  async function readRevisionsRaw(siteId: string): Promise<BlueprintRevision[]> {
    return readJsonFile<BlueprintRevision[]>(revisionFileFor(siteId), []);
  }

  async function readEventsRaw(): Promise<HealEvent[]> {
    return readJsonFile<HealEvent[]>(eventsFile, []);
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
    await atomicWriteJson(revisionFileFor(siteId), revisions);
    return deepClone(revision);
  }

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
        const saved: SiteBlueprint = {
          ...deepClone(blueprint),
          createdAt: blueprint.createdAt || now,
          updatedAt: now,
        };
        const idx = sites.findIndex((s) => s.id === saved.id);
        if (idx >= 0) {
          sites[idx] = saved;
        } else {
          sites.push(saved);
        }
        await atomicWriteJson(sitesFile, sites);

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
        await atomicWriteJson(sitesFile, sites);
        return deepClone(updated);
      });
    },

    async deleteSite(siteId: string): Promise<boolean> {
      return withLock('sites', async () => {
        const sites = await readSitesRaw();
        const idx = sites.findIndex((s) => s.id === siteId || s.slug === siteId);
        if (idx < 0) return false;
        const [removed] = sites.splice(idx, 1);
        await atomicWriteJson(sitesFile, sites);

        const revPath = revisionFileFor(removed.id);
        try {
          if (fs.existsSync(revPath)) {
            await fsp.unlink(revPath);
          }
        } catch {
          // ignore if missing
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

        const maxVersion = revisions.reduce(
          (max, rev) => (rev.version > max ? rev.version : max),
          current.version,
        );
        const now = new Date().toISOString();
        const restored: SiteBlueprint = {
          ...deepClone(target.blueprint),
          id: current.id,
          version: maxVersion + 1,
          updatedAt: now,
        };
        sites[idx] = restored;
        await atomicWriteJson(sitesFile, sites);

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
      return withLock('events', async () => {
        const events = await readEventsRaw();
        const record = deepClone(event);
        events.push(record);
        await atomicWriteJson(eventsFile, events);
        return deepClone(record);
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
      // Return newest first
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
      const stored = await readJsonFile<Partial<AppSettings>>(settingsFile, {});
      return {
        ...deepClone(DEFAULT_SETTINGS),
        ...stored,
        llm: {
          ...deepClone(DEFAULT_SETTINGS.llm),
          ...(stored.llm ?? {}),
        },
      };
    },

    async getPublicSettings(): Promise<PublicAppSettings> {
      const full = await this.getSettings();
      return maskSettings(full);
    },

    async updateSettings(patch: UpdateSettingsPatch): Promise<AppSettings> {
      return withLock('settings', async () => {
        const current = await this.getSettings();
        const nextLlm: LlmProviderConfig = {
          ...current.llm,
          ...(patch.llm ?? {}),
        };
        // If caller explicitly passed empty string for apiKey, clear it; if omitted, keep existing
        if (patch.llm && 'apiKey' in patch.llm) {
          if (!patch.llm.apiKey || patch.llm.apiKey.trim() === '') {
            delete nextLlm.apiKey;
          } else {
            nextLlm.apiKey = patch.llm.apiKey.trim();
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
          llm: nextLlm,
          updatedAt: new Date().toISOString(),
        };
        await atomicWriteJson(settingsFile, updated);
        return deepClone(updated);
      });
    },
  };

  return store;
}

export const blueprintStore: BlueprintStore = createBlueprintStore();
