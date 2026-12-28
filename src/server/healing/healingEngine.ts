import crypto from 'node:crypto';
import * as cheerio from 'cheerio';
import type {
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
import { fetchPage, UnsafeUrlError, type FetchOptions } from '../discovery/fetcher.js';
import { extractStructuredData } from '../discovery/structuredExtractor.js';
import type { BlueprintStore } from '../store/blueprintStore.js';
import {
  extractToolData,
  validateExtraction,
  type ExtractionOutput,
} from './contractValidator.js';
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

export function buildToolRequestUrl(
  tool: ToolSpec,
  params: Record<string, unknown> = {},
): string {
  // Explicit URL override param (e.g. for detail pages)
  const urlParam = tool.params.find((p) => p.in === 'url');
  if (urlParam && typeof params[urlParam.name] === 'string' && params[urlParam.name]) {
    return String(params[urlParam.name]);
  }

  let template = tool.urlTemplate;
  // Substitute {param} placeholders in path/template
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

  // Tier 1: Fallback selectors + structured metadata
  const tier1 = runTier1Fallback($, html, tool, url, structured);
  attempts.push(tier1.attempt);
  if (tier1.succeeded && tier1.repairedTool) {
    winningTier = 1;
    repairedTool = tier1.repairedTool;
    winningDiffs = tier1.diffs;
    winningValidation = tier1.validation;
    winningConfidence = tier1.confidence;
  }

  // Tier 2: Zero-API-key deterministic semantic fingerprint DOM re-synthesis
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

  // Tier 3: Optional LLM repair (if configured and enabled)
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
    const nextVersion = blueprint.version + 1;
    const updatedBlueprint = deepClone(blueprint);
    const toolIdx = updatedBlueprint.tools.findIndex((t) => t.name === tool.name);
    repairedTool.lastVerifiedAt = now;
    if (toolIdx >= 0) {
      updatedBlueprint.tools[toolIdx] = repairedTool;
    }
    updatedBlueprint.version = nextVersion;
    updatedBlueprint.status = 'healed';
    updatedBlueprint.lastHealedAt = now;
    updatedBlueprint.lastCheckedAt = now;
    updatedBlueprint.updatedAt = now;
    delete updatedBlueprint.lastError;

    const healEvent: HealEvent = {
      id: eventId,
      siteId: blueprint.id,
      toolName: tool.name,
      timestamp: now,
      status: 'healed',
      winningTier,
      confidence: winningConfidence,
      fromVersion: blueprint.version,
      toVersion: nextVersion,
      triggerReason,
      diffs: winningDiffs,
      attempts,
      validationSummary: winningValidation,
      durationMs: Date.now() - startedAt,
    };

    if (store) {
      await store.saveSite(updatedBlueprint, {
        reason: `Auto-healed "${tool.name}" via Tier ${winningTier} (${winningDiffs.length} selector update(s))`,
        source: tierToRevisionSource(winningTier),
        healEventId: eventId,
        createRevision: true,
      });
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

  // All healing tiers failed (e.g., maintenance / empty page or irreconcilable change)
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

export async function executeTool(options: ExecuteToolOptions): Promise<ExecutionResult> {
  const startedAt = Date.now();
  const { blueprint, toolName, params = {}, store } = options;
  const autoHeal = options.skipHealing ? false : (options.autoHeal ?? true);
  const persistStore = options.dryRun ? undefined : store;
  const now = new Date().toISOString();

  const tool = blueprint.tools.find((t) => t.name === toolName);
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

  let fetched;
  try {
    fetched = await fetchPage(targetUrl, {
      timeoutMs: options.fetchOptions?.timeoutMs ?? settings?.defaultTimeoutMs ?? 12000,
      maxRetries: options.fetchOptions?.maxRetries ?? settings?.maxRetries ?? 2,
      retryDelayMs: options.fetchOptions?.retryDelayMs,
      headers: {
        ...(blueprint.headers ?? {}),
        ...(options.fetchOptions?.headers ?? {}),
      },
      allowLocalhost,
      useHeadless: options.fetchOptions?.useHeadless,
      headlessAdapter: options.fetchOptions?.headlessAdapter,
      fetchImpl: options.fetchOptions?.fetchImpl,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const errorKind = err instanceof UnsafeUrlError ? 'invalid_input' : 'transient_http';
    return {
      ok: false,
      siteId: blueprint.id,
      toolName,
      url: targetUrl,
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

  // Distinguish transient HTTP failures (5xx, 429, 408, timeout, network) from DOM drift:
  // NEVER mutate the blueprint on transient upstream errors!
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

  // Run primary extraction & contract validation
  const $ = cheerio.load(fetched.html);
  const extraction = extractToolData(fetched.html, tool, fetched.url, params, $);
  const validation = validateExtraction(tool, extraction, fetched.html, {
    httpStatus: fetched.statusCode,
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
      statusCode: fetched.statusCode,
      blueprintVersion: blueprint.version,
      data: extraction.data,
      itemCount,
      healed: false,
      validation,
      durationMs: Date.now() - startedAt,
      executedAt: now,
    };
  }

  // Contract validation failed -> DOM drift detected!
  if (!autoHeal) {
    return {
      ok: false,
      siteId: blueprint.id,
      toolName,
      url: fetched.url,
      statusCode: fetched.statusCode,
      blueprintVersion: blueprint.version,
      data: extraction.data,
      itemCount: extraction.rawItemCount,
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
    // Re-extract with user's original params (limit, query filter, etc.)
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
    const itemCount = Array.isArray(healedExtraction.data)
      ? healedExtraction.data.length
      : healedExtraction.rawItemCount;

    return {
      ok: true,
      siteId: blueprint.id,
      toolName,
      url: fetched.url,
      statusCode: fetched.statusCode,
      blueprintVersion: healOutcome.updatedBlueprint.version,
      data: healedExtraction.data,
      itemCount,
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
    statusCode: fetched.statusCode,
    blueprintVersion: blueprint.version,
    data: extraction.data,
    itemCount: extraction.rawItemCount,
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
    // Re-read latest blueprint in case a previous tool healed and bumped version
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
