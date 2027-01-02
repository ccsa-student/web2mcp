import { pageUrlOf } from '../../shared/siteTree.js';
import type {
  Approval,
  ExecutionResult,
  HealPolicy,
  LlmProviderConfig,
  SiteBlueprint,
  ToolSpec,
  ValidationResult,
} from '../../shared/types.js';
import {
  fetchPage,
  getSameOriginHeaders,
  UnsafeUrlError,
  type DnsLookupFn,
  type FetchOptions,
  type UrlCheck,
} from '../discovery/fetcher.js';
import type { BlueprintStore } from '../store/blueprintStore.js';
import type { PlaywrightStorageState, SessionVault } from '../store/sessionVault.js';
import {
  attachCookieHeader,
  buildAuthExpiredResult,
  buildSameOriginSessionCookie,
  hasPasswordLoginWall,
  isAuthProtectedSite,
  isRedirectedToAuthUrl,
  type SessionContext,
} from './authGuard.js';
import {
  hasEmptyArrayAtItemsPath,
  extractJsonToolData,
  isExplicitMaintenanceJson,
  validateExtraction,
} from './contractValidator.js';
import { judgeEmpty, type SearchRun } from './emptySearch.js';
import { describeProposal } from './healOrchestrator.js';
import { jsonText, type KnownItem } from './knownItem.js';
import { isUsualCall, jsonReader, type QuietRepair } from './quietChange.js';
import { describeWatch, watchQuietChanges } from './quietWatch.js';
import { runJsonPagination } from './paginationRunner.js';
import type { ToolResponseCache } from './responseCache.js';
import {
  buildJsonRequestHeaders,
  buildToolRequestBody,
  hasActiveSearchFilter,
  isPostOrGraphqlTool,
} from './toolUrlBuilder.js';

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

export interface ExecuteJsonApiToolArgs {
  blueprint: SiteBlueprint;
  tool: ToolSpec;
  targetUrl: string;
  params: Record<string, unknown>;
  allowLocalhost: boolean;
  defaultTimeoutMs: number;
  defaultMaxRetries: number;
  autoHeal: boolean;
  healPolicy?: HealPolicy;
  responseCache?: ToolResponseCache;
  acceptChange?: boolean;
  known?: KnownItem;
  store?: BlueprintStore;
  persistStore?: BlueprintStore;
  fetchOptions?: Partial<FetchOptions>;
  llmConfig?: LlmProviderConfig;
  llmFetchImpl?: typeof fetch;
  sessionVault?: SessionVault;
  sessionCtx: SessionContext;
  startedAt: number;
  now: string;
  approval?: Approval;
  allowFallback: boolean;
  tryDomFallback: () => Promise<ExecutionResult | undefined>;
  healJson: (args: {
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
  }) => Promise<{
    healed: boolean;
    pending?: boolean;
    updatedBlueprint?: SiteBlueprint;
    updatedTool?: ToolSpec;
    healEvent: ExecutionResult['healEvent'];
    validation?: ValidationResult;
    rediscoveredPayload?: unknown;
    rediscoveredUrl?: string;
  }>;
}

export async function executeJsonApiTool(
  args: ExecuteJsonApiToolArgs,
): Promise<SearchRun> {
  const {
    blueprint,
    tool,
    targetUrl,
    params,
    allowLocalhost,
    persistStore,
    sessionVault,
    sessionCtx,
    startedAt,
    now,
    known,
  } = args;

  const autoHeal = args.autoHeal && tool.kind !== 'detail';
  const canRediscover = autoHeal && !tool.params.some(({ required }) => required);
  const isAuthProtected = isAuthProtectedSite(blueprint, sessionCtx);
  const method: 'GET' | 'POST' = isPostOrGraphqlTool(tool) ? 'POST' : 'GET';
  const builtBody = method === 'POST' ? buildToolRequestBody(tool, params) : {};
  const sessionCookie = await buildSameOriginSessionCookie(
    sessionVault,
    sessionCtx.sessionKey,
    targetUrl,
    blueprint.origin,
  );
  const requestHeaders = attachCookieHeader(
    buildJsonRequestHeaders(
      getSameOriginHeaders(targetUrl, blueprint.origin, blueprint.headers),
      args.fetchOptions?.headers,
      builtBody.contentType,
    ),
    sessionCookie,
  );

  const jsonFetchOptions: FetchOptions = {
    method,
    ...(builtBody.body !== undefined ? { body: builtBody.body } : {}),
    timeoutMs: args.fetchOptions?.timeoutMs ?? args.defaultTimeoutMs,
    maxRetries: args.fetchOptions?.maxRetries ?? args.defaultMaxRetries,
    retryDelayMs: args.fetchOptions?.retryDelayMs,
    headers: requestHeaders,
    allowLocalhost,
    useHeadless: false,
    fetchImpl: args.fetchOptions?.fetchImpl,
    lookupImpl: args.fetchOptions?.lookupImpl,
    checkUrl: args.fetchOptions?.checkUrl,
  };

  args.approval?.onAct();
  let fetched;
  try {
    fetched = await fetchPage(targetUrl, jsonFetchOptions);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const errorKind = err instanceof UnsafeUrlError ? 'invalid_input' : 'transient_http';
    return {
      ok: false,
      siteId: blueprint.id,
      toolName: tool.name,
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

  const isNarrowed = hasActiveSearchFilter(tool, params) && !isUsualCall(tool, params);

  if (!fetched.ok) {
    if (fetched.statusCode === 401 || fetched.statusCode === 403) {
      if (isAuthProtected) {
        return buildAuthExpiredResult({
          blueprint,
          toolName: tool.name,
          url: fetched.url,
          sourceMode: 'json_api',
          statusCode: fetched.statusCode,
          startedAt,
          now,
        });
      }
      const fallback = await args.tryDomFallback();
      if (fallback) {
        return fallback;
      }
    }

    if ((fetched.statusCode === 404 || fetched.statusCode === 410) && canRediscover) {
      const triggerReason = `JSON API endpoint returned HTTP ${fetched.statusCode}`;
      const pageUrl = pageUrlOf(blueprint, tool);
      const pageCookie = await buildSameOriginSessionCookie(
        sessionVault,
        sessionCtx.sessionKey,
        pageUrl,
        blueprint.origin,
      );
      const healOutcome = await args.healJson({
        blueprint,
        tool,
        url: fetched.url,
        httpStatus: fetched.statusCode,
        triggerReason,
        store: persistStore,
        allowLocalhost,
        headers: attachCookieHeader(
          {
            ...(getSameOriginHeaders(pageUrl, blueprint.origin, blueprint.headers) ?? {}),
            ...(args.fetchOptions?.headers ?? {}),
          },
          pageCookie,
        ),
        timeoutMs: args.fetchOptions?.timeoutMs ?? Math.max(args.defaultTimeoutMs, 15000),
        storageState: sessionCtx.storageState,
        headlessAdapter: args.fetchOptions?.headlessAdapter,
        fetchImpl: args.fetchOptions?.fetchImpl,
        lookupImpl: args.fetchOptions?.lookupImpl,
        checkUrl: args.fetchOptions?.checkUrl,
        llmConfig: args.llmConfig,
        llmFetchImpl: args.llmFetchImpl,
        isFilteredSearch: isNarrowed,
        beforeData: null,
        healPolicy: args.healPolicy,
      });

      if (healOutcome.pending) {
        return {
          ok: false,
          siteId: blueprint.id,
          toolName: tool.name,
          url: fetched.url,
          sourceMode: 'json_api',
          statusCode: fetched.statusCode,
          blueprintVersion: blueprint.version,
          data: null,
          itemCount: 0,
          healed: false,
          ...describeProposal(tool, params, healOutcome.healEvent, Boolean(persistStore)),
          validation: {
            valid: false,
            failureKind: 'empty_collection',
            itemCount: 0,
            requiredCoverage: 0,
            typeAccuracy: 0,
            issues: [triggerReason],
          },
          errorKind: 'dom_drift',
          durationMs: Date.now() - startedAt,
          executedAt: now,
        };
      }

      if (
        healOutcome.healed &&
        healOutcome.updatedTool &&
        healOutcome.updatedBlueprint &&
        healOutcome.rediscoveredPayload !== undefined
      ) {
        args.responseCache?.invalidateSite(blueprint.id);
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
        const paginated = await runJsonPagination({
          tool: healOutcome.updatedTool,
          blueprint: healOutcome.updatedBlueprint,
          targetUrl: healedUrl,
          initialUrl: healedUrl,
          initialBody: builtBody.body,
          initialPayload: healOutcome.rediscoveredPayload,
          initialHeaders: {},
          initialExtraction: healedExtraction,
          params,
          baseFetchOptions: jsonFetchOptions,
          overrideHeaders: args.fetchOptions?.headers,
          allowLocalhost,
          sessionVault,
          sessionCtx,
        });

        return {
          ok: true,
          siteId: blueprint.id,
          toolName: tool.name,
          url: healedUrl,
          sourceMode: 'json_api',
          statusCode: 200,
          blueprintVersion: healOutcome.updatedBlueprint.version,
          data: paginated.data,
          itemCount: paginated.itemCount,
          pagesFetched: paginated.pagesFetched,
          ...(paginated.missedPage ? { missedPage: true as const } : {}),
          healed: true,
          healEvent: healOutcome.healEvent,
          repaired: healOutcome.updatedBlueprint,
          validation: healedValidation,
          durationMs: Date.now() - startedAt,
          executedAt: now,
        };
      }

      if (!isLikelyMaintenanceBody(fetched.html)) {
        const fallback = await args.tryDomFallback();
        if (fallback) {
          return fallback;
        }
      }

      return {
        ok: false,
        siteId: blueprint.id,
        toolName: tool.name,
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

    if (persistStore && !args.approval) {
      await persistStore.updateSiteStatus(blueprint.id, {
        status: 'degraded',
        lastCheckedAt: now,
        lastError: fetched.error ?? `HTTP ${fetched.statusCode}`,
      });
    }

    return {
      ok: false,
      siteId: blueprint.id,
      toolName: tool.name,
      url: fetched.url,
      sourceMode: 'json_api',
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

  if (
    isRedirectedToAuthUrl(targetUrl, fetched.url) ||
    (fetched.contentType.toLowerCase().includes('text/html') &&
      hasPasswordLoginWall(fetched.html))
  ) {
    return buildAuthExpiredResult({
      blueprint,
      toolName: tool.name,
      url: fetched.url,
      sourceMode: 'json_api',
      statusCode: fetched.statusCode,
      startedAt,
      now,
    });
  }

  let jsonPayload: unknown;
  try {
    jsonPayload = JSON.parse(fetched.html) as unknown;
  } catch {
    if (!isLikelyMaintenanceBody(fetched.html)) {
      const fallback = await args.tryDomFallback();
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
      toolName: tool.name,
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
  const empty =
    extraction.rawItemCount === 0 && !hasEmptyArrayAtItemsPath(jsonPayload, tool.itemsJsonPath)
      ? judgeEmpty(tool, params, { text: jsonText(jsonPayload), askedUrl: targetUrl, finalUrl: fetched.url, known })
      : undefined;
  const validation = validateExtraction(tool, extraction, fetched.html, {
    httpStatus: fetched.statusCode,
    allowEmptySearch: empty ? empty.isAllowed : hasActiveSearchFilter(tool, params),
  });

  if (validation.valid) {
    if (
      persistStore &&
      !args.approval &&
      !empty?.isAllowed &&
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
    const watched = await watchQuietChanges({
      blueprint,
      tool,
      params,
      validation,
      reader: jsonReader(jsonPayload, fetched.html, fetched.url),
      store: args.store,
      persistStore: args.approval ? undefined : persistStore,
      mayRepair: autoHeal,
      healPolicy: args.healPolicy ?? 'auto',
      acceptChange: args.acceptChange,
      heal: (quietRepair, triggerReason) =>
        args.healJson({
          blueprint,
          tool,
          jsonPayload,
          url: fetched.url,
          triggerReason,
          store: persistStore,
          beforeData: extraction.data,
          healPolicy: args.healPolicy,
          quietRepair,
        }),
    });
    const paginated = await runJsonPagination({
      tool: watched.tool,
      blueprint: watched.blueprint,
      targetUrl,
      initialUrl: fetched.url,
      initialBody: builtBody.body,
      initialPayload: jsonPayload,
      initialHeaders: fetched.headers,
      initialExtraction: watched.healed
        ? extractJsonToolData(jsonPayload, watched.tool, fetched.url, params)
        : extraction,
      params: args.approval ? { ...params, maxPages: 1 } : params,
      baseFetchOptions: jsonFetchOptions,
      overrideHeaders: args.fetchOptions?.headers,
      allowLocalhost,
      sessionVault,
      sessionCtx,
    });
    return {
      ok: true,
      siteId: blueprint.id,
      toolName: tool.name,
      url: fetched.url,
      sourceMode: 'json_api',
      statusCode: fetched.statusCode,
      blueprintVersion: watched.blueprint.version,
      data: paginated.data,
      itemCount: paginated.itemCount,
      pagesFetched: paginated.pagesFetched,
      ...(paginated.missedPage ? { missedPage: true as const } : {}),
      ...(empty?.isAllowed && paginated.itemCount === 0 ? { unreadPage: true as const } : {}),
      ...(empty?.emptySearch && paginated.itemCount === 0 && !args.approval ? { emptySearch: empty.emptySearch } : {}),
      ...describeWatch(watched),
      durationMs: Date.now() - startedAt,
      executedAt: now,
    };
  }

  if (!autoHeal || (known && validation.failureKind === 'empty_page')) {
    return {
      ok: false,
      siteId: blueprint.id,
      toolName: tool.name,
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

  const healOutcome = await args.healJson({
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
      ...(args.fetchOptions?.headers ?? {}),
    },
    timeoutMs: args.fetchOptions?.timeoutMs ?? args.defaultTimeoutMs,
    storageState: sessionCtx.storageState,
    headlessAdapter: args.fetchOptions?.headlessAdapter,
    fetchImpl: args.fetchOptions?.fetchImpl,
    lookupImpl: args.fetchOptions?.lookupImpl,
    llmConfig: args.llmConfig,
    llmFetchImpl: args.llmFetchImpl,
    isFilteredSearch: isNarrowed,
    known,
    beforeData: extraction.data,
    healPolicy: args.healPolicy,
  });

  if (healOutcome.pending) {
    return {
      ok: false,
      siteId: blueprint.id,
      toolName: tool.name,
      url: fetched.url,
      sourceMode: 'json_api',
      statusCode: fetched.statusCode,
      blueprintVersion: blueprint.version,
      data: extraction.data,
      itemCount: extraction.rawItemCount,
      pagesFetched: 1,
      healed: false,
      ...describeProposal(tool, params, healOutcome.healEvent, Boolean(persistStore)),
      validation,
      errorKind: 'dom_drift',
      durationMs: Date.now() - startedAt,
      executedAt: now,
    };
  }

  if (healOutcome.healed && healOutcome.updatedTool && healOutcome.updatedBlueprint) {
    args.responseCache?.invalidateSite(blueprint.id);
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
    const paginated = await runJsonPagination({
      tool: healOutcome.updatedTool,
      blueprint: healOutcome.updatedBlueprint,
      targetUrl,
      initialUrl: fetched.url,
      initialBody: builtBody.body,
      initialPayload: jsonPayload,
      initialHeaders: fetched.headers,
      initialExtraction: healedExtraction,
      params,
      baseFetchOptions: jsonFetchOptions,
      overrideHeaders: args.fetchOptions?.headers,
      allowLocalhost,
      sessionVault,
      sessionCtx,
    });

    return {
      ok: true,
      siteId: blueprint.id,
      toolName: tool.name,
      url: fetched.url,
      sourceMode: 'json_api',
      statusCode: fetched.statusCode,
      blueprintVersion: healOutcome.updatedBlueprint.version,
      data: paginated.data,
      itemCount: paginated.itemCount,
      pagesFetched: paginated.pagesFetched,
      ...(paginated.missedPage ? { missedPage: true as const } : {}),
      healed: true,
      healEvent: healOutcome.healEvent,
      repaired: healOutcome.updatedBlueprint,
      validation: healedValidation,
      durationMs: Date.now() - startedAt,
      executedAt: now,
    };
  }

  if (!isExplicitMaintenanceJson(jsonPayload)) {
    const fallback = await args.tryDomFallback();
    if (fallback) {
      return fallback;
    }
  }

  return {
    ok: false,
    siteId: blueprint.id,
    toolName: tool.name,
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
    error: `JSON API extraction failed and self-healing could not recover: ${healOutcome.healEvent?.triggerReason ?? triggerReason}`,
    errorKind: 'dom_drift',
    durationMs: Date.now() - startedAt,
    executedAt: now,
  };
}
