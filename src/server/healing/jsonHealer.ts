import type {
  CapturedApiEndpoint,
  FieldRecipe,
  HealAttempt,
  SelectorDiff,
  SemanticFingerprint,
  ToolSpec,
  ValidationResult,
  ValueType,
} from '../../shared/types.js';
import {
  findAllJsonObjectArrays,
  probeCapturedApiDirectHttp,
} from '../discovery/apiPromoter.js';
import type { HeadlessAdapter } from '../discovery/fetcher.js';
import {
  detectHeadlessEnvironment,
  fetchWithHeadlessBrowser,
} from '../discovery/headlessBrowser.js';
import {
  inferValueType,
  jaccardSimilarity,
  matchesValueType,
} from '../discovery/fingerprint.js';
import { resolveJsonPath } from '../discovery/structuredExtractor.js';
import {
  extractJsonToolData,
  isLikelyEmptyOrMaintenanceJson,
  validateExtraction,
} from './contractValidator.js';
import { splitIdentifierTokens } from './selectorUtils.js';
import {
  callLlmChatTurn,
  resolveEffectiveLlmConfig,
  type LlmChatMessage,
  type LlmChatTurnResult,
  type Tier3Options,
} from './tier3LlmHealer.js';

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
  headlessAdapter?: HeadlessAdapter;
  fetchImpl?: typeof fetch;
}

export interface Tier25RediscoveryResult extends JsonHealTierResult {
  rediscoveredPayload?: unknown;
  rediscoveredUrl?: string;
  capturedApis?: CapturedApiEndpoint[];
}

interface JsonLeafCandidate {
  path: string;
  rawValues: unknown[];
  values: string[];
  coverage: number;
  tokens: string[];
  multiple: boolean;
}

interface JsonLlmProposal {
  itemsJsonPath?: string;
  fields?: Array<{
    name: string;
    jsonPath: string;
  }>;
  confidence?: number;
  reasoning?: string;
}

const PLAIN_NUMBER_RE = /^[+-]?\d+(?:\.\d+)?$/;

const COMMON_ITEMS_PATHS = [
  '$',
  'items',
  'data',
  'results',
  'records',
  'products',
  'jobs',
  'entries',
  'catalog',
  'listings',
  'list',
  'rows',
  'hits',
  'nodes',
  'data.items',
  'data.results',
  'data.records',
  'payload.items',
  'payload.records',
  'payload.data',
  'response.items',
  'response.results',
];

const JSON_TOKEN_SYNONYM_GROUPS: string[][] = [
  [
    'title',
    'headline',
    'name',
    'heading',
    'label',
    'subject',
    'product',
    'item',
    'role',
    'position',
    'job',
    'model',
    'book',
  ],
  [
    'price',
    'unit_price',
    'unitprice',
    'cost',
    'amount',
    'amt',
    'fee',
    'rate',
    'pricing',
    'msrp',
    'salary',
    'comp',
    'compensation',
    'pay',
    'usd',
    'eur',
    'gbp',
  ],
  [
    'category',
    'group',
    'sector',
    'department',
    'dept',
    'genre',
    'section',
    'topic',
    'kind',
    'type',
    'tag',
    'tags',
    'segment',
    'division',
    'skills',
  ],
  ['rating', 'stars', 'score', 'rank', 'grade', 'review', 'reviews'],
  [
    'url',
    'link',
    'href',
    'permalink',
    'uri',
    'path',
    'detail',
    'more',
    'apply',
  ],
  [
    'description',
    'summary',
    'blurb',
    'desc',
    'excerpt',
    'details',
    'body',
    'copy',
    'text',
    'bio',
    'snippet',
    'overview',
    'notes',
  ],
  [
    'image',
    'img',
    'photo',
    'thumb',
    'thumbnail',
    'picture',
    'avatar',
    'cover',
    'media',
  ],
  ['stock', 'status', 'availability', 'inventory', 'available', 'state', 'badge'],
  [
    'date',
    'time',
    'published',
    'updated',
    'created',
    'posted',
    'timestamp',
    'when',
  ],
  [
    'author',
    'byline',
    'writer',
    'seller',
    'brand',
    'vendor',
    'creator',
    'publisher',
    'company',
    'employer',
    'org',
    'organization',
    'manufacturer',
  ],
  ['sku', 'code', 'id', 'ref', 'isbn', 'identifier', 'serial'],
  ['location', 'city', 'country', 'region', 'address', 'place', 'remote', 'office'],
];

const JSON_SYNONYM_LOOKUP = new Map<string, Set<string>>();
for (const group of JSON_TOKEN_SYNONYM_GROUPS) {
  const groupSet = new Set(group);
  for (const word of group) {
    JSON_SYNONYM_LOOKUP.set(word, groupSet);
  }
}

function deepClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function resolvePathAllowingRoot(source: unknown, pathExpr: string): unknown {
  const trimmed = pathExpr.trim();
  if (!trimmed || trimmed === '$' || trimmed === '.') {
    return source;
  }
  const cleaned = trimmed.replace(/^\$\.?/, '');
  if (!cleaned) return source;
  return resolveJsonPath(source, cleaned);
}

function expandJsonTokens(tokens: string[]): string[] {
  const expanded = new Set<string>();
  for (const tok of tokens) {
    const low = tok.toLowerCase();
    expanded.add(low);
    const syns = JSON_SYNONYM_LOOKUP.get(low);
    if (syns) {
      for (const s of syns) expanded.add(s);
    }
  }
  return Array.from(expanded);
}

function extractKeyTokens(pathExpr: string): string[] {
  const set = new Set<string>();
  for (const tok of splitIdentifierTokens(pathExpr)) {
    set.add(tok);
  }
  const lastSeg = pathExpr.split('.').slice(-1)[0]?.toLowerCase().trim();
  if (lastSeg && lastSeg.length >= 2) {
    set.add(lastSeg);
  }
  return Array.from(set);
}

function matchesJsonValueType(strVal: string, valueType: ValueType): boolean {
  if (matchesValueType(strVal, valueType)) {
    return true;
  }
  if ((valueType === 'number' || valueType === 'price') && PLAIN_NUMBER_RE.test(strVal.trim())) {
    return true;
  }
  return false;
}

function computeLengthSimilarity(values: string[], fp: SemanticFingerprint): number {
  if (values.length === 0 || fp.lengthAvg <= 0) return 0.5;
  const avg = values.reduce((sum, v) => sum + v.length, 0) / values.length;
  const ratio = Math.min(avg, fp.lengthAvg) / Math.max(avg, fp.lengthAvg);
  const inBounds =
    avg >= fp.lengthMin * 0.45 && avg <= Math.max(fp.lengthMax * 2.2, fp.lengthMax + 40);
  return inBounds ? Math.min(1, ratio * 0.8 + 0.2) : ratio * 0.7;
}

function computeSampleSimilarity(values: string[], sampleValues: string[]): number {
  if (values.length === 0 || sampleValues.length === 0) return 0;
  const normSamples = sampleValues.map((s) => s.toLowerCase().trim()).filter(Boolean);
  const normValues = values.map((v) => v.toLowerCase().trim()).filter(Boolean);

  let exactMatches = 0;
  for (const val of normValues) {
    if (normSamples.includes(val)) {
      exactMatches++;
    }
  }
  if (exactMatches > 0) {
    return Math.min(1, exactMatches / Math.min(normSamples.length, normValues.length));
  }

  const sampleWords = new Set(normSamples.flatMap((s) => splitIdentifierTokens(s)));
  const valueWords = new Set(normValues.flatMap((v) => splitIdentifierTokens(v)));
  if (sampleWords.size === 0 || valueWords.size === 0) return 0;
  return jaccardSimilarity(Array.from(sampleWords), Array.from(valueWords)) * 0.85;
}

function collectLeafCandidates(items: Record<string, unknown>[]): JsonLeafCandidate[] {
  const leafMap = new Map<
    string,
    { rawValues: unknown[]; values: string[]; hits: number; multiple: boolean }
  >();

  const walkObject = (
    node: Record<string, unknown>,
    prefix: string,
    depth: number,
    seenInItem: Set<string>,
  ) => {
    if (depth > 4) return;
    for (const [key, val] of Object.entries(node)) {
      if (val === undefined || val === null) continue;
      const path = prefix ? `${prefix}.${key}` : key;
      if (seenInItem.has(path)) continue;

      if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
        const strVal = String(val).replace(/\s+/g, ' ').trim();
        if (!strVal) continue;
        seenInItem.add(path);
        const entry = leafMap.get(path) ?? {
          rawValues: [],
          values: [],
          hits: 0,
          multiple: false,
        };
        entry.rawValues.push(val);
        entry.values.push(strVal);
        entry.hits++;
        leafMap.set(path, entry);
      } else if (Array.isArray(val)) {
        const primitives = val.filter(
          (v) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean',
        );
        if (primitives.length > 0 && primitives.length === val.length) {
          seenInItem.add(path);
          const entry = leafMap.get(path) ?? {
            rawValues: [],
            values: [],
            hits: 0,
            multiple: true,
          };
          entry.multiple = true;
          entry.rawValues.push(primitives);
          entry.values.push(primitives.map(String).join(', '));
          entry.hits++;
          leafMap.set(path, entry);
        }
      } else if (isPlainObject(val)) {
        walkObject(val, path, depth + 1, seenInItem);
      }
    }
  };

  const sampleItems = items.slice(0, 30);
  for (const item of sampleItems) {
    walkObject(item, '', 0, new Set<string>());
  }

  const total = Math.max(1, sampleItems.length);
  const candidates: JsonLeafCandidate[] = [];
  for (const [path, info] of leafMap.entries()) {
    candidates.push({
      path,
      rawValues: info.rawValues,
      values: info.values,
      coverage: info.hits / total,
      tokens: extractKeyTokens(path),
      multiple: info.multiple,
    });
  }
  return candidates;
}

function scoreJsonLeafCandidate(field: FieldRecipe, cand: JsonLeafCandidate): number {
  const fp = field.fingerprint;
  if (cand.values.length === 0 || cand.coverage < 0.4) return 0;

  const typeHits = cand.values.filter((v) => matchesJsonValueType(v, field.valueType)).length;
  const typeMatchRatio = typeHits / cand.values.length;

  if (field.valueType !== 'text' && typeMatchRatio < 0.6) {
    return 0;
  }

  const fpTokens = Array.from(
    new Set([
      ...fp.semanticTokens,
      ...extractKeyTokens(field.name),
      ...extractKeyTokens(field.jsonPath || field.selector),
    ]),
  );

  let typeScore = typeMatchRatio;
  if (field.valueType === 'text') {
    const allBooleans = cand.rawValues.every((v) => typeof v === 'boolean');
    const allNumbers = cand.rawValues.every((v) => typeof v === 'number');
    const inferred = allBooleans
      ? 'boolean'
      : allNumbers
        ? 'number'
        : inferValueType(cand.values, { tokens: cand.tokens });
    if (['price', 'url', 'image', 'email', 'boolean'].includes(inferred)) {
      typeScore = 0.12;
    } else if (inferred === 'number' || inferred === 'date') {
      const expectsNumOrDate = fpTokens.some((tok) =>
        ['rating', 'stars', 'score', 'count', 'year', 'date', 'sku', 'id', 'stock', 'rank'].includes(
          tok,
        ),
      );
      typeScore = expectsNumOrDate ? 0.85 : 0.3;
    }
  }

  let regexBonus = 0;
  if (fp.regexHint) {
    try {
      const re = new RegExp(fp.regexHint, 'i');
      const regexRatio =
        cand.values.filter((v) => re.test(v)).length / Math.max(1, cand.values.length);
      regexBonus = regexRatio * 0.08;
    } catch {
      void 0;
    }
  }

  const exactTokenSim = jaccardSimilarity(cand.tokens, fpTokens);
  const expandedTokenSim = jaccardSimilarity(
    expandJsonTokens(cand.tokens),
    expandJsonTokens(fpTokens),
  );
  const tokenScore = Math.max(exactTokenSim, expandedTokenSim * 0.94);

  const lengthScore = computeLengthSimilarity(cand.values, fp);
  const sampleScore = computeSampleSimilarity(cand.values, fp.sampleValues);

  const baseScore =
    typeScore * 0.34 + tokenScore * 0.36 + lengthScore * 0.14 + sampleScore * 0.16 + regexBonus;
  return Math.min(1, baseScore * (0.72 + 0.28 * cand.coverage));
}

function computeJsonToolDiffs(before: ToolSpec, after: ToolSpec): SelectorDiff[] {
  const diffs: SelectorDiff[] = [];
  if ((before.itemsJsonPath ?? '$') !== (after.itemsJsonPath ?? '$')) {
    diffs.push({
      toolName: after.name,
      target: 'container',
      before: before.itemsJsonPath ?? '$',
      after: after.itemsJsonPath ?? '$',
    });
  }
  for (let i = 0; i < after.fields.length; i++) {
    const bField = before.fields[i];
    const aField = after.fields[i];
    if (!bField || !aField) continue;
    const bPath = bField.jsonPath || bField.selector;
    const aPath = aField.jsonPath || aField.selector;
    if (bPath !== aPath || bField.strategy !== aField.strategy) {
      diffs.push({
        toolName: after.name,
        fieldName: aField.name,
        target: 'field',
        before: bPath,
        after: aPath,
        beforeStrategy: bField.strategy,
        afterStrategy: aField.strategy,
      });
    }
  }
  return diffs;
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

  const arrays = findAllJsonObjectArrays(jsonPayload);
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

    interface ScoredPair {
      fieldIdx: number;
      candIdx: number;
      score: number;
    }

    const pairs: ScoredPair[] = [];
    for (let fIdx = 0; fIdx < tool.fields.length; fIdx++) {
      const field = tool.fields[fIdx];
      for (let cIdx = 0; cIdx < leafCandidates.length; cIdx++) {
        const cand = leafCandidates[cIdx];
        const score = scoreJsonLeafCandidate(field, cand);
        if (score >= 0.34) {
          pairs.push({ fieldIdx: fIdx, candIdx: cIdx, score });
        }
      }
    }

    pairs.sort((a, b) => b.score - a.score);

    const assignedField = new Map<number, { cand: JsonLeafCandidate; score: number }>();
    const usedPaths = new Set<string>();

    for (const pair of pairs) {
      if (assignedField.has(pair.fieldIdx)) continue;
      const cand = leafCandidates[pair.candIdx];
      if (usedPaths.has(cand.path)) continue;
      assignedField.set(pair.fieldIdx, { cand, score: pair.score });
      usedPaths.add(cand.path);
    }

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

  const getEndpoints = capturedApis.filter((ep) => ep.method.toUpperCase() === 'GET');
  if (getEndpoints.length === 0) {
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
        reason: 'Headless rediscovery captured no GET JSON API endpoints',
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

  for (const endpoint of getEndpoints) {
    let probe;
    try {
      probe = await probeCapturedApiDirectHttp(endpoint, {
        headers: options.headers,
        allowLocalhost: options.allowLocalhost,
        timeoutMs: Math.min(options.timeoutMs ?? 8000, 8000),
        fetchImpl: options.fetchImpl,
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

function buildCompactJsonSample(payload: unknown, maxChars = 4500): string {
  const prune = (node: unknown, depth: number): unknown => {
    if (typeof node === 'string') {
      return node.length > 140 ? `${node.slice(0, 137)}...` : node;
    }
    if (typeof node === 'number' || typeof node === 'boolean' || node === null) {
      return node;
    }
    if (depth >= 5) {
      if (Array.isArray(node)) return `[Array(${node.length})]`;
      if (isPlainObject(node)) return '[Object]';
      return undefined;
    }
    if (Array.isArray(node)) {
      return node.slice(0, 3).map((item) => prune(item, depth + 1));
    }
    if (isPlainObject(node)) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node).slice(0, 20)) {
        out[k] = prune(v, depth + 1);
      }
      return out;
    }
    return undefined;
  };

  const raw = JSON.stringify(prune(payload, 0));
  return raw.length > maxChars ? `${raw.slice(0, maxChars - 3)}...` : raw;
}

function extractJsonProposalFromText(raw: string): JsonLlmProposal | null {
  const trimmed = raw.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1)) as JsonLlmProposal;
  } catch {
    return null;
  }
}

function buildJsonRepairPrompt(tool: ToolSpec, compactJsonSample: string): string {
  const specSummary = {
    toolName: tool.name,
    previousItemsJsonPath: tool.itemsJsonPath ?? '$',
    fields: tool.fields.map((f) => ({
      name: f.name,
      valueType: f.valueType,
      required: f.required,
      previousJsonPath: f.jsonPath || f.selector,
      semanticTokens: f.fingerprint.semanticTokens.slice(0, 8),
      baselineSamples: f.fingerprint.sampleValues.slice(0, 3),
    })),
  };

  return [
    'You are a JSON API schema repair engine for web2mcp.',
    'Given a broken JSON extraction recipe and a compact live JSON response sample, propose the new dot-notation itemsJsonPath and relative field jsonPath values.',
    'Rules:',
    '- Return STRICT JSON only (no prose outside JSON).',
    '- Use "$" for itemsJsonPath if the root payload is already the items array, otherwise dot notation like "items" or "payload.records".',
    '- Field jsonPath values must be relative to each item object (e.g. "headline", "pricing.unit_price").',
    '- If the payload is empty or in maintenance mode and the data does not exist, return {"itemsJsonPath": "$", "fields": [], "confidence": 0, "reasoning": "data absent"}.',
    'Output JSON schema:',
    '{"itemsJsonPath": string, "fields": [{"name": string, "jsonPath": string}], "confidence": number, "reasoning": string}',
    '',
    'BROKEN_RECIPE:',
    JSON.stringify(specSummary),
    '',
    'JSON_SAMPLE:',
    compactJsonSample,
  ].join('\n');
}

type JsonProposalEvaluation =
  | {
      kind: 'ok';
      candidateTool: ToolSpec;
      diffs: SelectorDiff[];
      validation: ValidationResult;
      confidence: number;
    }
  | {
      kind: 'declined';
      reason: string;
    }
  | {
      kind: 'parse_error';
      reason: string;
    }
  | {
      kind: 'no_changes';
      reason: string;
    }
  | {
      kind: 'validation_failed';
      diffs: SelectorDiff[];
      validation: ValidationResult;
      reason: string;
    };

function evaluateJsonProposal(
  rawResponse: string,
  tool: ToolSpec,
  jsonPayload: unknown,
  rawJsonText: string,
  baseUrl: string,
): JsonProposalEvaluation {
  const proposal = extractJsonProposalFromText(rawResponse);
  if (!proposal || !Array.isArray(proposal.fields) || proposal.fields.length === 0) {
    if (proposal && Array.isArray(proposal.fields) && proposal.fields.length === 0 && proposal.reasoning) {
      return {
        kind: 'declined',
        reason: `LLM declined JSON repair: ${proposal.reasoning}`,
      };
    }
    return {
      kind: 'parse_error',
      reason: 'LLM returned invalid or empty JSON schema repair proposal',
    };
  }

  const candidateTool = deepClone(tool);
  if (typeof proposal.itemsJsonPath === 'string' && proposal.itemsJsonPath.trim().length > 0) {
    candidateTool.itemsJsonPath = proposal.itemsJsonPath.trim();
  }

  for (const proposedField of proposal.fields) {
    if (!proposedField?.name || !proposedField?.jsonPath) continue;
    const idx = candidateTool.fields.findIndex((f) => f.name === proposedField.name);
    if (idx < 0) continue;

    const existing = candidateTool.fields[idx];
    const nextPath = proposedField.jsonPath.trim();
    const prevPath = existing.jsonPath || existing.selector;
    const nextFallbacks =
      prevPath && prevPath !== nextPath
        ? Array.from(new Set([prevPath, ...existing.fallbackSelectors])).slice(0, 5)
        : [...existing.fallbackSelectors];

    candidateTool.fields[idx] = {
      ...existing,
      strategy: 'json_api',
      jsonPath: nextPath,
      selector: nextPath,
      fallbackSelectors: nextFallbacks,
    };
  }

  const diffs = computeJsonToolDiffs(tool, candidateTool);
  if (diffs.length === 0) {
    return {
      kind: 'no_changes',
      reason: 'LLM proposal did not modify any broken JSON paths',
    };
  }

  const extraction = extractJsonToolData(jsonPayload, candidateTool, baseUrl, {});
  const validation = validateExtraction(candidateTool, extraction, rawJsonText);

  if (!validation.valid) {
    return {
      kind: 'validation_failed',
      diffs,
      validation,
      reason: `LLM JSON proposal rejected by contract validator: ${validation.issues.join('; ')}`,
    };
  }

  const reportedConfidence =
    typeof proposal.confidence === 'number' && proposal.confidence > 0 && proposal.confidence <= 1
      ? proposal.confidence
      : 0.82;
  const confidence = Math.min(
    0.95,
    Math.round(
      (reportedConfidence * 0.5 + validation.requiredCoverage * 0.3 + validation.typeAccuracy * 0.2) *
        1000,
    ) / 1000,
  );

  return {
    kind: 'ok',
    candidateTool,
    diffs,
    validation,
    confidence,
  };
}

function buildJsonRefinementMessage(
  evaluation: Exclude<JsonProposalEvaluation, { kind: 'ok' }>,
): string {
  const details =
    evaluation.kind === 'validation_failed'
      ? `Dry-run validation failed (${evaluation.validation.failureKind}): ${evaluation.validation.issues.join('; ')}`
      : evaluation.reason;
  return [
    'Your previous JSON schema repair proposal failed verification:',
    details,
    'Please fix the JSON paths and return ONLY valid STRICT JSON matching:',
    '{"itemsJsonPath": string, "fields": [{"name": string, "jsonPath": string}], "confidence": number, "reasoning": string}',
  ].join('\n');
}

export async function runTier3JsonLlmHealer(
  jsonPayload: unknown,
  tool: ToolSpec,
  baseUrl: string,
  options: Tier3Options,
): Promise<JsonHealTierResult> {
  const startedAt = Date.now();
  const { config: llmConfig } = resolveEffectiveLlmConfig(options.llmConfig);

  if (!llmConfig.enabled || llmConfig.provider === 'none') {
    return {
      succeeded: false,
      diffs: [],
      confidence: 0,
      attempt: {
        tier: 3,
        strategyName: 'llm_json_repair',
        succeeded: false,
        confidence: 0,
        durationMs: Date.now() - startedAt,
        reason: 'Tier 3 LLM healing is disabled',
      },
    };
  }

  if (llmConfig.provider !== 'ollama' && (!llmConfig.apiKey || llmConfig.apiKey.trim() === '')) {
    return {
      succeeded: false,
      diffs: [],
      confidence: 0,
      attempt: {
        tier: 3,
        strategyName: `llm_json_${llmConfig.provider}`,
        succeeded: false,
        confidence: 0,
        durationMs: Date.now() - startedAt,
        reason: `No API key configured for provider "${llmConfig.provider}"`,
      },
    };
  }

  if (isLikelyEmptyOrMaintenanceJson(jsonPayload)) {
    return {
      succeeded: false,
      diffs: [],
      confidence: 0,
      attempt: {
        tier: 3,
        strategyName: `llm_json_${llmConfig.provider}`,
        succeeded: false,
        confidence: 0,
        durationMs: Date.now() - startedAt,
        reason: 'Target JSON payload is empty or in maintenance mode; skipped LLM healing',
      },
    };
  }

  const compactSample = buildCompactJsonSample(jsonPayload, 4500);
  const prompt = buildJsonRepairPrompt(tool, compactSample);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const rawJsonText = JSON.stringify(jsonPayload);
  const messages: LlmChatMessage[] = [
    { role: 'system', content: 'Return strict JSON schema repair proposals only.' },
    { role: 'user', content: prompt },
  ];

  let turn1: LlmChatTurnResult;
  try {
    turn1 = await callLlmChatTurn(llmConfig, messages, fetchImpl);
  } catch (err) {
    return {
      succeeded: false,
      diffs: [],
      confidence: 0,
      attempt: {
        tier: 3,
        strategyName: `llm_json_${llmConfig.provider}`,
        succeeded: false,
        confidence: 0,
        durationMs: Date.now() - startedAt,
        reason: `LLM request failed: ${err instanceof Error ? err.message : String(err)}`,
      },
    };
  }

  const eval1 = evaluateJsonProposal(turn1.content, tool, jsonPayload, rawJsonText, baseUrl);
  if (eval1.kind === 'ok') {
    return {
      succeeded: true,
      repairedTool: eval1.candidateTool,
      diffs: eval1.diffs,
      validation: eval1.validation,
      confidence: eval1.confidence,
      attempt: {
        tier: 3,
        strategyName: `llm_json_${llmConfig.provider}`,
        succeeded: true,
        confidence: eval1.confidence,
        durationMs: Date.now() - startedAt,
        reason: `LLM (${llmConfig.provider}) healed ${eval1.diffs.length} JSON path(s) and passed dry-run validation`,
        diffs: eval1.diffs,
        validationSummary: eval1.validation,
      },
    };
  }

  if (eval1.kind === 'declined') {
    return {
      succeeded: false,
      diffs: [],
      confidence: 0,
      attempt: {
        tier: 3,
        strategyName: `llm_json_${llmConfig.provider}`,
        succeeded: false,
        confidence: 0,
        durationMs: Date.now() - startedAt,
        reason: eval1.reason,
      },
    };
  }

  const assistantMessage: LlmChatMessage = {
    role: 'assistant',
    content: turn1.content,
    ...(turn1.reasoningDetails !== undefined ? { reasoning_details: turn1.reasoningDetails } : {}),
  };
  const refinementMessage: LlmChatMessage = {
    role: 'user',
    content: buildJsonRefinementMessage(eval1),
  };

  let turn2: LlmChatTurnResult;
  try {
    turn2 = await callLlmChatTurn(
      llmConfig,
      [...messages, assistantMessage, refinementMessage],
      fetchImpl,
    );
  } catch (err) {
    const diffs = eval1.kind === 'validation_failed' ? eval1.diffs : [];
    const validation = eval1.kind === 'validation_failed' ? eval1.validation : undefined;
    return {
      succeeded: false,
      diffs,
      ...(validation ? { validation } : {}),
      confidence: 0,
      attempt: {
        tier: 3,
        strategyName: `llm_json_${llmConfig.provider}`,
        succeeded: false,
        confidence: 0,
        durationMs: Date.now() - startedAt,
        reason: `${eval1.reason}; refinement turn failed: ${err instanceof Error ? err.message : String(err)}`,
        ...(diffs.length > 0 ? { diffs } : {}),
        ...(validation ? { validationSummary: validation } : {}),
      },
    };
  }

  const eval2 = evaluateJsonProposal(turn2.content, tool, jsonPayload, rawJsonText, baseUrl);
  if (eval2.kind === 'ok') {
    return {
      succeeded: true,
      repairedTool: eval2.candidateTool,
      diffs: eval2.diffs,
      validation: eval2.validation,
      confidence: eval2.confidence,
      attempt: {
        tier: 3,
        strategyName: `llm_json_${llmConfig.provider}`,
        succeeded: true,
        confidence: eval2.confidence,
        durationMs: Date.now() - startedAt,
        reason: `LLM (${llmConfig.provider}) healed ${eval2.diffs.length} JSON path(s) after refinement turn and passed dry-run validation`,
        diffs: eval2.diffs,
        validationSummary: eval2.validation,
      },
    };
  }

  const finalEval =
    eval2.kind === 'validation_failed'
      ? eval2
      : eval1.kind === 'validation_failed'
        ? eval1
        : eval2;
  const finalDiffs = finalEval.kind === 'validation_failed' ? finalEval.diffs : [];
  const finalValidation = finalEval.kind === 'validation_failed' ? finalEval.validation : undefined;

  return {
    succeeded: false,
    diffs: finalDiffs,
    ...(finalValidation ? { validation: finalValidation } : {}),
    confidence: 0,
    attempt: {
      tier: 3,
      strategyName: `llm_json_${llmConfig.provider}`,
      succeeded: false,
      confidence: 0,
      durationMs: Date.now() - startedAt,
      reason: eval2.reason,
      ...(finalDiffs.length > 0 ? { diffs: finalDiffs } : {}),
      ...(finalValidation ? { validationSummary: finalValidation } : {}),
    },
  };
}
