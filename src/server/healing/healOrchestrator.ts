import crypto from 'node:crypto';
import * as cheerio from 'cheerio';
import { effectOf } from '../../shared/requests.js';
import { pageUrlOf } from '../../shared/siteTree.js';
import type {
  CapturedApiEndpoint,
  HealAttempt,
  HealEvent,
  HealPolicy,
  HealTier,
  LlmProviderConfig,
  RevisionSource,
  SelectorDiff,
  SiteBlueprint,
  ToolSpec,
  ValidationResult,
} from '../../shared/types.js';
import type { DnsLookupFn, FetchOptions, UrlCheck } from '../discovery/fetcher.js';
import { extractStructuredData } from '../discovery/structuredExtractor.js';
import type { BlueprintStore } from '../store/blueprintStore.js';
import type { PlaywrightStorageState } from '../store/sessionVault.js';
import { verifyHealCanary, type CanaryVerificationResult } from './canaryVerifier.js';
import {
  extractJsonToolData,
  extractToolData,
  type ExtractionOutput,
} from './contractValidator.js';
import {
  runTier1JsonFallback,
  runTier25EndpointRediscovery,
  runTier2JsonHealer,
  runTier3JsonLlmHealer,
} from './jsonHealer.js';
import { deepClone } from './jsonPathMapper.js';
import type { QuietRepair } from './quietChange.js';
import { mergeCapturedApis, preserveOrHealPagination } from './paginationRunner.js';
import { hasCustomUrlOverride, isPatternTool } from './toolUrlBuilder.js';
import { saveRepair } from './saveRepair.js';
import { runTier1Fallback } from './tier1Fallback.js';
import type { KnownItem } from './knownItem.js';
import { runTier2Synthesizer } from './tier2Synthesizer.js';
import { runTier3LlmHealer } from './tier3LlmHealer.js';

export interface HealToolDirectOptions {
  blueprint: SiteBlueprint;
  tool: ToolSpec;
  html: string;
  url: string;
  triggerReason: string;
  store?: BlueprintStore;
  llmConfig?: LlmProviderConfig;
  llmFetchImpl?: typeof fetch;
  isFilteredSearch?: boolean;
  known?: KnownItem;
  beforeData?: unknown;
  healPolicy?: HealPolicy;
  quietRepair?: QuietRepair;
}

export interface HealToolDirectResult {
  healed: boolean;
  pending?: boolean;
  updatedBlueprint?: SiteBlueprint;
  updatedTool?: ToolSpec;
  healEvent: HealEvent;
  extraction?: ExtractionOutput;
  validation?: ValidationResult;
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
  storageState?: PlaywrightStorageState;
  headlessAdapter?: FetchOptions['headlessAdapter'];
  fetchImpl?: typeof fetch;
  lookupImpl?: DnsLookupFn;
  checkUrl?: UrlCheck;
  llmConfig?: LlmProviderConfig;
  llmFetchImpl?: typeof fetch;
  isFilteredSearch?: boolean;
  known?: KnownItem;
  beforeData?: unknown;
  healPolicy?: HealPolicy;
  quietRepair?: QuietRepair;
}

export interface HealJsonToolDirectResult extends HealToolDirectResult {
  rediscoveredPayload?: unknown;
  rediscoveredUrl?: string;
}

function truncateSampleString(value: string, maxStrLen: number): string {
  if (value.length <= maxStrLen) return value;
  if (maxStrLen <= 3) return value.slice(0, Math.max(0, maxStrLen));
  return `${value.slice(0, maxStrLen - 3)}...`;
}

function compactSampleValue(value: unknown, maxStrLen: number, depth: number): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return truncateSampleString(value, maxStrLen);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    if (depth >= 2) {
      return truncateSampleString(JSON.stringify(value), maxStrLen);
    }
    return value.slice(0, 5).map((item) => compactSampleValue(item, maxStrLen, depth + 1));
  }
  if (typeof value === 'object') {
    if (depth >= 2) {
      return truncateSampleString(JSON.stringify(value), maxStrLen);
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      out[k] = compactSampleValue(v, maxStrLen, depth + 1);
    }
    return out;
  }
  return truncateSampleString(String(value), maxStrLen);
}

export function compactHealSamples(
  data: unknown,
  maxRows = 2,
  maxStrLen = 120,
): Record<string, unknown>[] {
  if (data === null || data === undefined || maxRows <= 0) {
    return [];
  }
  const safeMaxRows = Math.max(0, Math.floor(maxRows));
  const safeMaxStrLen = Math.max(1, Math.floor(maxStrLen));

  const toRow = (entry: unknown): Record<string, unknown> | undefined => {
    if (entry === null || entry === undefined) return undefined;
    if (typeof entry === 'object' && !Array.isArray(entry)) {
      const compact = compactSampleValue(entry, safeMaxStrLen, 0) as Record<string, unknown>;
      return Object.keys(compact).length > 0 ? compact : undefined;
    }
    return { value: compactSampleValue(entry, safeMaxStrLen, 0) };
  };

  if (Array.isArray(data)) {
    const rows: Record<string, unknown>[] = [];
    for (const item of data) {
      if (rows.length >= safeMaxRows) break;
      const row = toRow(item);
      if (row) rows.push(row);
    }
    return rows;
  }

  const single = toRow(data);
  return single ? [single] : [];
}

function tierToRevisionSource(tier: HealTier): RevisionSource {
  if (tier === 1) return 'heal_tier1';
  if (tier === 2) return 'heal_tier2';
  return 'heal_tier3';
}

export async function toolExists(
  store: BlueprintStore,
  siteId: string,
  { id, name }: ToolSpec,
): Promise<boolean> {
  const site = await store.getSite(siteId);
  return Boolean(site?.tools.some((tool) => tool.id === id && tool.name === name));
}

export function describeProposal(
  tool: ToolSpec,
  params: Record<string, unknown>,
  healEvent: HealEvent | undefined,
  queued: boolean,
): { healEvent?: HealEvent; pendingHealEvent?: HealEvent; error: string } {
  if (queued) {
    return {
      healEvent,
      pendingHealEvent: healEvent,
      error: 'Drift detected — heal proposal queued for approval',
    };
  }
  const advice =
    isPatternTool(tool) && hasCustomUrlOverride(tool, params)
      ? '. Running the tool with its default values queues it for approval'
      : '';
  return { healEvent, error: `Drift detected — repair not saved${advice}` };
}

const DISCARDED = {
  removed: 'The tool was removed while it was being repaired',
  changed: 'The tool was changed while it was being repaired, so the repair was not saved',
};

function discardHeal(
  blueprint: SiteBlueprint,
  tool: ToolSpec,
  attempts: HealAttempt[],
  startedAt: number,
  why: keyof typeof DISCARDED = 'removed',
): HealToolDirectResult {
  return {
    healed: false,
    healEvent: {
      id: `heal_${crypto.randomUUID().slice(0, 12)}`,
      siteId: blueprint.id,
      toolName: tool.name,
      timestamp: new Date().toISOString(),
      status: 'failed',
      confidence: 0,
      fromVersion: blueprint.version,
      triggerReason: DISCARDED[why],
      diffs: [],
      attempts,
      durationMs: Date.now() - startedAt,
    },
  };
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
  let winningExtraction: ExtractionOutput | undefined;
  let winningCanary: CanaryVerificationResult | undefined;
  let lastCanaryRejection: CanaryVerificationResult | undefined;

  const evaluateHtmlCandidate = (
    tier: HealTier,
    candidate: {
      succeeded: boolean;
      repairedTool?: ToolSpec;
      diffs: SelectorDiff[];
      validation?: ValidationResult;
      confidence: number;
      attempt: HealAttempt;
    },
  ): boolean => {
    attempts.push(candidate.attempt);
    if (!candidate.succeeded || !candidate.repairedTool) return false;

    const extraction = extractToolData(html, candidate.repairedTool, url, {}, $);
    const canary = verifyHealCanary(
      tool,
      candidate.repairedTool,
      extraction.items,
      candidate.validation,
      candidate.confidence,
      { isFilteredSearch: options.isFilteredSearch, known: options.known },
    );

    if (!canary.passed) {
      lastCanaryRejection = canary;
      candidate.attempt.succeeded = false;
      candidate.attempt.reason = `${candidate.attempt.reason}; Canary rejected: ${canary.notes.join('; ')}`;
      return false;
    }

    winningTier = tier;
    repairedTool = candidate.repairedTool;
    winningDiffs = candidate.diffs;
    winningValidation = candidate.validation;
    winningConfidence = candidate.confidence;
    winningExtraction = extraction;
    winningCanary = canary;
    return true;
  };

  const { quietRepair } = options;
  const t1Won = quietRepair
    ? evaluateHtmlCandidate(2, quietRepair)
    : evaluateHtmlCandidate(1, runTier1Fallback($, html, tool, url, structured));

  if (!t1Won && !quietRepair) {
    const tier2 = runTier2Synthesizer($, html, tool, url);
    const t2Won = evaluateHtmlCandidate(2, tier2);

    if (!t2Won) {
      const effectiveLlmConfig: LlmProviderConfig =
        options.llmConfig ??
        (store ? (await store.getSettings()).llm : { provider: 'none', enabled: false });

      const tier3 = await runTier3LlmHealer($, html, tool, url, {
        llmConfig: effectiveLlmConfig,
        fetchImpl: options.llmFetchImpl,
      });
      evaluateHtmlCandidate(3, tier3);
    }
  }

  if (store && !(await toolExists(store, blueprint.id, tool))) {
    return discardHeal(blueprint, tool, attempts, startedAt);
  }

  const now = new Date().toISOString();
  const eventId = `heal_${crypto.randomUUID().slice(0, 12)}`;
  const effectivePolicy: HealPolicy = options.healPolicy ?? blueprint.healPolicy ?? 'auto';
  const rawBeforeData =
    options.beforeData !== undefined
      ? options.beforeData
      : extractToolData(html, tool, url, {}, $).data;
  const samplesOf = (data: unknown) => (effectOf(tool) === 'changes' ? [] : compactHealSamples(data));
  const beforeSamples = samplesOf(rawBeforeData);

  if (repairedTool && winningTier && winningCanary) {
    preserveOrHealPagination($, tool, repairedTool, url);
    const afterExtraction = winningExtraction ?? extractToolData(html, repairedTool, url, {}, $);
    const afterSamples = samplesOf(afterExtraction.data);

    if (effectivePolicy === 'propose') {
      const pendingEvent: HealEvent = {
        id: eventId,
        siteId: blueprint.id,
        toolName: tool.name,
        timestamp: now,
        status: 'pending',
        winningTier,
        confidence: winningConfidence,
        fromVersion: blueprint.version,
        triggerReason,
        diffs: winningDiffs,
        attempts,
        validationSummary: winningValidation,
        canaryPassed: true,
        canaryNotes: winningCanary.notes,
        beforeSamples,
        afterSamples,
        proposedTool: deepClone(repairedTool),
        durationMs: Date.now() - startedAt,
      };

      if (store) {
        await store.appendHealEvent({ ...pendingEvent, baseTool: tool });
      }

      return {
        healed: false,
        pending: true,
        healEvent: pendingEvent,
      };
    }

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

    if (store) {
      const repair = { base: tool, repaired: repairedTool, diffs: winningDiffs };
      const saved = await saveRepair(store, blueprint.id, repair, (diffs) => ({
        ...(effectOf(tool) === 'reads'
          ? { status: 'healed', lastCheckedAt: now, clearLastError: true }
          : {}),
        lastHealedAt: now,
        reason: `Auto-healed "${tool.name}" via Tier ${winningTier} (${diffs.length} selector update(s))`,
        source: tierToRevisionSource(winningTier!),
        healEventId: eventId,
      }));
      if (typeof saved === 'string') return discardHeal(blueprint, tool, attempts, startedAt, saved);
      ({ blueprint: updatedBlueprint, fromVersion, toVersion, diffs: winningDiffs } = saved);
      winningCanary.notes.push(...saved.notes);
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
      canaryPassed: true,
      canaryNotes: winningCanary.notes,
      beforeSamples,
      afterSamples,
      durationMs: Date.now() - startedAt,
    };

    if (store) {
      await store.appendHealEvent(healEvent);
    }

    return {
      healed: true,
      updatedBlueprint,
      updatedTool: repairedTool,
      healEvent,
      extraction: afterExtraction,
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
    ...(beforeSamples.length > 0 ? { beforeSamples } : {}),
    ...(lastCanaryRejection
      ? { canaryPassed: false, canaryNotes: lastCanaryRejection.notes }
      : {}),
    durationMs: Date.now() - startedAt,
  };

  if (store) {
    await store.appendHealEvent(failedEvent);
    if (effectOf(tool) === 'reads') {
      await store.updateSiteStatus(blueprint.id, {
        status: 'broken',
        lastCheckedAt: now,
        lastError: lastCanaryRejection
          ? `Canary rejected heal for "${tool.name}": ${lastCanaryRejection.notes.join('; ')}`
          : `Self-healing failed for "${tool.name}": ${triggerReason}`,
      });
    }
  }

  return {
    healed: false,
    healEvent: failedEvent,
  };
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
  let winningExtraction: ExtractionOutput | undefined;
  let winningCanary: CanaryVerificationResult | undefined;
  let lastCanaryRejection: CanaryVerificationResult | undefined;
  let activePayload: unknown = options.jsonPayload;
  let activeUrl = url;
  let rediscoveredApis: CapturedApiEndpoint[] | undefined;

  const evaluateJsonCandidate = (
    tier: HealTier,
    candidate: {
      succeeded: boolean;
      repairedTool?: ToolSpec;
      diffs: SelectorDiff[];
      validation?: ValidationResult;
      confidence: number;
      attempt: HealAttempt;
    },
    payload: unknown,
    candUrl: string,
  ): boolean => {
    attempts.push(candidate.attempt);
    if (!candidate.succeeded || !candidate.repairedTool) return false;

    const extraction = extractJsonToolData(payload, candidate.repairedTool, candUrl, {});
    const canary = verifyHealCanary(
      tool,
      candidate.repairedTool,
      extraction.items,
      candidate.validation,
      candidate.confidence,
      { isFilteredSearch: options.isFilteredSearch, known: options.known },
    );

    if (!canary.passed) {
      lastCanaryRejection = canary;
      candidate.attempt.succeeded = false;
      candidate.attempt.reason = `${candidate.attempt.reason}; Canary rejected: ${canary.notes.join('; ')}`;
      return false;
    }

    winningTier = tier;
    repairedTool = candidate.repairedTool;
    winningDiffs = candidate.diffs;
    winningValidation = candidate.validation;
    winningConfidence = candidate.confidence;
    winningExtraction = extraction;
    winningCanary = canary;
    activePayload = payload;
    activeUrl = candUrl;
    return true;
  };

  const isEndpointGone = options.httpStatus === 404 || options.httpStatus === 410;

  if (isEndpointGone) {
    const tier25 = await runTier25EndpointRediscovery({
      siteUrl: pageUrlOf(blueprint, tool),
      tool,
      headers: options.headers,
      allowLocalhost: options.allowLocalhost,
      timeoutMs: options.timeoutMs,
      storageState: options.storageState,
      headlessAdapter: options.headlessAdapter,
      fetchImpl: options.fetchImpl,
      lookupImpl: options.lookupImpl,
      checkUrl: options.checkUrl,
    });
    if (tier25.capturedApis && tier25.capturedApis.length > 0) {
      rediscoveredApis = tier25.capturedApis;
    }
    evaluateJsonCandidate(
      2,
      tier25,
      tier25.rediscoveredPayload,
      tier25.rediscoveredUrl ?? tier25.repairedTool?.urlTemplate ?? url,
    );
  } else if (options.quietRepair) {
    evaluateJsonCandidate(2, options.quietRepair, options.jsonPayload, url);
  } else {
    const tier1 = runTier1JsonFallback(options.jsonPayload, tool, url);
    const t1Won = evaluateJsonCandidate(1, tier1, options.jsonPayload, url);

    if (!t1Won) {
      const tier2 = runTier2JsonHealer(options.jsonPayload, tool, url);
      const t2Won = evaluateJsonCandidate(2, tier2, options.jsonPayload, url);

      if (!t2Won) {
        const effectiveLlmConfig: LlmProviderConfig =
          options.llmConfig ??
          (store ? (await store.getSettings()).llm : { provider: 'none', enabled: false });

        const tier3 = await runTier3JsonLlmHealer(options.jsonPayload, tool, url, {
          llmConfig: effectiveLlmConfig,
          fetchImpl: options.llmFetchImpl,
        });
        evaluateJsonCandidate(3, tier3, options.jsonPayload, url);
      }
    }
  }

  if (store && !(await toolExists(store, blueprint.id, tool))) {
    return discardHeal(blueprint, tool, attempts, startedAt);
  }

  const now = new Date().toISOString();
  const eventId = `heal_${crypto.randomUUID().slice(0, 12)}`;
  const effectivePolicy: HealPolicy = options.healPolicy ?? blueprint.healPolicy ?? 'auto';
  const rawBeforeData =
    options.beforeData !== undefined
      ? options.beforeData
      : options.jsonPayload !== undefined
        ? extractJsonToolData(options.jsonPayload, tool, url, {}).data
        : undefined;
  const beforeSamples = compactHealSamples(rawBeforeData);

  if (repairedTool && winningTier && winningCanary) {
    const afterExtraction =
      winningExtraction ?? extractJsonToolData(activePayload, repairedTool, activeUrl, {});
    const afterSamples = compactHealSamples(afterExtraction.data);

    if (effectivePolicy === 'propose') {
      const pendingEvent: HealEvent = {
        id: eventId,
        siteId: blueprint.id,
        toolName: tool.name,
        timestamp: now,
        status: 'pending',
        winningTier,
        confidence: winningConfidence,
        fromVersion: blueprint.version,
        triggerReason,
        diffs: winningDiffs,
        attempts,
        validationSummary: winningValidation,
        canaryPassed: true,
        canaryNotes: winningCanary.notes,
        beforeSamples,
        afterSamples,
        proposedTool: deepClone(repairedTool),
        durationMs: Date.now() - startedAt,
      };

      if (store) {
        await store.appendHealEvent({ ...pendingEvent, baseTool: tool });
      }

      return {
        healed: false,
        pending: true,
        healEvent: pendingEvent,
      };
    }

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
    if (store) {
      const repair = { base: tool, repaired: repairedTool, diffs: winningDiffs };
      const saved = await saveRepair(store, blueprint.id, repair, (diffs) => ({
        capturedApis: rediscoveredApis,
        status: 'healed',
        lastHealedAt: now,
        lastCheckedAt: now,
        clearLastError: true,
        reason: `Auto-healed JSON API "${tool.name}" via ${label} (${diffs.length} update(s))`,
        source: tierToRevisionSource(winningTier!),
        healEventId: eventId,
      }));
      if (typeof saved === 'string') return discardHeal(blueprint, tool, attempts, startedAt, saved);
      ({ blueprint: updatedBlueprint, fromVersion, toVersion, diffs: winningDiffs } = saved);
      winningCanary.notes.push(...saved.notes);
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
      canaryPassed: true,
      canaryNotes: winningCanary.notes,
      beforeSamples,
      afterSamples,
      durationMs: Date.now() - startedAt,
    };

    if (store) {
      await store.appendHealEvent(healEvent);
    }

    return {
      healed: true,
      updatedBlueprint,
      updatedTool: repairedTool,
      healEvent,
      extraction: afterExtraction,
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
    ...(beforeSamples.length > 0 ? { beforeSamples } : {}),
    ...(lastCanaryRejection
      ? { canaryPassed: false, canaryNotes: lastCanaryRejection.notes }
      : {}),
    durationMs: Date.now() - startedAt,
  };

  if (store) {
    await store.appendHealEvent(failedEvent);
    await store.updateSiteStatus(blueprint.id, {
      status: 'broken',
      lastCheckedAt: now,
      lastError: lastCanaryRejection
        ? `Canary rejected JSON API heal for "${tool.name}": ${lastCanaryRejection.notes.join('; ')}`
        : `JSON API self-healing failed for "${tool.name}": ${triggerReason}`,
    });
  }

  return {
    healed: false,
    healEvent: failedEvent,
  };
}
