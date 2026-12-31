import type {
  CapturedApiEndpoint,
  HealAttempt,
  SelectorDiff,
  ToolSpec,
  ValidationResult,
} from '../../shared/types.js';
import { isRepeatable } from '../discovery/apiPatterns.js';
import { probeCapturedApiDirectHttp } from '../discovery/apiPromoter.js';
import { getSameOriginHeaders, type DnsLookupFn, type HeadlessAdapter, type UrlCheck } from '../discovery/fetcher.js';
import {
  detectHeadlessEnvironment,
  fetchWithHeadlessBrowser,
} from '../discovery/headlessBrowser.js';
import type { PlaywrightStorageState } from '../store/sessionVault.js';
import {
  extractJsonToolData,
  isLikelyEmptyOrMaintenanceJson,
  validateExtraction,
} from './contractValidator.js';
import {
  assignJsonLeavesToFields,
  collectLeafCandidates,
  COMMON_ITEMS_PATHS,
  computeJsonToolDiffs,
  deepClone,
  findJsonObjectArrays,
  isPlainObject,
  matchesJsonValueType,
  resolvePathAllowingRoot,
} from './jsonPathMapper.js';

export { runTier3JsonLlmHealer } from './jsonLlmHealer.js';

export interface JsonHealTierResult {
  succeeded: boolean;
  repairedTool?: ToolSpec;
  diffs: SelectorDiff[];
  validation?: ValidationResult;
  confidence: number;
  attempt: HealAttempt;
}

export interface Tier25RediscoveryOptions {
  siteUrl: string;
  tool: ToolSpec;
  headers?: Record<string, string>;
  allowLocalhost?: boolean;
  timeoutMs?: number;
  storageState?: PlaywrightStorageState;
  headlessAdapter?: HeadlessAdapter;
  fetchImpl?: typeof fetch;
  lookupImpl?: DnsLookupFn;
  checkUrl?: UrlCheck;
}

export interface Tier25RediscoveryResult extends JsonHealTierResult {
  rediscoveredPayload?: unknown;
  rediscoveredUrl?: string;
  capturedApis?: CapturedApiEndpoint[];
}

export function runTier1JsonFallback(
  jsonPayload: unknown,
  tool: ToolSpec,
  baseUrl: string,
): JsonHealTierResult {
  const startedAt = Date.now();
  const rawJsonText = JSON.stringify(jsonPayload ?? null);

  if (isLikelyEmptyOrMaintenanceJson(jsonPayload)) {
    return {
      succeeded: false,
      diffs: [],
      confidence: 0,
      attempt: {
        tier: 1,
        strategyName: 'json_fallback_paths',
        succeeded: false,
        confidence: 0,
        durationMs: Date.now() - startedAt,
        reason: 'JSON payload is empty or in maintenance mode',
      },
    };
  }

  const candidateArrayPaths = Array.from(
    new Set([
      ...(tool.itemsJsonPath ? [tool.itemsJsonPath] : []),
      ...(tool.containerFallbackSelectors ?? []),
      ...COMMON_ITEMS_PATHS,
    ]),
  );

  for (const itemsPath of candidateArrayPaths) {
    const resolved = resolvePathAllowingRoot(jsonPayload, itemsPath);
    if (!Array.isArray(resolved)) continue;
    const objects = resolved.filter(isPlainObject);
    if (objects.length < (tool.minItems ?? 1)) continue;

    const candidateTool = deepClone(tool);
    candidateTool.itemsJsonPath = itemsPath;

    for (let idx = 0; idx < candidateTool.fields.length; idx++) {
      const field = candidateTool.fields[idx];
      const currentPath = field.jsonPath || field.selector;
      const pathOptions = Array.from(new Set([currentPath, ...field.fallbackSelectors])).filter(
        Boolean,
      );

      for (const pathCandidate of pathOptions) {
        let hits = 0;
        let typePasses = 0;
        for (const item of objects) {
          const val = resolvePathAllowingRoot(item, pathCandidate);
          if (val === undefined || val === null) continue;
          const strVal = Array.isArray(val) ? val.map(String).join(' ') : String(val).trim();
          if (!strVal) continue;
          hits++;
          if (matchesJsonValueType(strVal, field.valueType)) {
            typePasses++;
          }
        }
        const coverage = hits / objects.length;
        const accuracy = hits > 0 ? typePasses / hits : 0;
        if (coverage >= 0.6 && accuracy >= 0.7) {
          if (pathCandidate !== currentPath) {
            field.fallbackSelectors = Array.from(
              new Set([currentPath, ...field.fallbackSelectors.filter((p) => p !== pathCandidate)]),
            ).slice(0, 5);
          }
          field.strategy = 'json_api';
          field.jsonPath = pathCandidate;
          field.selector = pathCandidate;
          break;
        }
      }
    }

    const diffs = computeJsonToolDiffs(tool, candidateTool);
    if (diffs.length === 0) continue;

    const extraction = extractJsonToolData(jsonPayload, candidateTool, baseUrl, {});
    const validation = validateExtraction(candidateTool, extraction, rawJsonText);
    if (validation.valid) {
      const confidence = Math.min(
        0.95,
        Math.round((0.6 + validation.requiredCoverage * 0.25 + validation.typeAccuracy * 0.1) * 1000) /
          1000,
      );
      return {
        succeeded: true,
        repairedTool: candidateTool,
        diffs,
        validation,
        confidence,
        attempt: {
          tier: 1,
          strategyName: 'json_fallback_paths',
          succeeded: true,
          confidence,
          durationMs: Date.now() - startedAt,
          reason: `Healed ${diffs.length} JSON path(s) using fallback paths`,
          diffs,
          validationSummary: validation,
        },
      };
    }
  }

  return {
    succeeded: false,
    diffs: [],
    confidence: 0,
    attempt: {
      tier: 1,
      strategyName: 'json_fallback_paths',
      succeeded: false,
      confidence: 0,
      durationMs: Date.now() - startedAt,
      reason: 'No fallback JSON items path or field fallback selector satisfied contract validation',
    },
  };
}

export function runTier2JsonHealer(
  jsonPayload: unknown,
  tool: ToolSpec,
  baseUrl: string,
): JsonHealTierResult {
  const startedAt = Date.now();
  const rawJsonText = JSON.stringify(jsonPayload ?? null);

  if (isLikelyEmptyOrMaintenanceJson(jsonPayload)) {
    return {
      succeeded: false,
      diffs: [],
      confidence: 0,
      attempt: {
        tier: 2,
        strategyName: 'deterministic_json_schema_remapper',
        succeeded: false,
        confidence: 0,
        durationMs: Date.now() - startedAt,
        reason: 'JSON payload is empty or in maintenance mode; refusing to re-map schema',
      },
    };
  }

  const arrays = findJsonObjectArrays(jsonPayload);
  if (arrays.length === 0) {
    return {
      succeeded: false,
      diffs: [],
      confidence: 0,
      attempt: {
        tier: 2,
        strategyName: 'deterministic_json_schema_remapper',
        succeeded: false,
        confidence: 0,
        durationMs: Date.now() - startedAt,
        reason: 'No object arrays found in live JSON payload',
      },
    };
  }

  let bestCandidate:
    | {
        tool: ToolSpec;
        diffs: SelectorDiff[];
        validation: ValidationResult;
        confidence: number;
      }
    | undefined;

  const minItems = tool.minItems ?? 1;
  const baselineCount = tool.baselineSampleCount ?? 0;

  for (const arrayCandidate of arrays.slice(0, 10)) {
    if (arrayCandidate.items.length < minItems) continue;

    const leafCandidates = collectLeafCandidates(arrayCandidate.items);
    if (leafCandidates.length === 0) continue;

    const assignedField = assignJsonLeavesToFields(tool.fields, leafCandidates, 0.34);

    const requiredIndices = tool.fields
      .map((f, idx) => (f.required ? idx : -1))
      .filter((idx) => idx >= 0);
    const scoredIndices =
      requiredIndices.length > 0 ? requiredIndices : tool.fields.map((_, idx) => idx);
    const avgScore =
      scoredIndices.length > 0
        ? scoredIndices.reduce((sum, idx) => sum + (assignedField.get(idx)?.score ?? 0), 0) /
          scoredIndices.length
        : 0;

    if (avgScore < 0.38) continue;

    const candidateTool = deepClone(tool);
    candidateTool.itemsJsonPath = arrayCandidate.itemsPath;
    candidateTool.fields = tool.fields.map((field, idx) => {
      const match = assignedField.get(idx);
      if (!match) return deepClone(field);
      const prevPath = field.jsonPath || field.selector;
      const nextFallbacks =
        prevPath && prevPath !== match.cand.path
          ? Array.from(new Set([prevPath, ...field.fallbackSelectors])).slice(0, 5)
          : [...field.fallbackSelectors];
      return {
        ...deepClone(field),
        strategy: 'json_api',
        jsonPath: match.cand.path,
        selector: match.cand.path,
        fallbackSelectors: nextFallbacks,
      };
    });

    const diffs = computeJsonToolDiffs(tool, candidateTool);
    if (diffs.length === 0) continue;

    const extraction = extractJsonToolData(jsonPayload, candidateTool, baseUrl, {});
    const validation = validateExtraction(candidateTool, extraction, rawJsonText);
    if (!validation.valid) continue;

    const countBonus =
      baselineCount > 0
        ? 0.08 *
          (Math.min(extraction.rawItemCount, baselineCount) /
            Math.max(extraction.rawItemCount, baselineCount))
        : 0.04;
    const confidence = Math.min(
      0.97,
      Math.round(
        (avgScore * 0.56 +
          validation.requiredCoverage * 0.24 +
          validation.typeAccuracy * 0.12 +
          countBonus) *
          1000,
      ) / 1000,
    );

    if (!bestCandidate || confidence > bestCandidate.confidence) {
      bestCandidate = {
        tool: candidateTool,
        diffs,
        validation,
        confidence,
      };
    }
  }

  if (bestCandidate) {
    return {
      succeeded: true,
      repairedTool: bestCandidate.tool,
      diffs: bestCandidate.diffs,
      validation: bestCandidate.validation,
      confidence: bestCandidate.confidence,
      attempt: {
        tier: 2,
        strategyName: 'deterministic_json_schema_remapper',
        succeeded: true,
        confidence: bestCandidate.confidence,
        durationMs: Date.now() - startedAt,
        reason: `Re-mapped ${bestCandidate.diffs.length} JSON path(s) deterministically and passed contract validation`,
        diffs: bestCandidate.diffs,
        validationSummary: bestCandidate.validation,
      },
    };
  }

  return {
    succeeded: false,
    diffs: [],
    confidence: 0,
    attempt: {
      tier: 2,
      strategyName: 'deterministic_json_schema_remapper',
      succeeded: false,
      confidence: 0,
      durationMs: Date.now() - startedAt,
      reason: 'Could not deterministically re-map JSON schema to satisfy field contracts',
    },
  };
}

export async function runTier25EndpointRediscovery(
  options: Tier25RediscoveryOptions,
): Promise<Tier25RediscoveryResult> {
  const startedAt = Date.now();
  const { siteUrl, tool } = options;

  if (!options.headlessAdapter && !detectHeadlessEnvironment().ready) {
    return {
      succeeded: false,
      diffs: [],
      confidence: 0,
      attempt: {
        tier: 2,
        strategyName: 'endpoint_rediscovery',
        succeeded: false,
        confidence: 0,
        durationMs: Date.now() - startedAt,
        reason: 'Headless browser is unavailable for Tier 2.5 endpoint rediscovery',
      },
    };
  }

  let capturedApis: CapturedApiEndpoint[] = [];
  try {
    const timeoutMs = options.timeoutMs ?? 15000;
    if (options.headlessAdapter) {
      const res = await options.headlessAdapter.fetchHtml(siteUrl, {
        timeoutMs,
        headers: options.headers,
      });
      capturedApis = res.capturedApis ?? [];
    } else {
      const res = await fetchWithHeadlessBrowser(siteUrl, {
        timeoutMs,
        headers: options.headers,
        allowLocalhost: options.allowLocalhost,
        storageState: options.storageState,
        lookupImpl: options.lookupImpl,
        checkUrl: options.checkUrl,
      });
      capturedApis = res.capturedApis;
    }
  } catch (err) {
    return {
      succeeded: false,
      diffs: [],
      confidence: 0,
      attempt: {
        tier: 2,
        strategyName: 'endpoint_rediscovery',
        succeeded: false,
        confidence: 0,
        durationMs: Date.now() - startedAt,
        reason: `Headless rediscovery failed: ${err instanceof Error ? err.message : String(err)}`,
      },
    };
  }

  const expectedMethod = tool.method === 'POST' || tool.isGraphql ? 'POST' : 'GET';
  const matchingEndpoints = capturedApis.filter(
    (ep) => ep.method.toUpperCase() === expectedMethod && isRepeatable(ep),
  );
  if (matchingEndpoints.length === 0) {
    return {
      succeeded: false,
      diffs: [],
      confidence: 0,
      capturedApis,
      attempt: {
        tier: 2,
        strategyName: 'endpoint_rediscovery',
        succeeded: false,
        confidence: 0,
        durationMs: Date.now() - startedAt,
        reason: `Headless rediscovery captured no ${expectedMethod} JSON API endpoints`,
      },
    };
  }

  let bestRediscovered:
    | {
        tool: ToolSpec;
        payload: unknown;
        diffs: SelectorDiff[];
        validation: ValidationResult;
        confidence: number;
      }
    | undefined;

  let siteOrigin: string | undefined;
  try {
    siteOrigin = new URL(siteUrl).origin;
  } catch {
    siteOrigin = undefined;
  }

  for (const endpoint of matchingEndpoints) {
    let probe;
    try {
      const endpointHeaders = siteOrigin
        ? getSameOriginHeaders(endpoint.url, siteOrigin, options.headers)
        : undefined;
      probe = await probeCapturedApiDirectHttp(endpoint, {
        headers: endpointHeaders,
        siteOrigin,
        allowLocalhost: options.allowLocalhost,
        timeoutMs: Math.min(options.timeoutMs ?? 8000, 8000),
        fetchImpl: options.fetchImpl,
        lookupImpl: options.lookupImpl,
        checkUrl: options.checkUrl,
      });
    } catch {
      continue;
    }

    if (!probe.ok || probe.payload === undefined) {
      continue;
    }

    const endpointDiff: SelectorDiff = {
      toolName: tool.name,
      fieldName: 'urlTemplate',
      target: 'endpoint',
      before: tool.urlTemplate,
      after: endpoint.url,
    };

    const directCandidate = deepClone(tool);
    directCandidate.urlTemplate = endpoint.url;
    if (probe.itemsPath) {
      directCandidate.itemsJsonPath = probe.itemsPath;
    }
    const rawJsonText = JSON.stringify(probe.payload);
    const directExtraction = extractJsonToolData(
      probe.payload,
      directCandidate,
      endpoint.url,
      {},
    );
    const directValidation = validateExtraction(
      directCandidate,
      directExtraction,
      rawJsonText,
    );

    if (directValidation.valid) {
      const schemaDiffs = computeJsonToolDiffs(tool, directCandidate);
      const diffs =
        tool.urlTemplate !== endpoint.url ? [endpointDiff, ...schemaDiffs] : schemaDiffs;
      if (diffs.length > 0) {
        const confidence = Math.min(
          0.96,
          Math.round(
            (0.65 + directValidation.requiredCoverage * 0.2 + directValidation.typeAccuracy * 0.1) *
              1000,
          ) / 1000,
        );
        if (!bestRediscovered || confidence > bestRediscovered.confidence) {
          bestRediscovered = {
            tool: directCandidate,
            payload: probe.payload,
            diffs,
            validation: directValidation,
            confidence,
          };
        }
        continue;
      }
    }

    const toolWithNewUrl = deepClone(tool);
    toolWithNewUrl.urlTemplate = endpoint.url;
    const tier2 = runTier2JsonHealer(probe.payload, toolWithNewUrl, endpoint.url);
    if (tier2.succeeded && tier2.repairedTool && tier2.validation) {
      const diffs =
        tool.urlTemplate !== endpoint.url ? [endpointDiff, ...tier2.diffs] : tier2.diffs;
      if (!bestRediscovered || tier2.confidence > bestRediscovered.confidence) {
        bestRediscovered = {
          tool: tier2.repairedTool,
          payload: probe.payload,
          diffs,
          validation: tier2.validation,
          confidence: tier2.confidence,
        };
      }
    }
  }

  if (bestRediscovered) {
    return {
      succeeded: true,
      repairedTool: bestRediscovered.tool,
      rediscoveredPayload: bestRediscovered.payload,
      rediscoveredUrl: bestRediscovered.tool.urlTemplate,
      capturedApis,
      diffs: bestRediscovered.diffs,
      validation: bestRediscovered.validation,
      confidence: bestRediscovered.confidence,
      attempt: {
        tier: 2,
        strategyName: 'endpoint_rediscovery',
        succeeded: true,
        confidence: bestRediscovered.confidence,
        durationMs: Date.now() - startedAt,
        reason: `Rediscovered live JSON endpoint "${bestRediscovered.tool.urlTemplate}" (${bestRediscovered.diffs.length} diff(s)) and passed contract validation`,
        diffs: bestRediscovered.diffs,
        validationSummary: bestRediscovered.validation,
      },
    };
  }

  return {
    succeeded: false,
    diffs: [],
    confidence: 0,
    capturedApis,
    attempt: {
      tier: 2,
      strategyName: 'endpoint_rediscovery',
      succeeded: false,
      confidence: 0,
      durationMs: Date.now() - startedAt,
      reason: 'Captured JSON endpoints during rediscovery did not satisfy tool contract',
    },
  };
}
