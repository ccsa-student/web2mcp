import crypto from 'node:crypto';
import * as cheerio from 'cheerio';
import type {
  Approval,
  ExecutionResult,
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
import { runActionTool, type HealedActionStep } from '../discovery/actionRunner.js';
import {
  getSameOriginHeaders,
  UnsafeUrlError,
  type FetchOptions,
} from '../discovery/fetcher.js';
import type { BlueprintStore } from '../store/blueprintStore.js';
import {
  buildAuthExpiredResult,
  hasPasswordLoginWall,
  isAuthProtectedSite,
  isRedirectedToAuthUrl,
  type SessionContext,
} from './authGuard.js';
import {
  extractJsonToolData,
  extractToolData,
  validateExtraction,
} from './contractValidator.js';
import { compactHealSamples, describeProposal, toolExists } from './healOrchestrator.js';
import { deepClone } from './jsonPathMapper.js';
import type { ToolResponseCache } from './responseCache.js';
import { saveRepair } from './saveRepair.js';
import { hasActiveSearchFilter, hasFilledAddress } from './toolUrlBuilder.js';

export interface ExecuteActionToolArgs {
  blueprint: SiteBlueprint;
  tool: ToolSpec;
  targetUrl: string;
  params: Record<string, unknown>;
  allowLocalhost: boolean;
  timeoutMs: number;
  autoHeal: boolean;
  healPolicy?: HealPolicy;
  responseCache?: ToolResponseCache;
  persistStore?: BlueprintStore;
  fetchOptions?: Partial<FetchOptions>;
  llmConfig?: LlmProviderConfig;
  llmFetchImpl?: typeof fetch;
  approval?: Approval;
  sessionCtx: SessionContext;
  startedAt: number;
  now: string;
  healHtml: (args: {
    blueprint: SiteBlueprint;
    tool: ToolSpec;
    html: string;
    url: string;
    triggerReason: string;
    store?: BlueprintStore;
    llmConfig?: LlmProviderConfig;
    llmFetchImpl?: typeof fetch;
    isFilteredSearch?: boolean;
    beforeData?: unknown;
    healPolicy?: HealPolicy;
  }) => Promise<{
    healed: boolean;
    pending?: boolean;
    updatedBlueprint?: SiteBlueprint;
    updatedTool?: ToolSpec;
    healEvent: HealEvent;
    validation?: ValidationResult;
  }>;
}

export async function executeActionTool(
  args: ExecuteActionToolArgs,
): Promise<ExecutionResult> {
  const healedSteps: HealedActionStep[] = [];
  const result = await runAction(args, healedSteps);
  const note = healedSteps
    .map(({ beforeSelector, afterSelector }) =>
      beforeSelector
        ? `Used "${afterSelector}" because "${beforeSelector}" was gone.`
        : `Used "${afterSelector}".`,
    )
    .join(' ');
  return note ? { ...result, note } : result;
}

async function runAction(
  args: ExecuteActionToolArgs,
  healedSteps: HealedActionStep[],
): Promise<ExecutionResult> {
  const {
    blueprint,
    tool,
    targetUrl,
    params,
    allowLocalhost,
    timeoutMs,
    autoHeal,
    persistStore,
    sessionCtx,
    startedAt,
    now,
  } = args;

  const isAuthProtected = isAuthProtectedSite(blueprint, sessionCtx);
  const headers: Record<string, string> = {
    ...(getSameOriginHeaders(targetUrl, blueprint.origin, blueprint.headers) ?? {}),
    ...(args.fetchOptions?.headers ?? {}),
  };

  let actionRes;
  try {
    actionRes = await runActionTool({
      url: targetUrl,
      steps: tool.actionSteps ?? [],
      params,
      timeoutMs,
      headers,
      allowLocalhost,
      storageState: sessionCtx.storageState,
      lookupImpl: args.fetchOptions?.lookupImpl,
      checkUrl: args.fetchOptions?.checkUrl,
      approval: args.approval,
      actsByOpening: hasFilledAddress(tool, targetUrl),
      healedSteps,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const errorKind = err instanceof UnsafeUrlError ? 'invalid_input' : 'transient_http';
    return {
      ok: false,
      siteId: blueprint.id,
      toolName: tool.name,
      url: targetUrl,
      sourceMode: tool.sourceMode ?? 'html',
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

  if ((actionRes.statusCode === 401 || actionRes.statusCode === 403) && isAuthProtected) {
    return buildAuthExpiredResult({
      blueprint,
      toolName: tool.name,
      url: actionRes.url,
      sourceMode: tool.sourceMode ?? 'html',
      statusCode: actionRes.statusCode,
      startedAt,
      now,
    });
  }

  if (!actionRes.ok) {
    const redirectedAuth = isRedirectedToAuthUrl(targetUrl, actionRes.url);
    if (redirectedAuth || (isAuthProtected && hasPasswordLoginWall(actionRes.html))) {
      return buildAuthExpiredResult({
        blueprint,
        toolName: tool.name,
        url: actionRes.url,
        sourceMode: tool.sourceMode ?? 'html',
        statusCode: actionRes.statusCode,
        startedAt,
        now,
      });
    }

    const isTransient = actionRes.statusCode === 0 || actionRes.statusCode >= 500;
    return {
      ok: false,
      siteId: blueprint.id,
      toolName: tool.name,
      url: actionRes.url,
      sourceMode: tool.sourceMode ?? 'html',
      statusCode: actionRes.statusCode,
      blueprintVersion: blueprint.version,
      data: null,
      itemCount: 0,
      ...(actionRes.capturedApis.length > 0 ? { capturedApis: actionRes.capturedApis } : {}),
      healed: false,
      validation: {
        valid: false,
        failureKind: isTransient ? 'transient_http' : 'empty_collection',
        itemCount: 0,
        requiredCoverage: 0,
        typeAccuracy: 0,
        issues: [actionRes.error ?? 'Action tool execution failed'],
      },
      error: actionRes.error ?? 'Action tool execution failed',
      errorKind: isTransient ? 'transient_http' : 'dom_drift',
      durationMs: Date.now() - startedAt,
      executedAt: now,
    };
  }

  const $ = cheerio.load(actionRes.html);
  const redirectedToAuth = isRedirectedToAuthUrl(targetUrl, actionRes.url);
  const loginWall = hasPasswordLoginWall(actionRes.html, $);

  let activeTool = deepClone(tool);
  let activeBlueprint = blueprint;
  let stepHealEvent: HealEvent | undefined;
  let healed = false;

  const hasFields = activeTool.fields.length > 0;
  let initialExtraction = hasFields
    ? extractToolData(actionRes.html, activeTool, actionRes.url, params, $)
    : undefined;

  if (
    hasFields &&
    initialExtraction &&
    initialExtraction.rawItemCount === 0 &&
    actionRes.capturedApis.length > 0
  ) {
    for (const api of actionRes.capturedApis) {
      if (!api.sampleItems || api.sampleItems.length === 0) continue;
      const jsonProbeTool: ToolSpec = { ...activeTool, itemsJsonPath: '$' };
      const jsonExt = extractJsonToolData(api.sampleItems, jsonProbeTool, api.url, params);
      if (jsonExt.rawItemCount > 0) {
        initialExtraction = jsonExt;
        break;
      }
    }
  }

  const extractedZero = hasFields ? (initialExtraction?.rawItemCount ?? 0) === 0 : false;
  if (
    (extractedZero && (redirectedToAuth || loginWall)) ||
    (!hasFields && isAuthProtected && (redirectedToAuth || loginWall)) ||
    (args.approval && !hasFields && redirectedToAuth)
  ) {
    return buildAuthExpiredResult({
      blueprint,
      toolName: tool.name,
      url: actionRes.url,
      sourceMode: tool.sourceMode ?? 'html',
      statusCode: actionRes.statusCode,
      startedAt,
      now,
    });
  }

  if (
    healedSteps.length > 0 &&
    args.healPolicy !== 'off' &&
    (!persistStore || (await toolExists(persistStore, blueprint.id, tool)))
  ) {
    const proposedStepTool = deepClone(activeTool);
    proposedStepTool.actionSteps = actionRes.updatedSteps;
    const stepDiffs: SelectorDiff[] = healedSteps.map((hs) => ({
      toolName: tool.name,
      fieldName: `step[${hs.stepIndex}]`,
      target: 'field',
      before: hs.beforeSelector,
      after: hs.afterSelector,
    }));
    const allFallback = healedSteps.every((s) => s.strategy === 'fallback_selector');
    const winningTier: HealTier = allFallback ? 1 : 2;
    const revisionSource: RevisionSource = winningTier === 1 ? 'heal_tier1' : 'heal_tier2';
    const eventId = `heal_${crypto.randomUUID().slice(0, 12)}`;
    const afterSamples = args.approval ? [] : compactHealSamples(initialExtraction?.data);

    activeTool = proposedStepTool;
    if (args.healPolicy === 'propose') {
      const pendingStepEvent: HealEvent = {
        id: eventId,
        siteId: blueprint.id,
        toolName: tool.name,
        timestamp: now,
        status: 'pending',
        winningTier,
        confidence: allFallback ? 0.92 : 0.85,
        fromVersion: blueprint.version,
        triggerReason: `Action step selector drift (${healedSteps.length} step(s) repaired)`,
        diffs: stepDiffs,
        attempts: [
          {
            tier: winningTier,
            strategyName: allFallback ? 'action_fallback_selector' : 'action_semantic_recovery',
            succeeded: true,
            confidence: allFallback ? 0.92 : 0.85,
            durationMs: Date.now() - startedAt,
            reason: `Repaired ${healedSteps.length} action step selector(s)`,
            diffs: stepDiffs,
          },
        ],
        canaryPassed: true,
        canaryNotes: [
          `Action workflow completed and proposed repair for ${healedSteps.length} step(s)`,
        ],
        beforeSamples: [],
        afterSamples,
        proposedTool: proposedStepTool,
        durationMs: Date.now() - startedAt,
      };
      if (persistStore) {
        await persistStore.appendHealEvent({ ...pendingStepEvent, baseTool: tool });
      }
      if (!args.approval) {
        return {
          ok: false,
          siteId: blueprint.id,
          toolName: tool.name,
          url: actionRes.url,
          sourceMode: tool.sourceMode ?? 'html',
          statusCode: actionRes.statusCode,
          blueprintVersion: blueprint.version,
          data: initialExtraction?.data ?? null,
          itemCount: initialExtraction?.rawItemCount ?? 0,
          pagesFetched: 1,
          ...(actionRes.capturedApis.length > 0 ? { capturedApis: actionRes.capturedApis } : {}),
          healed: false,
          ...describeProposal(tool, params, pendingStepEvent, Boolean(persistStore)),
          validation: {
            valid: false,
            failureKind: 'empty_collection',
            itemCount: initialExtraction?.rawItemCount ?? 0,
            requiredCoverage: 0,
            typeAccuracy: 0,
            issues: [pendingStepEvent.triggerReason],
          },
          errorKind: 'dom_drift',
          durationMs: Date.now() - startedAt,
          executedAt: now,
        };
      }
    } else {
      activeTool.lastVerifiedAt = now;
      let fromVersion = blueprint.version;
      let toVersion = blueprint.version + 1;
      let savedDiffs = stepDiffs;
      let notes: string[] = [];
      healed = true;

      if (persistStore) {
        const repair = { base: tool, repaired: activeTool, diffs: stepDiffs };
        const saved = await saveRepair(persistStore, blueprint.id, repair, (diffs) => ({
          ...(args.approval
            ? {}
            : { capturedApis: actionRes.capturedApis, status: 'healed', lastCheckedAt: now, clearLastError: true }),
          lastHealedAt: now,
          reason: `Auto-healed ${diffs.length} action step selector(s) for "${tool.name}"`,
          source: revisionSource,
          healEventId: eventId,
        }));
        healed = typeof saved !== 'string';
        if (typeof saved !== 'string') {
          ({ blueprint: activeBlueprint, fromVersion, toVersion, diffs: savedDiffs, notes } = saved);
        }
      }

      args.responseCache?.invalidateSite(blueprint.id);

      const repairEvent: HealEvent = {
        id: eventId,
        siteId: blueprint.id,
        toolName: tool.name,
        timestamp: now,
        status: 'healed',
        winningTier,
        confidence: allFallback ? 0.92 : 0.85,
        fromVersion,
        toVersion,
        triggerReason: `Action step selector drift (${healedSteps.length} step(s) repaired)`,
        diffs: savedDiffs,
        attempts: [
          {
            tier: winningTier,
            strategyName: allFallback ? 'action_fallback_selector' : 'action_semantic_recovery',
            succeeded: true,
            confidence: allFallback ? 0.92 : 0.85,
            durationMs: Date.now() - startedAt,
            reason: `Repaired ${healedSteps.length} action step selector(s)`,
            diffs: stepDiffs,
          },
        ],
        canaryPassed: true,
        canaryNotes: [`Action workflow completed and repaired ${healedSteps.length} step(s)`, ...notes],
        beforeSamples: [],
        afterSamples,
        durationMs: Date.now() - startedAt,
      };

      if (healed) {
        stepHealEvent = repairEvent;
        await persistStore?.appendHealEvent(repairEvent);
      }
    }
  }

  if (!hasFields) {
    const title = $('title').text().replace(/\s+/g, ' ').trim();
    const summaryData = {
      url: actionRes.url,
      title,
      text: actionRes.text.replace(/\s+/g, ' ').trim().slice(0, 2000),
      stepsExecuted: actionRes.updatedSteps.length,
      capturedApis: actionRes.capturedApis,
    };
    return {
      ok: true,
      siteId: blueprint.id,
      toolName: tool.name,
      url: actionRes.url,
      sourceMode: tool.sourceMode ?? 'html',
      statusCode: actionRes.statusCode,
      blueprintVersion: activeBlueprint.version,
      data: summaryData,
      itemCount: actionRes.capturedApis.length > 0 ? actionRes.capturedApis.length : 1,
      pagesFetched: 1,
      ...(actionRes.capturedApis.length > 0 ? { capturedApis: actionRes.capturedApis } : {}),
      healed,
      ...(stepHealEvent ? { healEvent: stepHealEvent } : {}),
      validation: {
        valid: true,
        failureKind: 'none',
        itemCount: actionRes.capturedApis.length > 0 ? actionRes.capturedApis.length : 1,
        requiredCoverage: 1,
        typeAccuracy: 1,
        issues: [],
      },
      durationMs: Date.now() - startedAt,
      executedAt: now,
    };
  }

  const extraction = initialExtraction!;
  const allowEmptySearch = hasActiveSearchFilter(activeTool, params);
  const validation = validateExtraction(activeTool, extraction, actionRes.html, {
    httpStatus: actionRes.statusCode,
    allowEmptySearch,
  });

  if (validation.valid) {
    if (
      persistStore &&
      !args.approval &&
      !healed &&
      activeBlueprint.status !== 'healthy' &&
      activeBlueprint.status !== 'healed' &&
      (await toolExists(persistStore, blueprint.id, tool))
    ) {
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
      toolName: tool.name,
      url: actionRes.url,
      sourceMode: activeTool.sourceMode ?? 'html',
      statusCode: actionRes.statusCode,
      blueprintVersion: activeBlueprint.version,
      data: extraction.data,
      itemCount,
      pagesFetched: 1,
      ...(actionRes.capturedApis.length > 0 ? { capturedApis: actionRes.capturedApis } : {}),
      healed,
      ...(stepHealEvent ? { healEvent: stepHealEvent } : {}),
      validation,
      durationMs: Date.now() - startedAt,
      executedAt: now,
    };
  }

  if (autoHeal) {
    const triggerReason =
      validation.issues.join('; ') ||
      `Action post-DOM contract validation failed (${validation.failureKind})`;
    const htmlHeal = await args.healHtml({
      blueprint: activeBlueprint,
      tool: activeTool,
      html: actionRes.html,
      url: actionRes.url,
      triggerReason,
      store: persistStore,
      llmConfig: args.llmConfig,
      llmFetchImpl: args.llmFetchImpl,
      isFilteredSearch: allowEmptySearch,
      beforeData: extraction.data,
      healPolicy: args.healPolicy,
    });
    if (htmlHeal.pending) {
      return {
        ok: false,
        siteId: blueprint.id,
        toolName: tool.name,
        url: actionRes.url,
        sourceMode: activeTool.sourceMode ?? 'html',
        statusCode: actionRes.statusCode,
        blueprintVersion: activeBlueprint.version,
        data: extraction.data,
        itemCount: extraction.rawItemCount,
        pagesFetched: 1,
        ...(actionRes.capturedApis.length > 0 ? { capturedApis: actionRes.capturedApis } : {}),
        healed: false,
        ...describeProposal(tool, params, htmlHeal.healEvent, Boolean(persistStore)),
        validation,
        errorKind: 'dom_drift',
        durationMs: Date.now() - startedAt,
        executedAt: now,
      };
    }
    if (htmlHeal.healed && htmlHeal.updatedTool && htmlHeal.updatedBlueprint) {
      args.responseCache?.invalidateSite(blueprint.id);
      const healedExtraction = extractToolData(
        actionRes.html,
        htmlHeal.updatedTool,
        actionRes.url,
        params,
        $,
      );
      const healedValidation =
        htmlHeal.validation ??
        validateExtraction(htmlHeal.updatedTool, healedExtraction, actionRes.html, {
          httpStatus: actionRes.statusCode,
        });
      const itemCount = Array.isArray(healedExtraction.data)
        ? healedExtraction.data.length
        : healedExtraction.rawItemCount;
      return {
        ok: true,
        siteId: blueprint.id,
        toolName: tool.name,
        url: actionRes.url,
        sourceMode: htmlHeal.updatedTool.sourceMode ?? 'html',
        statusCode: actionRes.statusCode,
        blueprintVersion: htmlHeal.updatedBlueprint.version,
        data: healedExtraction.data,
        itemCount,
        pagesFetched: 1,
        ...(actionRes.capturedApis.length > 0 ? { capturedApis: actionRes.capturedApis } : {}),
        healed: true,
        healEvent: htmlHeal.healEvent,
        validation: healedValidation,
        durationMs: Date.now() - startedAt,
        executedAt: now,
      };
    }

    return {
      ok: false,
      siteId: blueprint.id,
      toolName: tool.name,
      url: actionRes.url,
      sourceMode: activeTool.sourceMode ?? 'html',
      statusCode: actionRes.statusCode,
      blueprintVersion: activeBlueprint.version,
      data: extraction.data,
      itemCount: extraction.rawItemCount,
      pagesFetched: 1,
      ...(actionRes.capturedApis.length > 0 ? { capturedApis: actionRes.capturedApis } : {}),
      healed,
      healEvent: htmlHeal.healEvent,
      validation,
      error: `Action extraction failed and self-healing could not recover: ${htmlHeal.healEvent.triggerReason}`,
      errorKind: 'dom_drift',
      durationMs: Date.now() - startedAt,
      executedAt: now,
    };
  }

  return {
    ok: false,
    siteId: blueprint.id,
    toolName: tool.name,
    url: actionRes.url,
    sourceMode: activeTool.sourceMode ?? 'html',
    statusCode: actionRes.statusCode,
    blueprintVersion: activeBlueprint.version,
    data: extraction.data,
    itemCount: extraction.rawItemCount,
    pagesFetched: 1,
    ...(actionRes.capturedApis.length > 0 ? { capturedApis: actionRes.capturedApis } : {}),
    healed,
    ...(stepHealEvent ? { healEvent: stepHealEvent } : {}),
    validation,
    error: validation.issues.join('; ') || 'Action extraction failed contract validation',
    errorKind: 'dom_drift',
    durationMs: Date.now() - startedAt,
    executedAt: now,
  };
}
