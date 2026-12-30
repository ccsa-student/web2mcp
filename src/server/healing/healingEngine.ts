import * as cheerio from 'cheerio';
import type {
  CapturedApiEndpoint,
  ExecutionResult,
  HealPolicy,
  HealthCheckResult,
  LlmProviderConfig,
  SiteBlueprint,
  SiteStatus,
  ToolHealthSummary,
  ToolSpec,
} from '../../shared/types.js';
import {
  fetchPage,
  getSameOriginHeaders,
  UnsafeUrlError,
  type FetchOptions,
} from '../discovery/fetcher.js';
import type { BlueprintStore } from '../store/blueprintStore.js';
import type { SessionVault } from '../store/sessionVault.js';
import { executeActionTool } from './actionExecutor.js';
import {
  attachCookieHeader,
  buildAuthExpiredResult,
  buildBotBlockedResult,
  buildSameOriginSessionCookie,
  hasPasswordLoginWall,
  isAuthProtectedSite,
  isBotChallengePage,
  isRedirectedToAuthUrl,
  resolveSessionContext,
} from './authGuard.js';
import { extractToolData, validateExtraction } from './contractValidator.js';
import { healToolOnHtml, healToolOnJson } from './healOrchestrator.js';
import { executeJsonApiTool } from './jsonApiExecutor.js';
import {
  mergeCapturedApis,
  resolveHeadlessScrollPasses,
  runHtmlPagination,
} from './paginationRunner.js';
import {
  buildResponseCacheKey,
  createToolResponseCache,
  toolResponseCache,
  ToolResponseCache,
} from './responseCache.js';
import {
  buildToolRequestUrl,
  hasActiveSearchFilter,
  hasCustomUrlOverride,
} from './toolUrlBuilder.js';

export { buildToolRequestUrl } from './toolUrlBuilder.js';
export {
  buildResponseCacheKey,
  createToolResponseCache,
  toolResponseCache,
  ToolResponseCache,
} from './responseCache.js';
export {
  compactHealSamples,
  healToolOnHtml,
  healToolOnJson,
  type HealJsonToolDirectOptions,
  type HealJsonToolDirectResult,
  type HealToolDirectOptions,
  type HealToolDirectResult,
} from './healOrchestrator.js';

export interface ExecuteToolOptions {
  blueprint: SiteBlueprint;
  toolName: string;
  params?: Record<string, unknown>;
  store?: BlueprintStore;
  sessionVault?: SessionVault;
  autoHeal?: boolean;
  skipHealing?: boolean;
  dryRun?: boolean;
  allowLocalhost?: boolean;
  skipCache?: boolean;
  responseCache?: ToolResponseCache;
  llmConfig?: LlmProviderConfig;
  fetchOptions?: Partial<FetchOptions>;
  llmFetchImpl?: typeof fetch;
}

export interface CheckSiteHealthOptions {
  blueprint: SiteBlueprint;
  store?: BlueprintStore;
  sessionVault?: SessionVault;
  autoHeal?: boolean;
  allowLocalhost?: boolean;
  llmConfig?: LlmProviderConfig;
  fetchOptions?: Partial<FetchOptions>;
  llmFetchImpl?: typeof fetch;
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
      sessionVault: options.sessionVault,
      autoHeal: options.skipHealing ? false : (options.autoHeal ?? true),
      dryRun: options.dryRun || isCustomUrl,
      allowLocalhost,
      skipCache: true,
      responseCache: options.responseCache,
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

export async function executeTool(options: ExecuteToolOptions): Promise<ExecutionResult> {
  return executeToolInternal(options, true);
}

async function executeToolInternal(
  options: ExecuteToolOptions,
  allowFallback: boolean,
): Promise<ExecutionResult> {
  const startedAt = Date.now();
  const { blueprint, toolName, params = {}, store } = options;
  const effectiveHealPolicy: HealPolicy = blueprint.healPolicy ?? 'auto';
  const autoHeal =
    effectiveHealPolicy === 'off'
      ? false
      : options.skipHealing
        ? false
        : (options.autoHeal ?? true);
  const activeCache = options.responseCache ?? toolResponseCache;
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
  const defaultTimeoutMs = settings?.defaultTimeoutMs ?? 12000;
  const defaultMaxRetries = settings?.maxRetries ?? 2;
  const sessionCtx = await resolveSessionContext(options.sessionVault, blueprint);
  const isAuthProtected = isAuthProtectedSite(blueprint, sessionCtx);

  const cacheTtlSeconds = tool.cacheTtlSeconds ?? 0;
  const canReadCache =
    cacheTtlSeconds > 0 && !options.skipCache && !options.dryRun && tool.kind !== 'action';
  const canWriteCache = cacheTtlSeconds > 0 && !options.dryRun && tool.kind !== 'action';
  const cacheKey =
    canReadCache || canWriteCache
      ? buildResponseCacheKey({
          siteId: blueprint.id,
          siteVersion: blueprint.version,
          toolName: tool.name,
          params,
          hasSession: sessionCtx.hasSession,
        })
      : '';

  if (canReadCache) {
    const cached = activeCache.get(cacheKey);
    if (cached) {
      return {
        ...cached.result,
        cached: true,
        cacheAgeMs: cached.ageMs,
        durationMs: 0,
      };
    }
  }

  if (tool.kind === 'action') {
    return executeActionTool({
      blueprint,
      tool,
      targetUrl,
      params,
      allowLocalhost,
      timeoutMs: options.fetchOptions?.timeoutMs ?? Math.max(defaultTimeoutMs, 20000),
      autoHeal,
      healPolicy: effectiveHealPolicy,
      responseCache: activeCache,
      persistStore,
      fetchOptions: options.fetchOptions,
      llmConfig: options.llmConfig ?? settings?.llm,
      llmFetchImpl: options.llmFetchImpl,
      sessionCtx,
      startedAt,
      now,
      healHtml: healToolOnHtml,
    });
  }

  if (tool.sourceMode === 'json_api') {
    const jsonResult = await executeJsonApiTool({
      blueprint,
      tool,
      targetUrl,
      params,
      allowLocalhost,
      defaultTimeoutMs,
      defaultMaxRetries,
      autoHeal,
      healPolicy: effectiveHealPolicy,
      responseCache: activeCache,
      persistStore,
      fetchOptions: options.fetchOptions,
      llmConfig: options.llmConfig ?? settings?.llm,
      llmFetchImpl: options.llmFetchImpl,
      sessionVault: options.sessionVault,
      sessionCtx,
      startedAt,
      now,
      allowFallback,
      tryDomFallback: () =>
        tryDomFallback(
          options,
          tool,
          allowFallback,
          persistStore,
          startedAt,
          now,
          allowLocalhost,
        ),
      healJson: healToolOnJson,
    });
    if (jsonResult.healed) {
      activeCache.invalidateSite(blueprint.id);
    } else if (jsonResult.ok && canWriteCache) {
      activeCache.set(cacheKey, jsonResult, cacheTtlSeconds);
    }
    return jsonResult;
  }

  let isSameOriginTarget = false;
  try {
    isSameOriginTarget = new URL(targetUrl).origin === blueprint.origin;
  } catch {
    isSameOriginTarget = false;
  }
  const useHeadless =
    options.fetchOptions?.useHeadless ??
    (tool.kind === 'detail' && !isSameOriginTarget ? false : blueprint.useHeadless);
  const scrollPasses = resolveHeadlessScrollPasses(tool, params, useHeadless);
  const sessionCookie = await buildSameOriginSessionCookie(
    options.sessionVault,
    sessionCtx.sessionKey,
    targetUrl,
    blueprint.origin,
  );

  const baseFetchOptions: FetchOptions = {
    timeoutMs: options.fetchOptions?.timeoutMs ?? defaultTimeoutMs,
    maxRetries: options.fetchOptions?.maxRetries ?? defaultMaxRetries,
    retryDelayMs: options.fetchOptions?.retryDelayMs,
    headers: attachCookieHeader(
      {
        ...(getSameOriginHeaders(targetUrl, blueprint.origin, blueprint.headers) ?? {}),
        ...(options.fetchOptions?.headers ?? {}),
      },
      sessionCookie,
    ),
    allowLocalhost,
    useHeadless,
    ...(isSameOriginTarget && sessionCtx.storageState
      ? { storageState: sessionCtx.storageState }
      : {}),
    ...(scrollPasses ? { scrollPasses } : {}),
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
    if (isBotChallengePage(fetched.statusCode, fetched.html)) {
      return buildBotBlockedResult({
        blueprint,
        toolName,
        url: fetched.url,
        sourceMode: 'html',
        statusCode: fetched.statusCode,
        startedAt,
        now,
      });
    }
    if ((fetched.statusCode === 401 || fetched.statusCode === 403) && isAuthProtected) {
      return buildAuthExpiredResult({
        blueprint,
        toolName,
        url: fetched.url,
        sourceMode: 'html',
        statusCode: fetched.statusCode,
        startedAt,
        now,
      });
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

  if (isBotChallengePage(fetched.statusCode, fetched.html)) {
    return buildBotBlockedResult({
      blueprint,
      toolName,
      url: fetched.url,
      sourceMode: 'html',
      statusCode: fetched.statusCode,
      startedAt,
      now,
    });
  }

  const allCapturedApis: CapturedApiEndpoint[] = [];
  mergeCapturedApis(allCapturedApis, fetched.capturedApis);

  const $ = cheerio.load(fetched.html);
  const extraction = extractToolData(fetched.html, tool, fetched.url, params, $);

  if (
    extraction.rawItemCount === 0 &&
    (isRedirectedToAuthUrl(targetUrl, fetched.url) || hasPasswordLoginWall(fetched.html, $))
  ) {
    return buildAuthExpiredResult({
      blueprint,
      toolName,
      url: fetched.url,
      sourceMode: 'html',
      statusCode: fetched.statusCode,
      startedAt,
      now,
    });
  }

  const allowEmptySearch = hasActiveSearchFilter(tool, params);
  const validation = validateExtraction(tool, extraction, fetched.html, {
    httpStatus: fetched.statusCode,
    allowEmptySearch,
  });

  const scrollPassesUsed = fetched.renderedWithHeadless ? scrollPasses : undefined;

  if (validation.valid) {
    if (persistStore && blueprint.status !== 'healthy' && blueprint.status !== 'healed') {
      await persistStore.updateSiteStatus(blueprint.id, {
        status: 'healthy',
        lastCheckedAt: now,
        lastError: undefined,
      });
    }
    const paginated = await runHtmlPagination({
      tool,
      blueprint,
      initialUrl: fetched.url,
      initialCheerio: $,
      initialExtraction: extraction,
      params,
      baseFetchOptions,
      overrideHeaders: options.fetchOptions?.headers,
      allowLocalhost,
      sessionVault: options.sessionVault,
      sessionCtx,
      allCapturedApis,
      scrollPassesUsed,
    });
    const successResult: ExecutionResult = {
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
    if (canWriteCache) {
      activeCache.set(cacheKey, successResult, cacheTtlSeconds);
    }
    return successResult;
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
    isFilteredSearch: allowEmptySearch,
    beforeData: extraction.data,
    healPolicy: effectiveHealPolicy,
  });

  if (healOutcome.pending) {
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
      pendingHealEvent: healOutcome.healEvent,
      validation,
      error: 'Drift detected — heal proposal queued for approval',
      errorKind: 'dom_drift',
      durationMs: Date.now() - startedAt,
      executedAt: now,
    };
  }

  if (healOutcome.healed && healOutcome.updatedTool && healOutcome.updatedBlueprint) {
    activeCache.invalidateSite(blueprint.id);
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
    const paginated = await runHtmlPagination({
      tool: healOutcome.updatedTool,
      blueprint: healOutcome.updatedBlueprint,
      initialUrl: fetched.url,
      initialCheerio: $,
      initialExtraction: healedExtraction,
      params,
      baseFetchOptions,
      overrideHeaders: options.fetchOptions?.headers,
      allowLocalhost,
      sessionVault: options.sessionVault,
      sessionCtx,
      allCapturedApis,
      scrollPassesUsed,
    });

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
      sessionVault: options.sessionVault,
      autoHeal: options.autoHeal ?? true,
      skipCache: true,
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
