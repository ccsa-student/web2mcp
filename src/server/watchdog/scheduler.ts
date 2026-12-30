import crypto from 'node:crypto';
import type {
  HealthCheckResult,
  SiteBlueprint,
  SiteStatus,
  ToolHealthSummary,
} from '../../shared/types.js';
import type { BlueprintStore } from '../store/blueprintStore.js';
import type { McpNotificationHub, McpToolExecutor } from '../mcp/mcpServerFactory.js';
import type { StudioEventBus } from '../routes/eventBus.js';
import { sendDriftWebhook } from './webhookNotifier.js';

export interface WatchdogStatus {
  enabled: boolean;
  running: boolean;
  intervalSeconds: number;
  lastRunAt?: string;
  nextRunAt?: string;
  lastResults: HealthCheckResult[];
}

export interface WatchdogSchedulerOptions {
  store: BlueprintStore;
  executeToolFn: McpToolExecutor;
  allowLocalhost?: boolean;
  notificationHub?: McpNotificationHub;
  eventBus?: StudioEventBus;
  webhookAllowLocalhost?: boolean;
  webhookFetchImpl?: typeof fetch;
  onCheckComplete?: (results: HealthCheckResult[]) => void;
}

export interface WatchdogScheduler {
  start(): Promise<void>;
  stop(): void;
  refreshSchedule(): Promise<void>;
  runCheckNow(slugOrId?: string): Promise<HealthCheckResult[]>;
  checkSite(site: SiteBlueprint): Promise<HealthCheckResult>;
  getWatchdogStatus(): Promise<WatchdogStatus>;
}

function isTransientErrorMessage(message?: string): boolean {
  if (!message) return false;
  return /\b(?:HTTP\s*(?:429|5\d{2})|500|502|503|504|429|timeout|timed out|abort(?:ed)?|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|socket hang up|network|fetch failed)\b/i.test(
    message,
  );
}

function isTransientFailure(result: {
  errorKind?: string;
  validation?: { failureKind?: string };
  error?: string;
}): boolean {
  if (
    result.errorKind === 'transient_http' ||
    result.validation?.failureKind === 'transient_http'
  ) {
    return true;
  }
  if (
    result.errorKind === 'dom_drift' ||
    result.errorKind === 'validation_failed' ||
    result.errorKind === 'invalid_input' ||
    result.errorKind === 'not_found'
  ) {
    return false;
  }
  return isTransientErrorMessage(result.error);
}

function canonicalizeForHash(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeForHash(item));
  }
  if (value && typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(rec).sort()) {
      sorted[key] = canonicalizeForHash(rec[key]);
    }
    return sorted;
  }
  return value;
}

function hashExtractedData(data: unknown): string {
  const canonical = JSON.stringify(canonicalizeForHash(data)) ?? 'null';
  return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

export function createWatchdogScheduler(options: WatchdogSchedulerOptions): WatchdogScheduler {
  let timer: NodeJS.Timeout | undefined;
  let running = false;
  let enabled = false;
  let intervalSeconds = 60;
  let lastRunAt: string | undefined;
  let nextRunAt: string | undefined;
  let lastResults: HealthCheckResult[] = [];
  let stopped = true;
  const transientFailureCounts = new Map<string, number>();
  const lastContentHashByTool = new Map<string, string>();

  function clearTimer(): void {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    nextRunAt = undefined;
  }

  function scheduleNext(seconds: number): void {
    clearTimer();
    if (stopped || !enabled) return;
    const ms = Math.max(5, seconds) * 1000;
    nextRunAt = new Date(Date.now() + ms).toISOString();
    timer = setTimeout(() => {
      void (async () => {
        try {
          await runCheckNow();
        } catch (err) {
          console.error('[watchdog] scheduled check failed:', err);
        } finally {
          await refreshSchedule();
        }
      })();
    }, ms);
    timer.unref?.();
  }

  async function checkSite(site: SiteBlueprint): Promise<HealthCheckResult> {
    const startedAt = Date.now();
    const checkedAt = new Date().toISOString();
    const previousStatus: SiteStatus = site.status === 'discovering' ? 'healthy' : site.status;
    const toolResults: ToolHealthSummary[] = [];
    let healedAny = false;
    let pendingHealAny = false;
    let anyTransientFailure = false;
    let anyNonTransientFailure = false;
    let anyAuthExpired = false;
    let currentSite = site;

    for (const tool of site.tools) {
      const defaultParams: Record<string, unknown> = {};
      let missingRequired = false;
      for (const param of tool.params) {
        if (param.defaultValue !== undefined) {
          defaultParams[param.name] = param.defaultValue;
        } else if (param.required) {
          missingRequired = true;
        }
      }
      if (missingRequired) {
        continue;
      }

      try {
        const result = await options.executeToolFn(currentSite, tool.name, defaultParams, {
          autoHeal: true,
          skipCache: true,
          allowLocalhost: options.allowLocalhost ?? currentSite.allowLocalhost,
        });
        if (result.ok) {
          const toolKey = `${currentSite.id}::${tool.name}`;
          const nextHash = hashExtractedData(result.data);
          const prevHash = lastContentHashByTool.get(toolKey);
          lastContentHashByTool.set(toolKey, nextHash);
          if (prevHash !== undefined && prevHash !== nextHash) {
            options.eventBus?.emit({
              id: crypto.randomUUID(),
              type: 'content_changed',
              siteSlug: currentSite.slug,
              siteId: currentSite.id,
              toolName: tool.name,
              timestamp: checkedAt,
              summary: `Content changed in "${tool.name}" on ${currentSite.name} (${result.itemCount} items)`,
              data: {
                itemCount: result.itemCount,
                contentHash: nextHash,
              },
            });
          }
        }
        if (result.healed) {
          healedAny = true;
          options.eventBus?.emit({
            id: crypto.randomUUID(),
            type: 'heal_event',
            siteSlug: currentSite.slug,
            siteId: currentSite.id,
            toolName: tool.name,
            timestamp: result.healEvent?.timestamp ?? checkedAt,
            summary: `Auto-healed "${tool.name}" on ${currentSite.name}${result.healEvent?.toVersion ? ` to v${result.healEvent.toVersion}` : ''}`,
            data: {
              status: result.healEvent?.status ?? 'healed',
              ...(result.healEvent
                ? {
                    healEventId: result.healEvent.id,
                    winningTier: result.healEvent.winningTier,
                    fromVersion: result.healEvent.fromVersion,
                    toVersion: result.healEvent.toVersion,
                  }
                : {}),
            },
          });
        }
        if (result.pendingHealEvent) {
          pendingHealAny = true;
          options.eventBus?.emit({
            id: crypto.randomUUID(),
            type: 'pending_heal',
            siteSlug: currentSite.slug,
            siteId: currentSite.id,
            toolName: tool.name,
            timestamp: result.pendingHealEvent.timestamp,
            summary: `Heal proposal queued for "${tool.name}" on ${currentSite.name}`,
            data: {
              status: result.pendingHealEvent.status,
              healEventId: result.pendingHealEvent.id,
              fromVersion: result.pendingHealEvent.fromVersion,
            },
          });
        }
        if (!result.ok) {
          if (result.errorKind === 'auth_expired') {
            anyAuthExpired = true;
            anyNonTransientFailure = true;
            options.eventBus?.emit({
              id: crypto.randomUUID(),
              type: 'auth_expired',
              siteSlug: currentSite.slug,
              siteId: currentSite.id,
              toolName: tool.name,
              timestamp: checkedAt,
              summary: result.error ?? `Session expired for ${currentSite.name}`,
              data: { errorKind: 'auth_expired' },
            });
          } else if (isTransientFailure(result)) {
            anyTransientFailure = true;
          } else {
            anyNonTransientFailure = true;
          }
        }
        toolResults.push({
          toolName: tool.name,
          ok: result.ok,
          healed: result.healed,
          itemCount: result.itemCount,
          ...(result.error ? { error: result.error } : {}),
          ...(result.healEvent ? { healEventId: result.healEvent.id } : {}),
        });
        const refreshed = await options.store.getSite(currentSite.id);
        if (refreshed) {
          currentSite = refreshed;
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (isTransientErrorMessage(message)) {
          anyTransientFailure = true;
        } else {
          anyNonTransientFailure = true;
        }
        toolResults.push({
          toolName: tool.name,
          ok: false,
          healed: false,
          itemCount: 0,
          error: message,
        });
      }
    }

    const total = toolResults.length;
    const passed = toolResults.filter((t) => t.ok).length;
    let status: SiteStatus;
    if (total === 0) {
      status = previousStatus;
    } else if (passed === total) {
      transientFailureCounts.set(site.id, 0);
      status = healedAny ? 'healed' : 'healthy';
    } else if (anyTransientFailure && !anyNonTransientFailure) {
      const nextCount = (transientFailureCounts.get(site.id) ?? 0) + 1;
      transientFailureCounts.set(site.id, nextCount);
      status = nextCount >= 2 ? 'degraded' : previousStatus;
    } else {
      transientFailureCounts.set(site.id, 0);
      status = passed > 0 ? 'degraded' : 'broken';
    }

    const firstError = toolResults.find((t) => !t.ok && t.error)?.error;
    const errors = toolResults
      .filter((t) => !t.ok && t.error)
      .map((t) => `${t.toolName}: ${t.error}`);
    const updated = await options.store.updateSiteStatus(currentSite.id, {
      status,
      lastCheckedAt: checkedAt,
      ...(healedAny ? { lastHealedAt: checkedAt } : {}),
      ...(firstError ? { lastError: firstError } : { lastError: undefined }),
    });

    if (healedAny || status !== previousStatus) {
      await options.notificationHub?.notifySiteUpdated(currentSite.slug);
    }

    options.eventBus?.emit({
      id: crypto.randomUUID(),
      type: 'watchdog_result',
      siteSlug: currentSite.slug,
      siteId: currentSite.id,
      timestamp: checkedAt,
      summary: `Watchdog checked ${currentSite.name}: ${status} (${passed}/${total} ok${healedAny ? ', healed' : ''}${pendingHealAny ? ', proposal queued' : ''})`,
      data: {
        status,
        healedAny,
        pendingHealAny,
        passed,
        total,
        blueprintVersion: updated?.version ?? currentSite.version,
        ...(firstError ? { error: firstError } : {}),
      },
    });

    const settings = await options.store.getSettings();
    const webhook = settings.webhook;
    if (webhook?.enabled && webhook.url) {
      const webhookOpts = {
        allowLocalhost: options.webhookAllowLocalhost,
        fetchImpl: options.webhookFetchImpl,
      };
      const basePayload = {
        timestamp: checkedAt,
        siteId: currentSite.id,
        siteName: currentSite.name,
        siteSlug: currentSite.slug,
        status,
        blueprintVersion: updated?.version ?? currentSite.version,
        healedAny,
      };
      if (anyAuthExpired && (webhook.notifyOnAuthExpired ?? true)) {
        await sendDriftWebhook(
          webhook,
          {
            ...basePayload,
            event: 'auth_expired',
            message: firstError ?? 'Session expired — re-authenticate via web2mcp login',
            errors,
          },
          webhookOpts,
        );
      }
      if (healedAny && (webhook.notifyOnHeal ?? true)) {
        await sendDriftWebhook(
          webhook,
          {
            ...basePayload,
            event: 'healed',
            message: `Auto-healed ${currentSite.name} to blueprint v${updated?.version ?? currentSite.version}`,
          },
          webhookOpts,
        );
      }
      if (!anyAuthExpired && (status === 'broken' || status === 'degraded') && (webhook.notifyOnFailure ?? true)) {
        await sendDriftWebhook(
          webhook,
          {
            ...basePayload,
            event: 'failure',
            message: firstError ?? `Site health check reported status "${status}"`,
            errors,
          },
          webhookOpts,
        );
      }
    }

    return {
      siteId: currentSite.id,
      siteName: currentSite.name,
      status,
      checkedAt,
      durationMs: Date.now() - startedAt,
      blueprintVersion: updated?.version ?? currentSite.version,
      healedAny,
      toolResults,
    };
  }

  async function runCheckNow(slugOrId?: string): Promise<HealthCheckResult[]> {
    if (running && !slugOrId) {
      return lastResults;
    }

    running = true;
    try {
      const sites = slugOrId
        ? (() => [] as SiteBlueprint[])()
        : await options.store.listSites();

      const targets = slugOrId
        ? await (async () => {
            const single = await options.store.getSite(slugOrId);
            return single ? [single] : [];
          })()
        : sites;

      const results: HealthCheckResult[] = [];
      for (const site of targets) {
        const res = await checkSite(site);
        results.push(res);
      }

      lastRunAt = new Date().toISOString();
      if (!slugOrId) {
        lastResults = results;
      } else if (results.length > 0) {
        const updatedMap = new Map(lastResults.map((r) => [r.siteId, r]));
        for (const r of results) {
          updatedMap.set(r.siteId, r);
        }
        lastResults = Array.from(updatedMap.values());
      }

      options.onCheckComplete?.(results);
      return results;
    } finally {
      running = false;
    }
  }

  async function refreshSchedule(): Promise<void> {
    const settings = await options.store.getSettings();
    enabled = settings.watchdogEnabled;
    intervalSeconds = settings.watchdogIntervalSeconds;
    if (!stopped && enabled) {
      scheduleNext(intervalSeconds);
    } else {
      clearTimer();
    }
  }

  async function start(): Promise<void> {
    stopped = false;
    await refreshSchedule();
  }

  function stop(): void {
    stopped = true;
    clearTimer();
  }

  async function getWatchdogStatus(): Promise<WatchdogStatus> {
    const settings = await options.store.getSettings();
    return {
      enabled: settings.watchdogEnabled,
      running,
      intervalSeconds: settings.watchdogIntervalSeconds,
      ...(lastRunAt ? { lastRunAt } : {}),
      ...(nextRunAt ? { nextRunAt } : {}),
      lastResults,
    };
  }

  return {
    start,
    stop,
    refreshSchedule,
    runCheckNow,
    checkSite,
    getWatchdogStatus,
  };
}
