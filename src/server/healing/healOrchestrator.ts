import crypto from 'node:crypto';
import * as cheerio from 'cheerio';
import type {
  CapturedApiEndpoint,
  HealAttempt,
  HealEvent,
  HealTier,
  LlmProviderConfig,
  RevisionSource,
  SelectorDiff,
  SiteBlueprint,
  ToolSpec,
  ValidationResult,
} from '../../shared/types.js';
import type { DnsLookupFn, FetchOptions } from '../discovery/fetcher.js';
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
import { mergeCapturedApis, preserveOrHealPagination } from './paginationRunner.js';
import { runTier1Fallback } from './tier1Fallback.js';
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
}

export interface HealToolDirectResult {
  healed: boolean;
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
  llmConfig?: LlmProviderConfig;
  llmFetchImpl?: typeof fetch;
  isFilteredSearch?: boolean;
}

export interface HealJsonToolDirectResult extends HealToolDirectResult {
  rediscoveredPayload?: unknown;
  rediscoveredUrl?: string;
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
      { isFilteredSearch: options.isFilteredSearch },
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

  const tier1 = runTier1Fallback($, html, tool, url, structured);
  const t1Won = evaluateHtmlCandidate(1, tier1);

  if (!t1Won) {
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

  const now = new Date().toISOString();
  const eventId = `heal_${crypto.randomUUID().slice(0, 12)}`;

  if (repairedTool && winningTier && winningCanary) {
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
      canaryPassed: true,
      canaryNotes: winningCanary.notes,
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
      extraction: winningExtraction ?? extractToolData(html, repairedTool, url, {}, $),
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
        ? `Canary rejected heal for "${tool.name}": ${lastCanaryRejection.notes.join('; ')}`
        : `Self-healing failed for "${tool.name}": ${triggerReason}`,
    });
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
      { isFilteredSearch: options.isFilteredSearch },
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
      siteUrl: blueprint.url,
      tool,
      headers: options.headers,
      allowLocalhost: options.allowLocalhost,
      timeoutMs: options.timeoutMs,
      storageState: options.storageState,
      headlessAdapter: options.headlessAdapter,
      fetchImpl: options.fetchImpl,
      lookupImpl: options.lookupImpl,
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

  const now = new Date().toISOString();
  const eventId = `heal_${crypto.randomUUID().slice(0, 12)}`;

  if (repairedTool && winningTier && winningCanary) {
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
      canaryPassed: true,
      canaryNotes: winningCanary.notes,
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
      extraction:
        winningExtraction ?? extractJsonToolData(activePayload, repairedTool, activeUrl, {}),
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
