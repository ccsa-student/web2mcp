import * as cheerio from 'cheerio';
import { effectOf } from '../../shared/requests.js';
import type {
  Approval,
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
import { pageUrlOf } from '../../shared/siteTree.js';
import { isActionCall, isWriteCall } from '../discovery/apiPatterns.js';
import {
  fetchPage,
  getSameOriginHeaders,
  UnsafeUrlError,
  type FetchOptions,
} from '../discovery/fetcher.js';
import type { BlueprintStore } from '../store/blueprintStore.js';
import type { SessionVault } from '../store/sessionVault.js';
import { executeActionTool } from './actionExecutor.js';
import { describeTrust } from './answerTrust.js';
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
import { describeProposal, healToolOnHtml, healToolOnJson, toolExists } from './healOrchestrator.js';
import { executeJsonApiTool } from './jsonApiExecutor.js';
import { checkSearch, judgeEmpty, settleEmptySearch, type RunTool, type SearchRun } from './emptySearch.js';
import { pageText, type KnownItem } from './knownItem.js';
import { withPrices } from './priceValues.js';
import { judgeItemPage, NOT_SURE } from './removedItem.js';
import { htmlReader, isUsualCall } from './quietChange.js';
import { describeWatch, watchQuietChanges } from './quietWatch.js';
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
  disableLlm?: boolean;
  allowLocalhost?: boolean;
  skipCache?: boolean;
  acceptChange?: boolean;
  testSearch?: boolean;
  responseCache?: ToolResponseCache;
  llmConfig?: LlmProviderConfig;
  fetchOptions?: Partial<FetchOptions>;
  llmFetchImpl?: typeof fetch;
  approval?: Approval;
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
  allowLocalhost: boolean | undefined,
): Promise<ExecutionResult | undefined> {
  if (!allowFallback || !tool.fallbackToolName) return undefined;
  const fallbackTool = options.blueprint.tools.find(
    (t) => t.name === tool.fallbackToolName && t.name !== tool.name,
  );
  if (!fallbackTool) return undefined;
  if (persistStore && !(await toolExists(persistStore, options.blueprint.id, tool))) return undefined;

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
      disableLlm: options.disableLlm,
      allowLocalhost,
      skipCache: true,
      acceptChange: options.acceptChange,
      responseCache: options.responseCache,
      llmConfig: options.disableLlm ? undefined : options.llmConfig,
      fetchOptions: options.fetchOptions,
      llmFetchImpl: options.llmFetchImpl,
    },
    false,
  );

  if (!fallbackResult.ok) {
    return undefined;
  }

  if (persistStore && !fallbackResult.healed && !fallbackResult.warning) {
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

function pickBestDetailUrlFromItems(
  items: Record<string, unknown>[],
  query: string,
): { url: string; matchedTitle?: string } | null {
  const needle = query.trim().toLowerCase();
  if (!needle) return null;

  let bestScore = 0;
  let bestMatch: { url: string; matchedTitle?: string } | null = null;

  for (const item of items) {
    const rawUrl =
      typeof item.url === 'string'
        ? item.url
        : Object.values(item).find(
            (v): v is string => typeof v === 'string' && /^https?:\/\//i.test(v.trim()),
          );
    if (!rawUrl || !/^https?:\/\//i.test(rawUrl.trim())) continue;

    const titleRaw =
      typeof item.title === 'string'
        ? item.title
        : typeof item.name === 'string'
          ? item.name
          : typeof item.headline === 'string'
            ? item.headline
            : '';
    const titleLower = titleRaw.replace(/\s+/g, ' ').trim().toLowerCase();

    let score = 0;
    if (titleLower === needle) {
      score = 100;
    } else if (titleLower.startsWith(needle)) {
      score = 80;
    } else if (titleLower.includes(needle)) {
      score = 60;
    } else if (rawUrl.toLowerCase().includes(needle)) {
      score = 40;
    } else {
      const anyFieldHit = Object.values(item).some(
        (v) => v !== undefined && v !== null && String(v).toLowerCase().includes(needle),
      );
      if (anyFieldHit) score = 25;
    }

    if (score > bestScore) {
      bestScore = score;
      bestMatch = {
        url: rawUrl.trim(),
        ...(titleRaw.trim() ? { matchedTitle: titleRaw.trim() } : {}),
      };
      if (score === 100) break;
    }
  }

  return bestMatch;
}

async function refuseWithoutYes(
  { approval, blueprint, store }: ExecuteToolOptions,
  tool: ToolSpec,
  startedAt: number,
): Promise<ExecutionResult | undefined> {
  if (approval) return undefined;
  const stored = (await store?.getSite(blueprint.id))?.tools.find(({ id }) => id === tool.id);
  if (effectOf(tool) === 'reads' && (!stored || effectOf(stored) === 'reads')) return undefined;

  const error = `"${tool.name}" changes the site, so it needs the user's yes. Call it as a normal tool, not from code or a check.`;
  return {
    ok: false,
    siteId: blueprint.id,
    toolName: tool.name,
    url: tool.urlTemplate,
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
      issues: [error],
    },
    error,
    errorKind: 'needs_approval',
    durationMs: Date.now() - startedAt,
    executedAt: new Date().toISOString(),
  };
}

export function usesBrowser(blueprint: SiteBlueprint, tool: ToolSpec, isSameOriginTarget: boolean): boolean {
  const isHydrationOnlyTool =
    tool.fields.length > 0 &&
    tool.fields.every((f) => f.strategy === 'hydration' || f.strategy === 'opengraph');
  if (isHydrationOnlyTool || (tool.kind === 'detail' && !isSameOriginTarget)) return false;
  return Boolean(tool.useHeadless ?? blueprint.useHeadless);
}

export async function executeTool(options: ExecuteToolOptions): Promise<ExecutionResult> {
  let listRun: ExecutionResult | undefined;
  const now = new Date().toISOString();
  const run = (rest: Parameters<typeof executeToolInternal>[0]) => executeToolInternal(rest, true);
  const runTool: RunTool = (rest) => run({ ...options, acceptChange: false, ...rest });
  const tool = options.blueprint.tools.find(({ name }) => name === options.toolName);
  if (!tool) return run(options);
  const readPageInstead = () => tryDomFallback(options, tool, true, undefined, Date.now(), now, options.allowLocalhost);
  const read = options.testSearch
    ? await checkSearch(options, tool, runTool)
    : await settleEmptySearch(options, tool, await run({ ...options, onListRun: (each) => (listRun = each) }), runTool, readPageInstead);
  const result = { ...read, data: withPrices(read.data) };
  if (effectOf(tool) === 'changes') return result;
  const saved = options.store ? (await options.store.getSite(options.blueprint.id))?.tools : options.blueprint.tools;
  const isMarked = (name: string) => {
    const id = options.blueprint.tools.find((t) => t.name === name)?.id;
    return Boolean(saved?.find((t) => t.id === id)?.needsLook);
  };
  const list = listRun && { result: listRun, marked: isMarked(listRun.toolName) };
  return { ...result, trust: describeTrust(result, { marked: isMarked(tool.name), list }) };
}

async function executeToolInternal(
  options: ExecuteToolOptions & { onListRun?: (run: ExecutionResult) => void; known?: KnownItem },
  allowFallback: boolean,
): Promise<SearchRun> {
  const startedAt = Date.now();
  const { blueprint, toolName, params = {}, store, known } = options;
  const effectiveHealPolicy: HealPolicy = blueprint.healPolicy ?? 'auto';
  const activeCache = options.responseCache ?? toolResponseCache;
  const now = new Date().toISOString();

  const tool = blueprint.tools.find((t) => t.name === toolName);
  const isCustomUrl = tool && !known ? hasCustomUrlOverride(tool, params) : false;
  let persistStore = options.dryRun || isCustomUrl ? undefined : store;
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

  const refused = await refuseWithoutYes(options, tool, startedAt);
  if (refused) return refused;

  const autoHeal =
    effectiveHealPolicy === 'off' ||
    options.skipHealing ||
    (options.approval && tool.kind !== 'action')
      ? false
      : (options.autoHeal ?? true);
  const fetchOptions = options.approval
    ? { ...options.fetchOptions, maxRetries: 0, useHeadless: false }
    : options.fetchOptions;

  let effectiveParams = params;
  let resolvedFromQuery = false;

  if (tool.kind === 'detail' && tool.sourceMode !== 'json_api') {
    const rawQuery = typeof params.query === 'string' ? params.query.trim() : '';
    const rawUrl = typeof params.url === 'string' ? params.url.trim() : '';
    const shouldResolveByQuery =
      rawQuery.length > 0 && (rawUrl.length === 0 || rawUrl === tool.urlTemplate);

    if (shouldResolveByQuery) {
      const sourceTool =
        (tool.sourceCollectionTool
          ? blueprint.tools.find((t) => t.name === tool.sourceCollectionTool)
          : undefined) ??
        blueprint.tools.find((t) => t.kind === 'collection');

      if (sourceTool) {
        const collectionRes = await executeToolInternal(
          {
            ...options,
            approval: undefined,
            toolName: sourceTool.name,
            params: {},
            dryRun: options.dryRun || isCustomUrl,
          },
          false,
        );
        options.onListRun?.(collectionRes);
        const collectionItems = Array.isArray(collectionRes.data)
          ? (collectionRes.data.filter(
              (entry): entry is Record<string, unknown> =>
                typeof entry === 'object' && entry !== null && !Array.isArray(entry),
            ) as Record<string, unknown>[])
          : [];
        const matched = pickBestDetailUrlFromItems(collectionItems, rawQuery);
        if (!matched) {
          return {
            ok: false,
            siteId: blueprint.id,
            toolName,
            url: tool.urlTemplate,
            sourceMode: 'html',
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
              issues: [
                `No item matching "${rawQuery}" with a detail URL found in ${sourceTool.name}`,
              ],
            },
            error: `No item matching "${rawQuery}" with a detail URL found in ${sourceTool.name}`,
            errorKind: 'not_found',
            durationMs: Date.now() - startedAt,
            executedAt: now,
          };
        }
        const refusedSince = await refuseWithoutYes(options, tool, startedAt);
        if (refusedSince) return refusedSince;
        effectiveParams = { ...params, url: matched.url };
        resolvedFromQuery = true;
      }
    }
  }

  const effectiveIsCustomUrl = resolvedFromQuery || isCustomUrl;
  persistStore = options.dryRun || effectiveIsCustomUrl ? undefined : store;
  if (isWriteCall(tool, effectiveParams)) {
    throw new UnsafeUrlError('This value looks like it changes data, so nothing was called');
  }
  const targetUrl = buildToolRequestUrl(tool, effectiveParams);
  if (isActionCall(tool, targetUrl)) {
    throw new UnsafeUrlError('This address performs an action, so it was not opened');
  }
  const settings = store ? await store.getSettings() : undefined;
  const effectiveLlmConfig = options.disableLlm ? undefined : (options.llmConfig ?? settings?.llm);
  const allowLocalhost =
    options.allowLocalhost ?? blueprint.allowLocalhost ?? settings?.allowLocalhost ?? false;
  const defaultTimeoutMs = settings?.defaultTimeoutMs ?? 12000;
  const defaultMaxRetries = settings?.maxRetries ?? 2;
  const sessionCtx = await resolveSessionContext(options.sessionVault, blueprint);
  const isAuthProtected = isAuthProtectedSite(blueprint, sessionCtx);

  const cacheTtlSeconds = tool.cacheTtlSeconds ?? 0;
  const canWriteCache =
    cacheTtlSeconds > 0 && !options.dryRun && !options.approval && tool.kind !== 'action';
  const canReadCache = canWriteCache && !options.skipCache && !options.acceptChange;
  const cacheKey = canWriteCache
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
      timeoutMs: fetchOptions?.timeoutMs ?? Math.max(defaultTimeoutMs, 20000),
      autoHeal,
      healPolicy: effectiveHealPolicy,
      responseCache: activeCache,
      persistStore,
      fetchOptions,
      llmConfig: effectiveLlmConfig,
      llmFetchImpl: options.llmFetchImpl,
      sessionCtx,
      startedAt,
      now,
      approval: options.approval,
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
      acceptChange: options.acceptChange,
      known,
      responseCache: activeCache,
      store,
      persistStore,
      fetchOptions,
      llmConfig: effectiveLlmConfig,
      llmFetchImpl: options.llmFetchImpl,
      sessionVault: options.sessionVault,
      sessionCtx,
      startedAt,
      now,
      approval: options.approval,
      allowFallback,
      tryDomFallback: () =>
        tryDomFallback(
          options,
          tool,
          allowFallback && !options.approval,
          persistStore,
          startedAt,
          now,
          allowLocalhost,
        ),
      healJson: healToolOnJson,
    });
    if (jsonResult.healed) {
      activeCache.invalidateSite(blueprint.id);
    } else if (jsonResult.ok && canWriteCache && !jsonResult.emptySearch) {
      activeCache.set(cacheKey, { ...jsonResult, data: withPrices(jsonResult.data) }, cacheTtlSeconds);
    }
    return jsonResult;
  }

  let isSameOriginTarget = false;
  try {
    isSameOriginTarget = new URL(targetUrl).origin === blueprint.origin;
  } catch {
    isSameOriginTarget = false;
  }
  const useHeadless = fetchOptions?.useHeadless ?? usesBrowser(blueprint, tool, isSameOriginTarget);
  const scrollPasses = resolveHeadlessScrollPasses(tool, params, useHeadless);
  const sessionCookie = await buildSameOriginSessionCookie(
    options.sessionVault,
    sessionCtx.sessionKey,
    targetUrl,
    blueprint.origin,
  );

  const baseFetchOptions: FetchOptions = {
    timeoutMs: fetchOptions?.timeoutMs ?? defaultTimeoutMs,
    maxRetries: fetchOptions?.maxRetries ?? defaultMaxRetries,
    retryDelayMs: fetchOptions?.retryDelayMs,
    headers: attachCookieHeader(
      {
        ...(getSameOriginHeaders(targetUrl, blueprint.origin, blueprint.headers) ?? {}),
        ...(fetchOptions?.headers ?? {}),
      },
      sessionCookie,
    ),
    allowLocalhost,
    useHeadless,
    ...(isSameOriginTarget && sessionCtx.storageState
      ? { storageState: sessionCtx.storageState }
      : {}),
    ...(scrollPasses ? { scrollPasses } : {}),
    ...(useHeadless && tool.containerSelector ? { waitForSelector: tool.containerSelector } : {}),
    headlessAdapter: fetchOptions?.headlessAdapter,
    fetchImpl: fetchOptions?.fetchImpl,
    lookupImpl: fetchOptions?.lookupImpl,
    checkUrl: fetchOptions?.checkUrl,
  };

  options.approval?.onAct();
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

    if (persistStore && !options.approval) {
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
      errorKind: tool.kind === 'detail' && [404, 410].includes(fetched.statusCode) ? 'not_found' : 'transient_http',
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

  let $ = cheerio.load(fetched.html);
  let extraction = extractToolData(fetched.html, tool, fetched.url, params, $);

  const shouldRetryHeadlessHydration =
    useHeadless &&
    extraction.rawItemCount === 0 &&
    (tool.baselineSampleCount ?? 0) >= 2 &&
    ((tool.kind === 'search' && !tool.params.some((p) => p.in === 'query')) ||
      (!hasActiveSearchFilter(tool, params) &&
        tool.kind === 'collection' &&
        $('body').text().replace(/\s+/g, ' ').trim().length < 200));

  if (shouldRetryHeadlessHydration) {
    try {
      const retryFetched = await fetchPage(targetUrl, {
        ...baseFetchOptions,
        timeoutMs: Math.max(baseFetchOptions.timeoutMs ?? 15000, 25000),
        scrollPasses: Math.max(scrollPasses ?? 1, 2),
      });
      if (retryFetched.ok && retryFetched.html.length > 0) {
        const $retry = cheerio.load(retryFetched.html);
        const retryExtraction = extractToolData(
          retryFetched.html,
          tool,
          retryFetched.url,
          params,
          $retry,
        );
        if (retryExtraction.rawItemCount > 0) {
          fetched = retryFetched;
          $ = $retry;
          extraction = retryExtraction;
          mergeCapturedApis(allCapturedApis, retryFetched.capturedApis);
        }
      }
    } catch {
      void 0;
    }
  }

  const judged =
    tool.kind === 'detail' && !options.approval
      ? judgeItemPage($, tool, extraction.items[0], { askedUrl: targetUrl, finalUrl: fetched.url, html: fetched.html, tools: blueprint.tools })
      : undefined;
  const isGone = judged?.verdict === 'gone';
  if (
    isRedirectedToAuthUrl(targetUrl, fetched.url)
      ? isGone || extraction.rawItemCount === 0
      : !isGone && extraction.rawItemCount === 0 && hasPasswordLoginWall(fetched.html, $)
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

  const empty =
    extraction.rawItemCount === 0
      ? judgeEmpty(tool, params, { text: pageText($), askedUrl: targetUrl, finalUrl: fetched.url, known })
      : undefined;
  const emptySearch = options.approval ? undefined : empty?.emptySearch;
  const validation = validateExtraction(tool, extraction, fetched.html, {
    httpStatus: fetched.statusCode,
    allowEmptySearch: empty?.isAllowed,
  });

  if (judged && (isGone || (!validation.valid && validation.failureKind !== 'empty_page'))) {
    const error = `Not found: ${judged.reason}`;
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
      validation: { ...validation, valid: false, failureKind: 'empty_page', itemCount: 0, issues: [error] },
      error,
      errorKind: 'not_found',
      durationMs: Date.now() - startedAt,
      executedAt: now,
    };
  }
  const doubt = judged && `${targetUrl} ${judged.reason}`;
  if (doubt && options.acceptChange && !options.dryRun) await store?.acceptDoubt(blueprint.id, tool.id, doubt);
  const isSettled =
    doubt !== undefined && (options.acceptChange || (await store?.getReference(blueprint.id, tool.id))?.accepted?.includes(doubt));
  const warning = judged && !isSettled ? `${NOT_SURE}: ${judged.reason}` : undefined;

  const hasQueryParamSearch =
    !options.approval &&
    !known &&
    tool.kind === 'search' &&
    tool.params.some((p) => (p.name === 'query' || p.name === 'q') && p.in === 'query') &&
    typeof (params.query ?? params.q) === 'string' &&
    String(params.query ?? params.q).trim().length > 0;
  let emptyList: true | undefined;
  let uncheckedList: true | undefined;
  if (hasQueryParamSearch && (!validation.valid || extraction.rawItemCount === 0)) {
    try {
      const listFetch = await fetchPage(pageUrlOf(blueprint, tool), baseFetchOptions);
      if (!listFetch.ok || listFetch.html.length === 0) {
        uncheckedList = true;
      } else {
        const $list = cheerio.load(listFetch.html);
        const listTool: ToolSpec = {
          ...tool,
          params: tool.params.map((p) =>
            p.name === 'query' || p.name === 'q' ? { ...p, in: 'filter' as const } : p,
          ),
        };
        const listExtraction = extractToolData(listFetch.html, listTool, listFetch.url, params, $list);
        const listItems = Array.isArray(listExtraction.data) ? listExtraction.data : [];
        if (listExtraction.rawItemCount === 0) emptyList = true;
        if (listExtraction.rawItemCount > 0 && listItems.length > 0) {
          return {
            ok: true,
            siteId: blueprint.id,
            toolName,
            url: listFetch.url,
            sourceMode: 'html',
            blueprintVersion: blueprint.version,
            data: listItems,
            itemCount: listItems.length,
            healed: false,
            validation: {
              valid: true,
              failureKind: 'none',
              itemCount: listItems.length,
              requiredCoverage: 1,
              typeAccuracy: 1,
              issues: [],
            },
            durationMs: Date.now() - startedAt,
            executedAt: now,
            filteredFromList: true,
            ...(validation.valid && emptySearch ? { emptySearch } : {}),
          };
        }
      }
    } catch {
      uncheckedList = true;
    }
  }

  const scrollPassesUsed = fetched.renderedWithHeadless ? scrollPasses : undefined;

  if (validation.valid) {
    if (
      persistStore &&
      !options.approval &&
      !empty?.isAllowed &&
      !warning &&
      blueprint.status !== 'healthy' &&
      blueprint.status !== 'healed' &&
      !blueprint.tools.some(({ needsLook }) => needsLook)
    ) {
      await persistStore.updateSiteStatus(blueprint.id, {
        status: 'healthy',
        lastCheckedAt: now,
        lastError: undefined,
      });
    }
    const watched = warning ? { tool, blueprint, validation, healed: false, warning } : await watchQuietChanges({
      blueprint,
      tool,
      params: effectiveParams,
      validation,
      reader: htmlReader($, fetched.html, fetched.url),
      store,
      persistStore: options.approval ? undefined : persistStore,
      mayRepair: autoHeal,
      healPolicy: effectiveHealPolicy,
      acceptChange: options.acceptChange,
      heal: (quietRepair, triggerReason) =>
        healToolOnHtml({
          blueprint,
          tool,
          html: fetched.html,
          url: fetched.url,
          triggerReason,
          store: persistStore,
          beforeData: extraction.data,
          healPolicy: effectiveHealPolicy,
          quietRepair,
        }),
    });
    const paginated = await runHtmlPagination({
      tool: watched.tool,
      blueprint: watched.blueprint,
      initialUrl: fetched.url,
      initialCheerio: $,
      initialExtraction: watched.healed
        ? extractToolData(fetched.html, watched.tool, fetched.url, params, $)
        : extraction,
      params: options.approval ? { ...params, maxPages: 1 } : params,
      baseFetchOptions,
      overrideHeaders: fetchOptions?.headers,
      allowLocalhost,
      sessionVault: options.sessionVault,
      sessionCtx,
      allCapturedApis,
      scrollPassesUsed,
    });
    const isDoubtful = empty?.isAllowed && paginated.itemCount === 0;
    const successResult: SearchRun = {
      ok: true,
      siteId: blueprint.id,
      toolName,
      url: fetched.url,
      sourceMode: 'html',
      statusCode: fetched.statusCode,
      blueprintVersion: watched.blueprint.version,
      data: paginated.data,
      itemCount: paginated.itemCount,
      pagesFetched: paginated.pagesFetched,
      ...(paginated.missedPage ? { missedPage: true as const } : {}),
      ...(isDoubtful ? (emptyList ? { emptyList } : uncheckedList ? { uncheckedList } : { unreadPage: true as const }) : {}),
      ...(isDoubtful && emptySearch ? { emptySearch } : {}),
      ...(allCapturedApis.length > 0 ? { capturedApis: allCapturedApis } : {}),
      ...describeWatch(watched),
      durationMs: Date.now() - startedAt,
      executedAt: now,
    };
    if (watched.healed) {
      activeCache.invalidateSite(blueprint.id);
    } else if (canWriteCache && !isDoubtful) {
      activeCache.set(cacheKey, { ...successResult, data: withPrices(successResult.data) }, cacheTtlSeconds);
    }
    return successResult;
  }

  if (!autoHeal || (known && validation.failureKind === 'empty_page')) {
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
    llmConfig: effectiveLlmConfig,
    llmFetchImpl: options.llmFetchImpl,
    isFilteredSearch: hasActiveSearchFilter(tool, params) && !isUsualCall(tool, params),
    known,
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
      ...describeProposal(tool, params, healOutcome.healEvent, Boolean(persistStore)),
      validation,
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
      overrideHeaders: fetchOptions?.headers,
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
      ...(paginated.missedPage ? { missedPage: true as const } : {}),
      ...(allCapturedApis.length > 0 ? { capturedApis: allCapturedApis } : {}),
      healed: true,
      healEvent: healOutcome.healEvent,
      repaired: healOutcome.updatedBlueprint,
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
    error: `Extraction failed and self-healing could not recover: ${healOutcome.healEvent.triggerReason}`,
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
  let anyDoubtful = false;

  const readingTools = currentBlueprint.tools.filter((tool) => effectOf(tool) === 'reads');
  for (const tool of readingTools) {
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

    if (res.warning) anyDoubtful = true;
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
      ...(res.warning ? { warning: res.warning } : {}),
      ...(res.healEvent ? { healEventId: res.healEvent.id } : {}),
    });
  }

  const checkedAt = new Date().toISOString();
  const status: SiteStatus =
    toolResults.length === 0
      ? currentBlueprint.status
      : anyFailed
        ? allTransient
          ? 'degraded'
          : 'broken'
        : anyDoubtful
          ? 'degraded'
          : healedAny
            ? 'healed'
            : 'healthy';

  if (options.store) {
    const doubtful = toolResults.find(({ warning }) => warning);
    const firstErr =
      toolResults.find((t) => !t.ok)?.error ?? (doubtful && `${doubtful.toolName}: ${doubtful.warning}`);
    await options.store.updateSiteStatus(currentBlueprint.id, {
      status,
      lastCheckedAt: checkedAt,
      ...(healedAny ? { lastHealedAt: checkedAt } : {}),
      ...(toolResults.length > 0 ? { lastError: firstErr } : {}),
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
