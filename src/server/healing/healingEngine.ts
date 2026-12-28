import crypto from 'node:crypto';
import * as cheerio from 'cheerio';
import type { CheerioAPI } from 'cheerio';
import type { Element } from 'domhandler';
import type {
  CapturedApiEndpoint,
  ExecutionResult,
  HealAttempt,
  HealEvent,
  HealTier,
  HealthCheckResult,
  LlmProviderConfig,
  RevisionSource,
  SelectorDiff,
  SiteBlueprint,
  SiteStatus,
  ToolHealthSummary,
  ToolSpec,
  ValidationResult,
} from '../../shared/types.js';
import { detectPaginationSelector } from '../discovery/domAnalyzer.js';
import {
  assertSafeUrl,
  fetchPage,
  getSameOriginHeaders,
  UnsafeUrlError,
  type DnsLookupFn,
  type FetchOptions,
} from '../discovery/fetcher.js';
import { extractStructuredData } from '../discovery/structuredExtractor.js';
import type { BlueprintStore } from '../store/blueprintStore.js';
import {
  applyClientFilters,
  extractJsonToolData,
  extractToolData,
  isExplicitMaintenanceJson,
  validateExtraction,
  type ExtractionOutput,
} from './contractValidator.js';
import {
  runTier1JsonFallback,
  runTier25EndpointRediscovery,
  runTier2JsonHealer,
  runTier3JsonLlmHealer,
} from './jsonHealer.js';
import { runTier1Fallback } from './tier1Fallback.js';
import { runTier2Synthesizer } from './tier2Synthesizer.js';
import { runTier3LlmHealer } from './tier3LlmHealer.js';

export interface ExecuteToolOptions {
  blueprint: SiteBlueprint;
  toolName: string;
  params?: Record<string, unknown>;
  store?: BlueprintStore;
  autoHeal?: boolean;
  skipHealing?: boolean;
  dryRun?: boolean;
  allowLocalhost?: boolean;
  llmConfig?: LlmProviderConfig;
  fetchOptions?: Partial<FetchOptions>;
  llmFetchImpl?: typeof fetch;
}

export interface CheckSiteHealthOptions {
  blueprint: SiteBlueprint;
  store?: BlueprintStore;
  autoHeal?: boolean;
  allowLocalhost?: boolean;
  llmConfig?: LlmProviderConfig;
  fetchOptions?: Partial<FetchOptions>;
  llmFetchImpl?: typeof fetch;
}

export interface HealToolDirectOptions {
  blueprint: SiteBlueprint;
  tool: ToolSpec;
  html: string;
  url: string;
  triggerReason: string;
  store?: BlueprintStore;
  llmConfig?: LlmProviderConfig;
  llmFetchImpl?: typeof fetch;
}

export interface HealToolDirectResult {
  healed: boolean;
  updatedBlueprint?: SiteBlueprint;
  updatedTool?: ToolSpec;
  healEvent: HealEvent;
  extraction?: ExtractionOutput;
  validation?: ValidationResult;
}

function deepClone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

function clampMaxPages(raw: unknown): number {
  const num =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && raw.trim() !== ''
        ? Number(raw)
        : 1;
  if (!Number.isFinite(num)) return 1;
  return Math.max(1, Math.min(5, Math.floor(num)));
}

function mergeCapturedApis(
  target: CapturedApiEndpoint[],
  incoming?: CapturedApiEndpoint[],
): void {
  if (!incoming || incoming.length === 0) return;
  const seen = new Set(target.map((ep) => `${ep.method} ${ep.url}`));
  for (const ep of incoming) {
    if (target.length >= 30) break;
    const key = `${ep.method} ${ep.url}`;
    if (seen.has(key)) continue;
    seen.add(key);
    target.push(ep);
  }
}

function scorePaginationLink($: CheerioAPI, el: Element): number {
  const rel = ($(el).attr('rel') ?? '').toLowerCase();
  const cls = ($(el).attr('class') ?? '').toLowerCase();
  const aria = ($(el).attr('aria-label') ?? '').toLowerCase();
  const text = $(el).text().replace(/\s+/g, ' ').trim();

  if (
    rel.includes('prev') ||
    cls.includes('prev') ||
    aria.includes('prev') ||
    /^(?:prev|previous|back)\b/i.test(text)
  ) {
    return -100;
  }

  let score = 0;
  if (rel.split(/\s+/).includes('next')) score += 100;
  if (cls.includes('pagination-next') || cls.includes('next-page') || cls.includes('morelink')) {
    score += 80;
  } else if (cls.includes('next')) {
    score += 60;
  }
  if (aria.includes('next')) score += 60;
  if (/\b(?:next|more)\b|›|»|>/i.test(text)) score += 50;
  return score;
}

function resolveNextPageUrl(
  $: CheerioAPI,
  paginationSelector: string,
  currentUrl: string,
): string | undefined {
  let matchedEls: Element[] = [];
  try {
    matchedEls = $(paginationSelector)
      .toArray()
      .filter((node): node is Element => node.type === 'tag');
  } catch {
    return undefined;
  }

  const linkCandidates: Element[] = [];
  for (const el of matchedEls) {
    const directHref = $(el).attr('href')?.trim();
    if (directHref) {
      linkCandidates.push(el);
    } else {
      const nested = $(el)
        .find('a[href], link[href]')
        .toArray()
        .filter((node): node is Element => node.type === 'tag');
      linkCandidates.push(...nested);
    }
  }

  let bestHref: string | undefined;
  let bestScore = -1;

  for (const link of linkCandidates) {
    const href = $(link).attr('href')?.trim();
    if (
      !href ||
      href.startsWith('#') ||
      href.toLowerCase().startsWith('javascript:') ||
      href.toLowerCase().startsWith('mailto:')
    ) {
      continue;
    }
    const score = scorePaginationLink($, link);
    if (score < 0) continue;
    if (score > bestScore) {
      bestScore = score;
      bestHref = href;
    }
  }

  if (!bestHref) return undefined;

  try {
    return new URL(bestHref, currentUrl).toString();
  } catch {
    return undefined;
  }
}

function preserveOrHealPagination($: CheerioAPI, originalTool: ToolSpec, repairedTool: ToolSpec, url: string): void {
  if (repairedTool.kind !== 'collection' && repairedTool.kind !== 'search') {
    return;
  }
  const currentSel = repairedTool.paginationSelector;
  const stillWorks = currentSel ? Boolean(resolveNextPageUrl($, currentSel, url)) : false;
  if (!stillWorks) {
    const detected = detectPaginationSelector($);
    if (detected) {
      repairedTool.paginationSelector = detected;
    } else if (originalTool.paginationSelector) {
      repairedTool.paginationSelector = originalTool.paginationSelector;
    }
  }
  if (
    repairedTool.paginationSelector &&
    !repairedTool.params.some((p) => p.name === 'maxPages')
  ) {
    repairedTool.params.push({
      name: 'maxPages',
      type: 'number',
      description: 'Maximum pages to fetch via pagination (1-5)',
      required: false,
      defaultValue: 1,
      in: 'filter',
    });
  }
}

const PAGINATION_AND_SORT_PARAMS = new Set([
  'limit',
  'offset',
  'page',
  'per_page',
  'perPage',
  'maxPages',
  'cursor',
  'sort',
  'order',
]);

function hasCustomUrlOverride(tool: ToolSpec, params: Record<string, unknown>): boolean {
  return tool.params.some((param) => {
    if (param.in !== 'url') return false;
    const raw = params[param.name];
    if (typeof raw !== 'string' || raw.trim() === '') return false;
    return raw.trim() !== tool.urlTemplate.trim();
  });
}

function hasActiveSearchFilter(tool: ToolSpec, params: Record<string, unknown>): boolean {
  if (tool.kind !== 'search' && tool.sourceMode !== 'json_api') return false;
  const directQuery = params.query ?? params.q ?? params.search;
  if (typeof directQuery === 'string' && directQuery.trim().length > 0) {
    return true;
  }
  for (const param of tool.params) {
    if (param.in !== 'query' && param.in !== 'filter') continue;
    if (PAGINATION_AND_SORT_PARAMS.has(param.name)) continue;
    const val = params[param.name];
    if (typeof val === 'string' && val.trim().length > 0) {
      return true;
    }
    if (tool.sourceMode === 'json_api' && (typeof val === 'number' || typeof val === 'boolean')) {
      return true;
    }
  }
  if (tool.sourceMode === 'json_api') {
    for (const [key, val] of Object.entries(params)) {
      if (PAGINATION_AND_SORT_PARAMS.has(key)) continue;
      if (key === 'url') continue;
      if (typeof val === 'string' && val.trim().length > 0) {
        return true;
      }
      if (typeof val === 'number' && Number.isFinite(val)) {
        return true;
      }
      if (typeof val === 'boolean') {
        return true;
      }
    }
  }
  return false;
}

export function buildToolRequestUrl(
  tool: ToolSpec,
  params: Record<string, unknown> = {},
): string {
  const urlParam = tool.params.find((p) => p.in === 'url');
  if (urlParam && typeof params[urlParam.name] === 'string' && params[urlParam.name]) {
    return String(params[urlParam.name]);
  }

  let template = tool.urlTemplate;
  for (const param of tool.params) {
    if (param.in === 'path') {
      const val = params[param.name] ?? param.defaultValue;
      if (val !== undefined && val !== null) {
        template = template.replace(
          new RegExp(`\\{${param.name}\\}`, 'g'),
          encodeURIComponent(String(val)),
        );
      }
    }
  }

  let parsed: URL;
  try {
    parsed = new URL(template);
  } catch {
    return template;
  }

  for (const param of tool.params) {
    if (param.in === 'query') {
      const val = params[param.name] ?? param.defaultValue;
      if (val !== undefined && val !== null && String(val).trim() !== '') {
        parsed.searchParams.set(param.queryParamName || param.name, String(val));
      }
    }
  }

  return parsed.toString();
}

function tierToRevisionSource(tier: HealTier): RevisionSource {
  if (tier === 1) return 'heal_tier1';
  if (tier === 2) return 'heal_tier2';
  return 'heal_tier3';
}

export async function healToolOnHtml(
  options: HealToolDirectOptions,
): Promise<HealToolDirectResult> {
  const startedAt = Date.now();
  const { blueprint, tool, html, url, triggerReason, store } = options;
  const $ = cheerio.load(html);
  const structured = extractStructuredData($, url);

  const attempts: HealAttempt[] = [];
  let winningTier: HealTier | undefined;
  let repairedTool: ToolSpec | undefined;
  let winningDiffs: SelectorDiff[] = [];
  let winningValidation: ValidationResult | undefined;
  let winningConfidence = 0;

  const tier1 = runTier1Fallback($, html, tool, url, structured);
  attempts.push(tier1.attempt);
  if (tier1.succeeded && tier1.repairedTool) {
    winningTier = 1;
    repairedTool = tier1.repairedTool;
    winningDiffs = tier1.diffs;
    winningValidation = tier1.validation;
    winningConfidence = tier1.confidence;
  }

  if (!repairedTool) {
    const tier2 = runTier2Synthesizer($, html, tool, url);
    attempts.push(tier2.attempt);
    if (tier2.succeeded && tier2.repairedTool) {
      winningTier = 2;
      repairedTool = tier2.repairedTool;
      winningDiffs = tier2.diffs;
      winningValidation = tier2.validation;
      winningConfidence = tier2.confidence;
    }
  }

  if (!repairedTool) {
    const effectiveLlmConfig: LlmProviderConfig =
      options.llmConfig ??
      (store ? (await store.getSettings()).llm : { provider: 'none', enabled: false });

    const tier3 = await runTier3LlmHealer($, html, tool, url, {
      llmConfig: effectiveLlmConfig,
      fetchImpl: options.llmFetchImpl,
    });
    attempts.push(tier3.attempt);
    if (tier3.succeeded && tier3.repairedTool) {
      winningTier = 3;
      repairedTool = tier3.repairedTool;
      winningDiffs = tier3.diffs;
      winningValidation = tier3.validation;
      winningConfidence = tier3.confidence;
    }
  }

  const now = new Date().toISOString();
  const eventId = `heal_${crypto.randomUUID().slice(0, 12)}`;

  if (repairedTool && winningTier) {
    preserveOrHealPagination($, tool, repairedTool, url);
    repairedTool.lastVerifiedAt = now;

    let fromVersion = blueprint.version;
    let toVersion = blueprint.version + 1;
    let updatedBlueprint = deepClone(blueprint);
    const toolIdx = updatedBlueprint.tools.findIndex((t) => t.name === tool.name);
    if (toolIdx >= 0) {
      updatedBlueprint.tools[toolIdx] = repairedTool;
    }
    updatedBlueprint.version = toVersion;
    updatedBlueprint.status = 'healed';
    updatedBlueprint.lastHealedAt = now;
    updatedBlueprint.lastCheckedAt = now;
    updatedBlueprint.updatedAt = now;
    delete updatedBlueprint.lastError;

    const healReason = `Auto-healed "${tool.name}" via Tier ${winningTier} (${winningDiffs.length} selector update(s))`;
    if (store) {
      const atomicRes = await store.updateSiteToolAtomic(blueprint.id, tool.name, () => ({
        tool: repairedTool!,
        status: 'healed',
        lastHealedAt: now,
        lastCheckedAt: now,
        clearLastError: true,
        reason: healReason,
        source: tierToRevisionSource(winningTier!),
        healEventId: eventId,
      }));
      if (atomicRes) {
        updatedBlueprint = atomicRes.blueprint;
        fromVersion = atomicRes.fromVersion;
        toVersion = atomicRes.toVersion;
      }
    }

    const healEvent: HealEvent = {
      id: eventId,
      siteId: blueprint.id,
      toolName: tool.name,
      timestamp: now,
      status: 'healed',
      winningTier,
      confidence: winningConfidence,
      fromVersion,
      toVersion,
      triggerReason,
      diffs: winningDiffs,
      attempts,
      validationSummary: winningValidation,
      durationMs: Date.now() - startedAt,
    };

    if (store) {
      await store.appendHealEvent(healEvent);
    }

    const extraction = extractToolData(html, repairedTool, url, {}, $);
    return {
      healed: true,
      updatedBlueprint,
      updatedTool: repairedTool,
      healEvent,
      extraction,
      validation: winningValidation,
    };
  }

  const failedEvent: HealEvent = {
    id: eventId,
    siteId: blueprint.id,
    toolName: tool.name,
    timestamp: now,
    status: 'failed',
    confidence: 0,
    fromVersion: blueprint.version,
    triggerReason,
    diffs: [],
    attempts,
    durationMs: Date.now() - startedAt,
  };

  if (store) {
    await store.appendHealEvent(failedEvent);
    await store.updateSiteStatus(blueprint.id, {
      status: 'broken',
      lastCheckedAt: now,
      lastError: `Self-healing failed for "${tool.name}": ${triggerReason}`,
    });
  }

  return {
    healed: false,
    healEvent: failedEvent,
  };
}

export interface HealJsonToolDirectOptions {
  blueprint: SiteBlueprint;
  tool: ToolSpec;
  jsonPayload?: unknown;
  url: string;
  httpStatus?: number;
  triggerReason: string;
  store?: BlueprintStore;
  allowLocalhost?: boolean;
  headers?: Record<string, string>;
  timeoutMs?: number;
  headlessAdapter?: FetchOptions['headlessAdapter'];
  fetchImpl?: typeof fetch;
  lookupImpl?: DnsLookupFn;
  llmConfig?: LlmProviderConfig;
  llmFetchImpl?: typeof fetch;
}

export interface HealJsonToolDirectResult extends HealToolDirectResult {
  rediscoveredPayload?: unknown;
  rediscoveredUrl?: string;
}

function buildJsonRequestHeaders(
  blueprintHeaders?: Record<string, string>,
  overrideHeaders?: Record<string, string>,
): Record<string, string> {
  const merged: Record<string, string> = {
    ...(blueprintHeaders ?? {}),
    ...(overrideHeaders ?? {}),
  };
  const hasAccept = Object.keys(merged).some((k) => k.toLowerCase() === 'accept');
  if (!hasAccept) {
    merged.accept = 'application/json';
  }
  return merged;
}

export async function healToolOnJson(
  options: HealJsonToolDirectOptions,
): Promise<HealJsonToolDirectResult> {
  const startedAt = Date.now();
  const { blueprint, tool, url, triggerReason, store } = options;

  const attempts: HealAttempt[] = [];
  let winningTier: HealTier | undefined;
  let repairedTool: ToolSpec | undefined;
  let winningDiffs: SelectorDiff[] = [];
  let winningValidation: ValidationResult | undefined;
  let winningConfidence = 0;
  let activePayload: unknown = options.jsonPayload;
  let activeUrl = url;
  let rediscoveredApis: CapturedApiEndpoint[] | undefined;

  const isEndpointGone = options.httpStatus === 404 || options.httpStatus === 410;

  if (isEndpointGone) {
    const tier25 = await runTier25EndpointRediscovery({
      siteUrl: blueprint.url,
      tool,
      headers: options.headers,
      allowLocalhost: options.allowLocalhost,
      timeoutMs: options.timeoutMs,
      headlessAdapter: options.headlessAdapter,
      fetchImpl: options.fetchImpl,
      lookupImpl: options.lookupImpl,
    });
    attempts.push(tier25.attempt);
    if (tier25.capturedApis && tier25.capturedApis.length > 0) {
      rediscoveredApis = tier25.capturedApis;
    }
    if (tier25.succeeded && tier25.repairedTool) {
      winningTier = 2;
      repairedTool = tier25.repairedTool;
      winningDiffs = tier25.diffs;
      winningValidation = tier25.validation;
      winningConfidence = tier25.confidence;
      activePayload = tier25.rediscoveredPayload;
      activeUrl = tier25.rediscoveredUrl ?? tier25.repairedTool.urlTemplate;
    }
  } else {
    const tier1 = runTier1JsonFallback(options.jsonPayload, tool, url);
    attempts.push(tier1.attempt);
    if (tier1.succeeded && tier1.repairedTool) {
      winningTier = 1;
      repairedTool = tier1.repairedTool;
      winningDiffs = tier1.diffs;
      winningValidation = tier1.validation;
      winningConfidence = tier1.confidence;
    }

    if (!repairedTool) {
      const tier2 = runTier2JsonHealer(options.jsonPayload, tool, url);
      attempts.push(tier2.attempt);
      if (tier2.succeeded && tier2.repairedTool) {
        winningTier = 2;
        repairedTool = tier2.repairedTool;
        winningDiffs = tier2.diffs;
        winningValidation = tier2.validation;
        winningConfidence = tier2.confidence;
      }
    }

    if (!repairedTool) {
      const effectiveLlmConfig: LlmProviderConfig =
        options.llmConfig ??
        (store ? (await store.getSettings()).llm : { provider: 'none', enabled: false });

      const tier3 = await runTier3JsonLlmHealer(options.jsonPayload, tool, url, {
        llmConfig: effectiveLlmConfig,
        fetchImpl: options.llmFetchImpl,
      });
      attempts.push(tier3.attempt);
      if (tier3.succeeded && tier3.repairedTool) {
        winningTier = 3;
        repairedTool = tier3.repairedTool;
        winningDiffs = tier3.diffs;
        winningValidation = tier3.validation;
        winningConfidence = tier3.confidence;
      }
    }
  }

  const now = new Date().toISOString();
  const eventId = `heal_${crypto.randomUUID().slice(0, 12)}`;

  if (repairedTool && winningTier) {
    repairedTool.lastVerifiedAt = now;

    let fromVersion = blueprint.version;
    let toVersion = blueprint.version + 1;
    let updatedBlueprint = deepClone(blueprint);
    const toolIdx = updatedBlueprint.tools.findIndex((t) => t.name === tool.name);
    if (toolIdx >= 0) {
      updatedBlueprint.tools[toolIdx] = repairedTool;
    }
    if (rediscoveredApis && rediscoveredApis.length > 0) {
      const mergedApis = [...(updatedBlueprint.capturedApis ?? [])];
      mergeCapturedApis(mergedApis, rediscoveredApis);
      updatedBlueprint.capturedApis = mergedApis;
    }
    updatedBlueprint.version = toVersion;
    updatedBlueprint.status = 'healed';
    updatedBlueprint.lastHealedAt = now;
    updatedBlueprint.lastCheckedAt = now;
    updatedBlueprint.updatedAt = now;
    delete updatedBlueprint.lastError;

    const label = isEndpointGone ? 'Tier 2.5 endpoint rediscovery' : `Tier ${winningTier}`;
    const healReason = `Auto-healed JSON API "${tool.name}" via ${label} (${winningDiffs.length} update(s))`;
    if (store) {
      const atomicRes = await store.updateSiteToolAtomic(blueprint.id, tool.name, () => ({
        tool: repairedTool!,
        capturedApis: rediscoveredApis,
        status: 'healed',
        lastHealedAt: now,
        lastCheckedAt: now,
        clearLastError: true,
        reason: healReason,
        source: tierToRevisionSource(winningTier!),
        healEventId: eventId,
      }));
      if (atomicRes) {
        updatedBlueprint = atomicRes.blueprint;
        fromVersion = atomicRes.fromVersion;
        toVersion = atomicRes.toVersion;
      }
    }

    const healEvent: HealEvent = {
      id: eventId,
      siteId: blueprint.id,
      toolName: tool.name,
      timestamp: now,
      status: 'healed',
      winningTier,
      confidence: winningConfidence,
      fromVersion,
      toVersion,
      triggerReason,
      diffs: winningDiffs,
      attempts,
      validationSummary: winningValidation,
      durationMs: Date.now() - startedAt,
    };

    if (store) {
      await store.appendHealEvent(healEvent);
    }

    const extraction = extractJsonToolData(activePayload, repairedTool, activeUrl, {});
    return {
      healed: true,
      updatedBlueprint,
      updatedTool: repairedTool,
      healEvent,
      extraction,
      validation: winningValidation,
      rediscoveredPayload: activePayload,
      rediscoveredUrl: activeUrl,
    };
  }

  const failedEvent: HealEvent = {
    id: eventId,
    siteId: blueprint.id,
    toolName: tool.name,
    timestamp: now,
    status: 'failed',
    confidence: 0,
    fromVersion: blueprint.version,
    triggerReason,
    diffs: [],
    attempts,
    durationMs: Date.now() - startedAt,
  };

  if (store) {
    await store.appendHealEvent(failedEvent);
    await store.updateSiteStatus(blueprint.id, {
      status: 'broken',
      lastCheckedAt: now,
      lastError: `JSON API self-healing failed for "${tool.name}": ${triggerReason}`,
    });
  }

  return {
    healed: false,
    healEvent: failedEvent,
  };
}

const NON_JSON_MAINTENANCE_RE =
  /\b(?:under\s+maintenance|scheduled\s+maintenance|temporarily\s+unavailable|service\s+unavailable|we(?:'ll|\s+will)\s+be\s+right\s+back|site\s+is\s+down|503\s+service)\b/i;

function isLikelyMaintenanceBody(body: string | undefined): boolean {
  if (!body) return false;
  const trimmed = body.trim();
  if (!trimmed) return false;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isExplicitMaintenanceJson(parsed);
  } catch {
    return NON_JSON_MAINTENANCE_RE.test(trimmed);
  }
}

async function tryDomFallback(
  options: ExecuteToolOptions,
  tool: ToolSpec,
  allowFallback: boolean,
  persistStore: BlueprintStore | undefined,
  startedAt: number,
  now: string,
  allowLocalhost: boolean,
): Promise<ExecutionResult | undefined> {
  if (!allowFallback || !tool.fallbackToolName) return undefined;
  const fallbackTool = options.blueprint.tools.find(
    (t) => t.name === tool.fallbackToolName && t.name !== tool.name,
  );
  if (!fallbackTool) return undefined;

  const isCustomUrl = hasCustomUrlOverride(tool, options.params ?? {});
  const fallbackResult = await executeToolInternal(
    {
      blueprint: options.blueprint,
      toolName: fallbackTool.name,
      params: options.params ?? {},
      store: options.store,
      autoHeal: options.skipHealing ? false : (options.autoHeal ?? true),
      dryRun: options.dryRun || isCustomUrl,
      allowLocalhost,
      llmConfig: options.llmConfig,
      fetchOptions: options.fetchOptions,
      llmFetchImpl: options.llmFetchImpl,
    },
    false,
  );

  if (!fallbackResult.ok) {
    return undefined;
  }

  if (persistStore && !fallbackResult.healed) {
    await persistStore.updateSiteStatus(options.blueprint.id, {
      status: 'healthy',
      lastCheckedAt: now,
      lastError: undefined,
    });
  }

  return {
    ...fallbackResult,
    toolName: tool.name,
    sourceMode: 'html',
    fallbackUsed: true,
    fallbackFromTool: tool.fallbackToolName,
    durationMs: Date.now() - startedAt,
  };
}

async function executeJsonApiTool(
  options: ExecuteToolOptions,
  tool: ToolSpec,
  targetUrl: string,
  allowLocalhost: boolean,
  settings: Awaited<ReturnType<BlueprintStore['getSettings']>> | undefined,
  autoHeal: boolean,
  persistStore: BlueprintStore | undefined,
  startedAt: number,
  now: string,
  allowFallback: boolean,
): Promise<ExecutionResult> {
  const { blueprint, toolName, params = {} } = options;

  const jsonFetchOptions: FetchOptions = {
    timeoutMs: options.fetchOptions?.timeoutMs ?? settings?.defaultTimeoutMs ?? 12000,
    maxRetries: options.fetchOptions?.maxRetries ?? settings?.maxRetries ?? 2,
    retryDelayMs: options.fetchOptions?.retryDelayMs,
    headers: buildJsonRequestHeaders(
      getSameOriginHeaders(targetUrl, blueprint.origin, blueprint.headers),
      options.fetchOptions?.headers,
    ),
    allowLocalhost,
    useHeadless: false,
    fetchImpl: options.fetchOptions?.fetchImpl,
    lookupImpl: options.fetchOptions?.lookupImpl,
  };

  let fetched;
  try {
    fetched = await fetchPage(targetUrl, jsonFetchOptions);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const errorKind = err instanceof UnsafeUrlError ? 'invalid_input' : 'transient_http';
    return {
      ok: false,
      siteId: blueprint.id,
      toolName,
      url: targetUrl,
      sourceMode: 'json_api',
      blueprintVersion: blueprint.version,
      data: null,
      itemCount: 0,
      healed: false,
      validation: {
        valid: false,
        failureKind: 'transient_http',
        itemCount: 0,
        requiredCoverage: 0,
        typeAccuracy: 0,
        issues: [message],
      },
      error: message,
      errorKind,
      durationMs: Date.now() - startedAt,
      executedAt: now,
    };
  }

  if (!fetched.ok) {
    if (fetched.statusCode === 401 || fetched.statusCode === 403) {
      const fallback = await tryDomFallback(
        options,
        tool,
        allowFallback,
        persistStore,
        startedAt,
        now,
        allowLocalhost,
      );
      if (fallback) {
        return fallback;
      }
    }

    if ((fetched.statusCode === 404 || fetched.statusCode === 410) && autoHeal) {
      const triggerReason = `JSON API endpoint returned HTTP ${fetched.statusCode}`;
      const healOutcome = await healToolOnJson({
        blueprint,
        tool,
        url: fetched.url,
        httpStatus: fetched.statusCode,
        triggerReason,
        store: persistStore,
        allowLocalhost,
        headers: {
          ...(getSameOriginHeaders(blueprint.url, blueprint.origin, blueprint.headers) ?? {}),
          ...(options.fetchOptions?.headers ?? {}),
        },
        timeoutMs: options.fetchOptions?.timeoutMs ?? settings?.defaultTimeoutMs ?? 15000,
        headlessAdapter: options.fetchOptions?.headlessAdapter,
        fetchImpl: options.fetchOptions?.fetchImpl,
        lookupImpl: options.fetchOptions?.lookupImpl,
        llmConfig: options.llmConfig ?? settings?.llm,
        llmFetchImpl: options.llmFetchImpl,
      });

      if (
        healOutcome.healed &&
        healOutcome.updatedTool &&
        healOutcome.updatedBlueprint &&
        healOutcome.rediscoveredPayload !== undefined
      ) {
        const healedUrl = healOutcome.rediscoveredUrl ?? healOutcome.updatedTool.urlTemplate;
        const healedExtraction = extractJsonToolData(
          healOutcome.rediscoveredPayload,
          healOutcome.updatedTool,
          healedUrl,
          params,
        );
        const healedValidation =
          healOutcome.validation ??
          validateExtraction(
            healOutcome.updatedTool,
            healedExtraction,
            JSON.stringify(healOutcome.rediscoveredPayload),
            { httpStatus: 200 },
          );
        const itemCount = Array.isArray(healedExtraction.data)
          ? healedExtraction.data.length
          : healedExtraction.rawItemCount;

        return {
          ok: true,
          siteId: blueprint.id,
          toolName,
          url: healedUrl,
          sourceMode: 'json_api',
          statusCode: 200,
          blueprintVersion: healOutcome.updatedBlueprint.version,
          data: healedExtraction.data,
          itemCount,
          pagesFetched: 1,
          healed: true,
          healEvent: healOutcome.healEvent,
          validation: healedValidation,
          durationMs: Date.now() - startedAt,
          executedAt: now,
        };
      }

      if (!isLikelyMaintenanceBody(fetched.html)) {
        const fallback = await tryDomFallback(
          options,
          tool,
          allowFallback,
          persistStore,
          startedAt,
          now,
          allowLocalhost,
        );
        if (fallback) {
          return fallback;
        }
      }

      return {
        ok: false,
        siteId: blueprint.id,
        toolName,
        url: fetched.url,
        sourceMode: 'json_api',
        statusCode: fetched.statusCode,
        blueprintVersion: blueprint.version,
        data: null,
        itemCount: 0,
        healed: false,
        healEvent: healOutcome.healEvent,
        validation: {
          valid: false,
          failureKind: 'empty_collection',
          itemCount: 0,
          requiredCoverage: 0,
          typeAccuracy: 0,
          issues: [triggerReason],
        },
        error: `JSON API endpoint returned HTTP ${fetched.statusCode} and rediscovery failed`,
        errorKind: 'dom_drift',
        durationMs: Date.now() - startedAt,
        executedAt: now,
      };
    }

    const validation = validateExtraction(
      tool,
      {
        data: null,
        items: [],
        rawItemCount: 0,
        structured: {
          summary: {
            jsonLdTypes: [],
            jsonLdCount: 0,
            openGraph: {},
            metaTags: {},
            hasNextData: false,
            hasNuxtData: false,
            feeds: [],
          },
          jsonLdBlocks: [],
          openGraph: {},
          metaTags: {},
          feeds: [],
        },
      },
      fetched.html,
      {
        httpStatus: fetched.statusCode,
        transientHttpError: fetched.transientError || fetched.statusCode === 0,
      },
    );

    if (persistStore) {
      await persistStore.updateSiteStatus(blueprint.id, {
        status: 'degraded',
        lastCheckedAt: now,
        lastError: fetched.error ?? `HTTP ${fetched.statusCode}`,
      });
    }

    return {
      ok: false,
      siteId: blueprint.id,
      toolName,
      url: fetched.url,
      sourceMode: 'json_api',
      statusCode: fetched.statusCode,
      blueprintVersion: blueprint.version,
      data: null,
      itemCount: 0,
      healed: false,
      validation,
      error: fetched.error ?? `Upstream returned HTTP ${fetched.statusCode}`,
      errorKind: 'transient_http',
      durationMs: Date.now() - startedAt,
      executedAt: now,
    };
  }

  let jsonPayload: unknown;
  try {
    jsonPayload = JSON.parse(fetched.html) as unknown;
  } catch {
    if (!isLikelyMaintenanceBody(fetched.html)) {
      const fallback = await tryDomFallback(
        options,
        tool,
        allowFallback,
        persistStore,
        startedAt,
        now,
        allowLocalhost,
      );
      if (fallback) {
        return fallback;
      }
    }
    const invalidJsonValidation: ValidationResult = {
      valid: false,
      failureKind: 'empty_page',
      itemCount: 0,
      requiredCoverage: 0,
      typeAccuracy: 0,
      issues: ['Upstream JSON API response could not be parsed as JSON'],
    };
    return {
      ok: false,
      siteId: blueprint.id,
      toolName,
      url: fetched.url,
      sourceMode: 'json_api',
      statusCode: fetched.statusCode,
      blueprintVersion: blueprint.version,
      data: null,
      itemCount: 0,
      healed: false,
      validation: invalidJsonValidation,
      error: 'Upstream JSON API response could not be parsed as JSON',
      errorKind: 'validation_failed',
      durationMs: Date.now() - startedAt,
      executedAt: now,
    };
  }

  const extraction = extractJsonToolData(jsonPayload, tool, fetched.url, params);
  const allowEmptySearch = hasActiveSearchFilter(tool, params);
  const validation = validateExtraction(tool, extraction, fetched.html, {
    httpStatus: fetched.statusCode,
    allowEmptySearch,
  });

  if (validation.valid) {
    if (persistStore && blueprint.status !== 'healthy' && blueprint.status !== 'healed') {
      await persistStore.updateSiteStatus(blueprint.id, {
        status: 'healthy',
        lastCheckedAt: now,
        lastError: undefined,
      });
    }
    const itemCount = Array.isArray(extraction.data)
      ? extraction.data.length
      : extraction.rawItemCount;
    return {
      ok: true,
      siteId: blueprint.id,
      toolName,
      url: fetched.url,
      sourceMode: 'json_api',
      statusCode: fetched.statusCode,
      blueprintVersion: blueprint.version,
      data: extraction.data,
      itemCount,
      pagesFetched: 1,
      healed: false,
      validation,
      durationMs: Date.now() - startedAt,
      executedAt: now,
    };
  }

  if (!autoHeal) {
    return {
      ok: false,
      siteId: blueprint.id,
      toolName,
      url: fetched.url,
      sourceMode: 'json_api',
      statusCode: fetched.statusCode,
      blueprintVersion: blueprint.version,
      data: extraction.data,
      itemCount: extraction.rawItemCount,
      pagesFetched: 1,
      healed: false,
      validation,
      error: validation.issues.join('; ') || 'JSON API extraction failed contract validation',
      errorKind: 'dom_drift',
      durationMs: Date.now() - startedAt,
      executedAt: now,
    };
  }

  const triggerReason =
    validation.issues.join('; ') || `JSON contract validation failed (${validation.failureKind})`;

  const healOutcome = await healToolOnJson({
    blueprint,
    tool,
    jsonPayload,
    url: fetched.url,
    httpStatus: fetched.statusCode,
    triggerReason,
    store: persistStore,
    allowLocalhost,
    headers: {
      ...(getSameOriginHeaders(blueprint.url, blueprint.origin, blueprint.headers) ?? {}),
      ...(options.fetchOptions?.headers ?? {}),
    },
    timeoutMs: options.fetchOptions?.timeoutMs ?? settings?.defaultTimeoutMs ?? 12000,
    headlessAdapter: options.fetchOptions?.headlessAdapter,
    fetchImpl: options.fetchOptions?.fetchImpl,
    lookupImpl: options.fetchOptions?.lookupImpl,
    llmConfig: options.llmConfig ?? settings?.llm,
    llmFetchImpl: options.llmFetchImpl,
  });

  if (healOutcome.healed && healOutcome.updatedTool && healOutcome.updatedBlueprint) {
    const healedExtraction = extractJsonToolData(
      jsonPayload,
      healOutcome.updatedTool,
      fetched.url,
      params,
    );
    const healedValidation =
      healOutcome.validation ??
      validateExtraction(healOutcome.updatedTool, healedExtraction, fetched.html, {
        httpStatus: fetched.statusCode,
      });
    const itemCount = Array.isArray(healedExtraction.data)
      ? healedExtraction.data.length
      : healedExtraction.rawItemCount;

    return {
      ok: true,
      siteId: blueprint.id,
      toolName,
      url: fetched.url,
      sourceMode: 'json_api',
      statusCode: fetched.statusCode,
      blueprintVersion: healOutcome.updatedBlueprint.version,
      data: healedExtraction.data,
      itemCount,
      pagesFetched: 1,
      healed: true,
      healEvent: healOutcome.healEvent,
      validation: healedValidation,
      durationMs: Date.now() - startedAt,
      executedAt: now,
    };
  }

  if (!isExplicitMaintenanceJson(jsonPayload)) {
    const fallback = await tryDomFallback(
      options,
      tool,
      allowFallback,
      persistStore,
      startedAt,
      now,
      allowLocalhost,
    );
    if (fallback) {
      return fallback;
    }
  }

  return {
    ok: false,
    siteId: blueprint.id,
    toolName,
    url: fetched.url,
    sourceMode: 'json_api',
    statusCode: fetched.statusCode,
    blueprintVersion: blueprint.version,
    data: extraction.data,
    itemCount: extraction.rawItemCount,
    pagesFetched: 1,
    healed: false,
    healEvent: healOutcome.healEvent,
    validation,
    error: `JSON API extraction failed and self-healing could not recover: ${triggerReason}`,
    errorKind: 'dom_drift',
    durationMs: Date.now() - startedAt,
    executedAt: now,
  };
}

export async function executeTool(options: ExecuteToolOptions): Promise<ExecutionResult> {
  return executeToolInternal(options, true);
}

async function executeToolInternal(
  options: ExecuteToolOptions,
  allowFallback: boolean,
): Promise<ExecutionResult> {
  const startedAt = Date.now();
  const { blueprint, toolName, params = {}, store } = options;
  const autoHeal = options.skipHealing ? false : (options.autoHeal ?? true);
  const now = new Date().toISOString();

  const tool = blueprint.tools.find((t) => t.name === toolName);
  const isCustomUrl = tool ? hasCustomUrlOverride(tool, params) : false;
  const persistStore = options.dryRun || isCustomUrl ? undefined : store;
  if (!tool) {
    return {
      ok: false,
      siteId: blueprint.id,
      toolName,
      url: blueprint.url,
      blueprintVersion: blueprint.version,
      data: null,
      itemCount: 0,
      healed: false,
      validation: {
        valid: false,
        failureKind: 'empty_page',
        itemCount: 0,
        requiredCoverage: 0,
        typeAccuracy: 0,
        issues: [`Tool "${toolName}" not found in blueprint "${blueprint.name}"`],
      },
      error: `Tool "${toolName}" not found`,
      errorKind: 'not_found',
      durationMs: Date.now() - startedAt,
      executedAt: now,
    };
  }

  const targetUrl = buildToolRequestUrl(tool, params);
  const settings = store ? await store.getSettings() : undefined;
  const allowLocalhost =
    options.allowLocalhost ?? blueprint.allowLocalhost ?? settings?.allowLocalhost ?? false;

  if (tool.sourceMode === 'json_api') {
    return executeJsonApiTool(
      options,
      tool,
      targetUrl,
      allowLocalhost,
      settings,
      autoHeal,
      persistStore,
      startedAt,
      now,
      allowFallback,
    );
  }

  const useHeadless = options.fetchOptions?.useHeadless ?? blueprint.useHeadless;

  const baseFetchOptions: FetchOptions = {
    timeoutMs: options.fetchOptions?.timeoutMs ?? settings?.defaultTimeoutMs ?? 12000,
    maxRetries: options.fetchOptions?.maxRetries ?? settings?.maxRetries ?? 2,
    retryDelayMs: options.fetchOptions?.retryDelayMs,
    headers: {
      ...(getSameOriginHeaders(targetUrl, blueprint.origin, blueprint.headers) ?? {}),
      ...(options.fetchOptions?.headers ?? {}),
    },
    allowLocalhost,
    useHeadless,
    headlessAdapter: options.fetchOptions?.headlessAdapter,
    fetchImpl: options.fetchOptions?.fetchImpl,
    lookupImpl: options.fetchOptions?.lookupImpl,
  };

  let fetched;
  try {
    fetched = await fetchPage(targetUrl, baseFetchOptions);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const errorKind = err instanceof UnsafeUrlError ? 'invalid_input' : 'transient_http';
    return {
      ok: false,
      siteId: blueprint.id,
      toolName,
      url: targetUrl,
      sourceMode: 'html',
      blueprintVersion: blueprint.version,
      data: null,
      itemCount: 0,
      healed: false,
      validation: {
        valid: false,
        failureKind: 'transient_http',
        itemCount: 0,
        requiredCoverage: 0,
        typeAccuracy: 0,
        issues: [message],
      },
      error: message,
      errorKind,
      durationMs: Date.now() - startedAt,
      executedAt: now,
    };
  }

  if (!fetched.ok) {
    const validation = validateExtraction(
      tool,
      {
        data: null,
        items: [],
        rawItemCount: 0,
        structured: {
          summary: {
            jsonLdTypes: [],
            jsonLdCount: 0,
            openGraph: {},
            metaTags: {},
            hasNextData: false,
            hasNuxtData: false,
            feeds: [],
          },
          jsonLdBlocks: [],
          openGraph: {},
          metaTags: {},
          feeds: [],
        },
      },
      fetched.html,
      {
        httpStatus: fetched.statusCode,
        transientHttpError: fetched.transientError || fetched.statusCode === 0,
      },
    );

    if (persistStore) {
      await persistStore.updateSiteStatus(blueprint.id, {
        status: 'degraded',
        lastCheckedAt: now,
        lastError: fetched.error ?? `HTTP ${fetched.statusCode}`,
      });
    }

    return {
      ok: false,
      siteId: blueprint.id,
      toolName,
      url: fetched.url,
      sourceMode: 'html',
      statusCode: fetched.statusCode,
      blueprintVersion: blueprint.version,
      data: null,
      itemCount: 0,
      healed: false,
      validation,
      error: fetched.error ?? `Upstream returned HTTP ${fetched.statusCode}`,
      errorKind: 'transient_http',
      durationMs: Date.now() - startedAt,
      executedAt: now,
    };
  }

  const allCapturedApis: CapturedApiEndpoint[] = [];
  mergeCapturedApis(allCapturedApis, fetched.capturedApis);

  const $ = cheerio.load(fetched.html);
  const extraction = extractToolData(fetched.html, tool, fetched.url, params, $);
  const allowEmptySearch = hasActiveSearchFilter(tool, params);
  const validation = validateExtraction(tool, extraction, fetched.html, {
    httpStatus: fetched.statusCode,
    allowEmptySearch,
  });

  const followPagination = async (
    activeTool: ToolSpec,
    initialExtraction: ExtractionOutput,
  ): Promise<{ data: unknown; itemCount: number; pagesFetched: number }> => {
    const requestedMaxPages = clampMaxPages(params.maxPages);
    const isListLike = activeTool.kind === 'collection' || activeTool.kind === 'search';
    const paginationSel = activeTool.paginationSelector;

    if (!isListLike || requestedMaxPages <= 1 || !paginationSel) {
      const count = Array.isArray(initialExtraction.data)
        ? initialExtraction.data.length
        : initialExtraction.rawItemCount;
      return {
        data: initialExtraction.data,
        itemCount: count,
        pagesFetched: 1,
      };
    }

    const visitedUrls = new Set<string>([fetched.url]);
    const combinedRawItems: Record<string, unknown>[] = [...initialExtraction.items];
    let pagesFetched = 1;
    let current$ = $;
    let currentUrl = fetched.url;

    while (pagesFetched < requestedMaxPages) {
      const nextUrl = resolveNextPageUrl(current$, paginationSel, currentUrl);
      if (!nextUrl || visitedUrls.has(nextUrl)) {
        break;
      }
      try {
        assertSafeUrl(nextUrl, { allowLocalhost });
      } catch {
        break;
      }
      visitedUrls.add(nextUrl);

      let nextFetched;
      try {
        nextFetched = await fetchPage(nextUrl, {
          ...baseFetchOptions,
          headers: {
            ...(getSameOriginHeaders(nextUrl, blueprint.origin, blueprint.headers) ?? {}),
            ...(options.fetchOptions?.headers ?? {}),
          },
          maxRetries: Math.min(baseFetchOptions.maxRetries ?? 1, 1),
        });
      } catch {
        break;
      }

      if (!nextFetched.ok || !nextFetched.html) {
        break;
      }

      mergeCapturedApis(allCapturedApis, nextFetched.capturedApis);
      const next$ = cheerio.load(nextFetched.html);
      const nextExtraction = extractToolData(
        nextFetched.html,
        activeTool,
        nextFetched.url,
        {},
        next$,
      );
      if (nextExtraction.items.length > 0) {
        combinedRawItems.push(...nextExtraction.items);
      }
      pagesFetched++;
      current$ = next$;
      currentUrl = nextFetched.url;
    }

    const filtered = applyClientFilters(combinedRawItems, activeTool, params);
    return {
      data: filtered,
      itemCount: filtered.length,
      pagesFetched,
    };
  };

  if (validation.valid) {
    if (persistStore && blueprint.status !== 'healthy' && blueprint.status !== 'healed') {
      await persistStore.updateSiteStatus(blueprint.id, {
        status: 'healthy',
        lastCheckedAt: now,
        lastError: undefined,
      });
    }
    const paginated = await followPagination(tool, extraction);
    return {
      ok: true,
      siteId: blueprint.id,
      toolName,
      url: fetched.url,
      sourceMode: 'html',
      statusCode: fetched.statusCode,
      blueprintVersion: blueprint.version,
      data: paginated.data,
      itemCount: paginated.itemCount,
      pagesFetched: paginated.pagesFetched,
      ...(allCapturedApis.length > 0 ? { capturedApis: allCapturedApis } : {}),
      healed: false,
      validation,
      durationMs: Date.now() - startedAt,
      executedAt: now,
    };
  }

  if (!autoHeal) {
    return {
      ok: false,
      siteId: blueprint.id,
      toolName,
      url: fetched.url,
      sourceMode: 'html',
      statusCode: fetched.statusCode,
      blueprintVersion: blueprint.version,
      data: extraction.data,
      itemCount: extraction.rawItemCount,
      pagesFetched: 1,
      ...(allCapturedApis.length > 0 ? { capturedApis: allCapturedApis } : {}),
      healed: false,
      validation,
      error: validation.issues.join('; ') || 'DOM extraction failed contract validation',
      errorKind: 'dom_drift',
      durationMs: Date.now() - startedAt,
      executedAt: now,
    };
  }

  const triggerReason =
    validation.issues.join('; ') || `Contract validation failed (${validation.failureKind})`;

  const healOutcome = await healToolOnHtml({
    blueprint,
    tool,
    html: fetched.html,
    url: fetched.url,
    triggerReason,
    store: persistStore,
    llmConfig: options.llmConfig ?? settings?.llm,
    llmFetchImpl: options.llmFetchImpl,
  });

  if (healOutcome.healed && healOutcome.updatedTool && healOutcome.updatedBlueprint) {
    const healedExtraction = extractToolData(
      fetched.html,
      healOutcome.updatedTool,
      fetched.url,
      params,
      $,
    );
    const healedValidation =
      healOutcome.validation ??
      validateExtraction(healOutcome.updatedTool, healedExtraction, fetched.html, {
        httpStatus: fetched.statusCode,
      });
    const paginated = await followPagination(healOutcome.updatedTool, healedExtraction);

    return {
      ok: true,
      siteId: blueprint.id,
      toolName,
      url: fetched.url,
      sourceMode: 'html',
      statusCode: fetched.statusCode,
      blueprintVersion: healOutcome.updatedBlueprint.version,
      data: paginated.data,
      itemCount: paginated.itemCount,
      pagesFetched: paginated.pagesFetched,
      ...(allCapturedApis.length > 0 ? { capturedApis: allCapturedApis } : {}),
      healed: true,
      healEvent: healOutcome.healEvent,
      validation: healedValidation,
      durationMs: Date.now() - startedAt,
      executedAt: now,
    };
  }

  return {
    ok: false,
    siteId: blueprint.id,
    toolName,
    url: fetched.url,
    sourceMode: 'html',
    statusCode: fetched.statusCode,
    blueprintVersion: blueprint.version,
    data: extraction.data,
    itemCount: extraction.rawItemCount,
    pagesFetched: 1,
    ...(allCapturedApis.length > 0 ? { capturedApis: allCapturedApis } : {}),
    healed: false,
    healEvent: healOutcome.healEvent,
    validation,
    error: `Extraction failed and self-healing could not recover: ${triggerReason}`,
    errorKind: 'dom_drift',
    durationMs: Date.now() - startedAt,
    executedAt: now,
  };
}

export async function checkSiteHealth(
  options: CheckSiteHealthOptions,
): Promise<HealthCheckResult> {
  const startedAt = Date.now();
  let currentBlueprint = options.blueprint;
  const toolResults: ToolHealthSummary[] = [];
  let healedAny = false;
  let anyFailed = false;
  let allTransient = true;

  for (const tool of currentBlueprint.tools) {
    if (options.store) {
      const fresh = await options.store.getSite(currentBlueprint.id);
      if (fresh) currentBlueprint = fresh;
    }

    const res = await executeTool({
      blueprint: currentBlueprint,
      toolName: tool.name,
      params: {},
      store: options.store,
      autoHeal: options.autoHeal ?? true,
      allowLocalhost: options.allowLocalhost,
      llmConfig: options.llmConfig,
      fetchOptions: options.fetchOptions,
      llmFetchImpl: options.llmFetchImpl,
    });

    if (res.healed) {
      healedAny = true;
      if (options.store) {
        const fresh = await options.store.getSite(currentBlueprint.id);
        if (fresh) currentBlueprint = fresh;
      }
    }

    if (!res.ok) {
      anyFailed = true;
      if (res.errorKind !== 'transient_http') {
        allTransient = false;
      }
    }

    toolResults.push({
      toolName: tool.name,
      ok: res.ok,
      healed: res.healed,
      itemCount: res.itemCount,
      ...(res.error ? { error: res.error } : {}),
      ...(res.healEvent ? { healEventId: res.healEvent.id } : {}),
    });
  }

  const checkedAt = new Date().toISOString();
  const status: SiteStatus = anyFailed
    ? allTransient
      ? 'degraded'
      : 'broken'
    : healedAny
      ? 'healed'
      : 'healthy';

  if (options.store) {
    const firstErr = toolResults.find((t) => !t.ok)?.error;
    await options.store.updateSiteStatus(currentBlueprint.id, {
      status,
      lastCheckedAt: checkedAt,
      ...(healedAny ? { lastHealedAt: checkedAt } : {}),
      lastError: anyFailed ? firstErr : undefined,
    });
  }

  return {
    siteId: currentBlueprint.id,
    siteName: currentBlueprint.name,
    status,
    checkedAt,
    durationMs: Date.now() - startedAt,
    blueprintVersion: currentBlueprint.version,
    healedAny,
    toolResults,
  };
}
