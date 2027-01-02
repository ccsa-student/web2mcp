import crypto from 'node:crypto';
import { effectOf } from '../../shared/requests.js';
import { liveTools } from '../../shared/siteTree.js';
import type {
  ExecutionResult,
  HealthCheckResult,
  SiteBlueprint,
  SiteStatus,
  ToolHealthSummary,
  ToolSpec,
} from '../../shared/types.js';
import { UnsafeUrlError } from '../discovery/fetcher.js';
import { isActionLink, isChangingLink, paramsForSample } from '../growth/linkPatterns.js';
import { canTestSearch } from '../healing/emptySearch.js';
import { NOT_SURE } from '../healing/removedItem.js';
import { buildToolRequestUrl, defaultParamsOf } from '../healing/toolUrlBuilder.js';
import type { BlueprintStore } from '../store/blueprintStore.js';
import type { McpNotificationHub, McpToolExecutor } from '../mcp/mcpServerFactory.js';
import type { StudioEventBus } from '../routes/eventBus.js';
import { sendDriftWebhook } from './webhookNotifier.js';

const GROWN_CHECKS_PER_ROUND = 10;

export interface CheckOptions {
  full?: boolean;
}

interface LastCheck {
  toolName: string;
  branchId?: string;
  failure?: 'transient' | 'auth_expired' | 'doubtful' | 'other';
  error?: string;
  outages?: number;
  resumeAt?: number;
  verifiedAt?: string;
  marked?: boolean;
}

interface ExampleSearch {
  tries: number;
  resumeAt?: number;
  result?: ExecutionResult;
}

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
  pauseMs?: number;
  onCheckComplete?: (results: HealthCheckResult[]) => void;
}

export interface WatchdogScheduler {
  start(): Promise<void>;
  stop(): void;
  refreshSchedule(): Promise<void>;
  runCheckNow(slugOrId?: string, options?: CheckOptions): Promise<HealthCheckResult[]>;
  checkSite(site: SiteBlueprint, options?: CheckOptions): Promise<HealthCheckResult>;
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
    result.errorKind === 'not_found' ||
    result.validation?.failureKind === 'transient_http'
  ) {
    return true;
  }
  if (
    result.errorKind === 'dom_drift' ||
    result.errorKind === 'validation_failed' ||
    result.errorKind === 'invalid_input'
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

function keyOf({ id, name }: ToolSpec): string {
  return `${id}/${name}`;
}

function opensAction(tool: ToolSpec): boolean {
  try {
    return isChangingLink(buildToolRequestUrl(tool));
  } catch {
    return false;
  }
}

function refusesActions(url: string): void {
  if (isChangingLink(url)) throw new UnsafeUrlError('This address performs an action, so it was not opened');
}

function checkableTools(site: SiteBlueprint): ToolSpec[] {
  return liveTools(site).filter(
    (tool) => effectOf(tool) === 'reads' && (defaultParamsOf(tool) || canTestSearch(site, tool)) && !opensAction(tool),
  );
}

function otherLinks(site: SiteBlueprint, tool: ToolSpec): Record<string, string>[] {
  const list = site.tools.find(({ name }) => name === tool.sourceCollectionTool);
  const links = list?.fields.find(({ valueType }) => valueType === 'url')?.fingerprint.sampleValues ?? [];
  return links
    .filter((link) => !link.endsWith('...') && URL.canParse(link, list!.urlTemplate))
    .map((link) => new URL(link, list!.urlTemplate).href)
    .filter((url) => url !== tool.urlTemplate && !isActionLink(url))
    .map((url) => ({ url }));
}

function otherExamples(site: SiteBlueprint, tool: ToolSpec): Record<string, string>[] {
  if (tool.sourceCollectionTool) return otherLinks(site, tool);
  const branch = site.tree?.find(({ id }) => id === tool.branchId);
  if (!branch || tool.kind === 'search') return [];
  const examples = branch.samples
    .filter((url) => !isActionLink(url))
    .map((url) => paramsForSample(branch.pattern, url));
  const current = defaultParamsOf(tool)!;
  return [...new Map(examples.map((example) => [JSON.stringify(example), example])).values()].filter(
    (example) => Object.entries(example).some(([name, value]) => value !== String(current[name])),
  );
}

export function createWatchdogScheduler(options: WatchdogSchedulerOptions): WatchdogScheduler {
  const { pauseMs = 500 } = options;
  let timer: NodeJS.Timeout | undefined;
  let running = false;
  let enabled = false;
  let intervalSeconds = 60;
  let lastRunAt: string | undefined;
  let nextRunAt: string | undefined;
  let lastResults: HealthCheckResult[] = [];
  let stopped = true;
  const homeOutageCounts = new Map<string, number>();
  const lastContentHashByTool = new Map<string, string>();
  const lastChecksBySite = new Map<string, Map<string, LastCheck>>();

  const pause = () => new Promise((resolve) => setTimeout(resolve, pauseMs));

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

  async function saveDefaults(
    site: SiteBlueprint,
    tool: ToolSpec,
    example: Record<string, string>,
  ): Promise<void> {
    const isSame = (other: ToolSpec) => keyOf(other) === keyOf(tool);
    await options.store.mutateSite(
      site.id,
      (latest) =>
        latest.tools.some(isSame)
          ? {
              ...latest,
              tools: latest.tools.map((other) =>
                isSame(other)
                  ? {
                      ...other,
                      ...(tool.sourceCollectionTool ? { urlTemplate: example.url } : {}),
                      params: other.params.map((param) =>
                        Object.hasOwn(example, param.name) && param.in !== 'url'
                          ? { ...param, defaultValue: example[param.name] }
                          : param,
                      ),
                    }
                  : other,
              ),
            }
          : null,
      { reason: `Moved "${tool.name}" to another example page`, source: 'growth' },
    );
  }

  async function findWorkingExample(
    site: SiteBlueprint,
    tool: ToolSpec,
    startAt: number,
    maxTries: number,
  ): Promise<ExampleSearch> {
    let tries = 0;
    for (const example of otherExamples(site, tool).slice(startAt)) {
      if (tries >= maxTries) return { tries, resumeAt: startAt + tries };
      tries += 1;
      await pause();
      const params = { ...defaultParamsOf(tool), ...example };
      const result = await options.executeToolFn(site, tool.name, params, {
        autoHeal: false,
        dryRun: true,
        skipCache: true,
        allowLocalhost: options.allowLocalhost ?? site.allowLocalhost,
        checkUrl: refusesActions,
      });
      if (result.ok && !result.warning) {
        await saveDefaults(site, tool, example);
        return { tries, result };
      }
    }
    return { tries };
  }

  async function checkSite(
    site: SiteBlueprint,
    { full = false }: CheckOptions = {},
  ): Promise<HealthCheckResult> {
    const startedAt = Date.now();
    const checkedAt = new Date().toISOString();
    const previousStatus: SiteStatus = site.status === 'discovering' ? 'healthy' : site.status;
    const toolResults: ToolHealthSummary[] = [];
    let healedAny = false;
    let pendingHealAny = false;
    let movedAny = false;
    let currentSite = site;

    const lastChecks = lastChecksBySite.get(site.id) ?? new Map<string, LastCheck>();
    lastChecksBySite.set(site.id, lastChecks);
    const checkedOrder = [...lastChecks.keys()];
    const turnOf = (tool: ToolSpec) =>
      lastChecks.get(keyOf(tool))?.resumeAt === undefined ? checkedOrder.indexOf(keyOf(tool)) : -1;
    const tools = checkableTools(site);
    const queue = [
      ...tools.filter((tool) => !tool.branchId),
      ...tools
        .filter((tool) => tool.branchId)
        .sort((a, b) => turnOf(a) - turnOf(b)),
    ];
    const resumed = new Map<string, LastCheck>();
    let grownChecksLeft = full ? Infinity : GROWN_CHECKS_PER_ROUND;

    const isMarked = ({ needsLook, fallbackToolName }: ToolSpec) =>
      Boolean(needsLook ?? currentSite.tools.find(({ name }) => name === fallbackToolName)?.needsLook);

    for (const queued of queue) {
      const tool = checkableTools(currentSite).find((other) => keyOf(other) === keyOf(queued));
      if (!tool) continue;
      if (tool.branchId && grownChecksLeft-- <= 0) break;
      const lastCheck = lastChecks.get(keyOf(tool));
      const check: LastCheck = { toolName: tool.name, branchId: tool.branchId };

      const usual = defaultParamsOf(tool);
      const run = (testSearch: boolean) =>
        options.executeToolFn(currentSite, tool.name, usual ?? {}, {
          autoHeal: true,
          skipCache: true,
          allowLocalhost: options.allowLocalhost ?? currentSite.allowLocalhost,
          checkUrl: refusesActions,
          ...(testSearch ? { testSearch } : {}),
        });
      const runTest = async () => {
        const test = await run(true).catch(() => undefined);
        return test?.errorKind === 'invalid_input' ? undefined : test;
      };
      let test = usual ? undefined : await runTest();
      if (!usual && !test) {
        lastChecks.delete(keyOf(tool));
        continue;
      }

      try {
        let result = test ?? (await run(false));
        const isOpen = !result.healed && !result.pendingHealEvent && !result.warning && (result.ok || result.errorKind === 'dom_drift');
        if (!test && isOpen && canTestSearch(currentSite, tool)) {
          test = await runTest();
          const isFine = test?.ok && !test.warning;
          if (test && (result.ok ? test.healed || !isFine : isFine && test.itemCount > 0)) result = test;
        }
        const toolKey = `${currentSite.id}::${tool.name}`;
        const isGone = !result.ok && (result.errorKind === 'not_found' || result.statusCode === 404 || result.statusCode === 410);
        if (result !== test && (isGone || result.warning?.startsWith(NOT_SURE))) {
          const search = await findWorkingExample(
            currentSite,
            tool,
            lastCheck?.resumeAt ?? 0,
            grownChecksLeft,
          );
          grownChecksLeft -= search.tries;
          check.resumeAt = search.resumeAt;
          if (search.result) {
            result = search.result;
            movedAny = true;
            lastContentHashByTool.delete(toolKey);
          }
        }
        if (result !== test && result.ok) {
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
            check.failure = 'auth_expired';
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
          } else {
            check.failure = isTransientFailure(result) ? 'transient' : 'other';
          }
          check.error = result.error;
        } else if (result.warning) {
          check.failure = 'doubtful';
          check.error = result.warning;
        }
        toolResults.push({
          toolName: tool.name,
          ok: result.ok,
          healed: result.healed,
          itemCount: result.itemCount,
          ...(result.error ? { error: result.error } : {}),
          ...(result.warning ? { warning: result.warning } : {}),
          ...(result.healEvent ? { healEventId: result.healEvent.id } : {}),
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        check.failure = isTransientErrorMessage(message) ? 'transient' : 'other';
        check.error = message;
        toolResults.push({
          toolName: tool.name,
          ok: false,
          healed: false,
          itemCount: 0,
          error: message,
        });
      }
      if (check.failure === 'transient') check.outages = (lastCheck?.outages ?? 0) + 1;
      lastChecks.delete(keyOf(tool));
      lastChecks.set(keyOf(tool), check);
      if (lastCheck?.resumeAt !== undefined) resumed.set(keyOf(tool), check);
      currentSite = (await options.store.getSite(currentSite.id)) ?? currentSite;
      const checked = currentSite.tools.find((other) => keyOf(other) === keyOf(tool));
      check.verifiedAt = checked?.lastVerifiedAt;
      check.marked = checked && isMarked(checked);
    }

    for (const [key, check] of resumed) {
      lastChecks.delete(key);
      lastChecks.set(key, check);
    }
    const current = new Map(checkableTools(currentSite).map((tool) => [keyOf(tool), tool]));
    for (const [key, check] of lastChecks) {
      const tool = current.get(key);
      if (!tool || tool.lastVerifiedAt !== check.verifiedAt || (check.marked && !isMarked(tool))) lastChecks.delete(key);
    }
    const failures = [...lastChecks.values()].filter((check) => check.failure);
    const anyAuthExpired = failures.some((check) => check.failure === 'auth_expired');
    const total = lastChecks.size;
    const passed = total - failures.length;
    const homeFailures = failures.filter((check) => !check.branchId);
    const homeOutages =
      homeFailures.length > 0 && homeFailures.every((check) => check.failure === 'transient')
        ? (homeOutageCounts.get(site.id) ?? 0) + 1
        : 0;
    homeOutageCounts.set(site.id, homeOutages);
    let status: SiteStatus;
    if (total === 0) {
      status = previousStatus;
    } else if (failures.some((check) => check.failure !== 'transient' && check.failure !== 'doubtful')) {
      status = passed > 0 ? 'degraded' : 'broken';
    } else if (
      homeOutages >= 2 ||
      failures.some((check) => check.failure === 'doubtful' || (check.branchId && check.outages! >= 2))
    ) {
      status = 'degraded';
    } else if (failures.length > 0 && toolResults.some((t) => !t.ok)) {
      status = previousStatus;
    } else {
      status = healedAny ? 'healed' : 'healthy';
    }

    const firstError = failures.find((check) => check.error)?.error;
    const errors = failures
      .filter((check) => check.error)
      .map((check) => `${check.toolName}: ${check.error}`);
    const updated = await options.store.updateSiteStatus(currentSite.id, {
      status,
      lastCheckedAt: checkedAt,
      ...(healedAny ? { lastHealedAt: checkedAt } : {}),
      ...(total > 0 ? { lastError: firstError } : {}),
    });

    if (healedAny || movedAny || status !== previousStatus) {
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
            message: firstError ?? 'Session expired — re-authenticate via unlatch login',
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

  async function runCheckNow(
    slugOrId?: string,
    checkOptions: CheckOptions = { full: Boolean(slugOrId) },
  ): Promise<HealthCheckResult[]> {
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
        const res = await checkSite(site, checkOptions);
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
