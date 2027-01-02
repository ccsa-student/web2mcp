import crypto from 'node:crypto';
import type {
  CapturedApiEndpoint,
  FieldRecipe,
  JsonPaginationConfig,
  SemanticFingerprint,
  ToolParam,
  ToolSpec,
  ValueType,
} from '../../shared/types.js';
import { isRedirectedToAuthUrl } from '../healing/authGuard.js';
import { splitIdentifierTokens } from '../healing/selectorUtils.js';
import { buildToolRequestBody, buildToolRequestUrl } from '../healing/toolUrlBuilder.js';
import { isActionKey, isReadingCall, isWriteLike, uniqueName } from './apiPatterns.js';
import {
  assertSafeResolvedUrl,
  fetchPage,
  getSameOriginHeaders,
  type DnsLookupFn,
  type UrlCheck,
} from './fetcher.js';
import { getRegexHintForType, inferValueType, matchesValueType } from './fingerprint.js';
import { filterSafeRequestHeaders } from './headlessBrowser.js';
import { isDataName } from './privateNames.js';
import { resolveJsonPath } from './structuredExtractor.js';
import { asciiName } from './textScripts.js';

export interface JsonItemsArrayMatch {
  itemsPath: string;
  items: Record<string, unknown>[];
}

export interface DirectHttpProbeOptions {
  headers?: Record<string, string>;
  siteOrigin?: string;
  allowLocalhost?: boolean;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  lookupImpl?: DnsLookupFn;
  checkUrl?: UrlCheck;
}

export interface DirectHttpProbeResult {
  ok: boolean;
  statusCode: number;
  payload?: unknown;
  itemsPath?: string;
  items?: Record<string, unknown>[];
  single?: true;
  responseHeaders?: Record<string, string>;
  reason?: string;
}

export interface PromoteApiOptions extends DirectHttpProbeOptions {
  existingToolNames?: string[];
  toolName?: string;
}

export interface PromoteApiResult {
  tool: ToolSpec;
  updatedApi: CapturedApiEndpoint;
}

export class ApiPromotionError extends Error {
  readonly statusCode: number;
  readonly reason: string;
  readonly updatedApi: CapturedApiEndpoint;

  constructor(reason: string, statusCode: number, updatedApi: CapturedApiEndpoint) {
    super(reason);
    this.name = 'ApiPromotionError';
    this.statusCode = statusCode;
    this.reason = reason;
    this.updatedApi = updatedApi;
  }
}

export const PREFERRED_COLLECTION_KEYS = new Set([
  'items',
  'data',
  'results',
  'records',
  'entries',
  'products',
  'jobs',
  'posts',
  'articles',
  'stories',
  'rows',
  'hits',
  'list',
  'nodes',
  'edges',
  'catalog',
  'listings',
  'offers',
  'books',
]);

export const MAX_FIELDS = 12;

const GENERIC_PATH_SEGMENTS = new Set([
  'api',
  'v1',
  'v2',
  'v3',
  'v4',
  'v5',
  'lab',
  'spa',
  'public',
  'private',
  'data',
  'json',
  'get',
  'list',
  'fetch',
  'query',
  'search',
  'rest',
  'graphql',
]);

const PRIMARY_SEMANTIC_TOKENS = new Set([
  'title',
  'name',
  'headline',
  'heading',
  'price',
  'cost',
  'amount',
  'salary',
  'category',
  'group',
  'sector',
  'rating',
  'stars',
  'score',
  'url',
  'link',
  'href',
  'description',
  'summary',
  'blurb',
  'company',
  'author',
  'location',
  'date',
  'sku',
  'id',
]);

const NON_PRIMARY_API_RE =
  /(announcement|banner|notice|filter|facet|config|metadata|meta|telemetry|ingest|analytics|clerk|environment|status|health|uptime)/i;

const NON_CONTENT_PATH_TOKENS = new Set([
  'api',
  'v1',
  'v2',
  'v3',
  'v4',
  'v5',
  'public',
  'private',
  'frontend',
  'backend',
  'rest',
  'json',
  'list',
  'recent',
  'all',
  'new',
  'index',
  'find',
  'search',
  'query',
  'get',
  'fetch',
  'data',
  'page',
  'items',
  'test',
  'sites',
  'en',
]);

function normalizePathKeyword(token: string): string {
  if (token.length >= 4 && token.endsWith('s') && !token.endsWith('ss') && !token.endsWith('us')) {
    return token.slice(0, -1);
  }
  return token;
}

function extractPathKeywords(rawUrl: string): Set<string> {
  const keywords = new Set<string>();
  try {
    const parsed = new URL(rawUrl);
    for (const seg of parsed.pathname.split('/')) {
      const cleaned = seg.replace(/\.[a-z0-9]+$/i, '');
      for (const tok of splitIdentifierTokens(cleaned)) {
        if (tok.length >= 3 && !NON_CONTENT_PATH_TOKENS.has(tok)) {
          keywords.add(normalizePathKeyword(tok));
        }
      }
    }
  } catch {
    void 0;
  }
  return keywords;
}

export function isNonPrimaryApiCandidate(api: { url: string; itemsJsonPath?: string }): boolean {
  if (NON_PRIMARY_API_RE.test(api.url)) return true;
  if (api.itemsJsonPath && NON_PRIMARY_API_RE.test(api.itemsJsonPath)) return true;
  return false;
}

export function scoreCapturedApiForPromotion(
  api: { url: string; itemsJsonPath?: string },
  itemCount: number,
  sampleKeyCount: number,
  pageUrl: string,
): number {
  let score = Math.min(itemCount, 100) * 2 + Math.min(sampleKeyCount, 15) * 15;

  let sameOrigin = false;
  try {
    sameOrigin = new URL(api.url).origin === new URL(pageUrl).origin;
  } catch {
    sameOrigin = false;
  }
  score += sameOrigin ? 400 : -250;

  const pageKeywords = extractPathKeywords(pageUrl);
  const apiKeywords = extractPathKeywords(api.url);
  let sharedCount = 0;
  for (const kw of pageKeywords) {
    if (apiKeywords.has(kw)) {
      sharedCount++;
    }
  }
  score += Math.min(sharedCount, 3) * 220;

  if (isNonPrimaryApiCandidate(api)) {
    score -= 900;
  }

  return score;
}

const PLAIN_NUMBER_RE = /^[+-]?\d+(?:\.\d+)?$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function compactValue(value: unknown, maxStringLen: number, depth: number): unknown {
  if (typeof value === 'string') {
    return value.length > maxStringLen ? `${value.slice(0, maxStringLen - 3)}...` : value;
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
    return value;
  }
  if (depth >= 3) {
    if (Array.isArray(value)) return `[Array(${value.length})]`;
    if (isPlainObject(value)) return '[Object]';
    return undefined;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 8).map((entry) => compactValue(entry, maxStringLen, depth + 1));
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value).slice(0, 24)) {
      const next = compactValue(v, maxStringLen, depth + 1);
      if (next !== undefined) {
        out[k] = next;
      }
    }
    return out;
  }
  return undefined;
}

export function compactSampleItems(
  items: Record<string, unknown>[],
  maxItems = 3,
  maxStringLen = 240,
): Record<string, unknown>[] {
  return items.slice(0, maxItems).map((item) => {
    const compacted = compactValue(item, maxStringLen, 0);
    return isPlainObject(compacted) ? compacted : {};
  });
}

function scoreItemsCandidate(candidate: JsonItemsArrayMatch): number {
  const depth = candidate.itemsPath === '$' ? 0 : candidate.itemsPath.split('.').length;
  const lastSeg =
    candidate.itemsPath === '$'
      ? ''
      : candidate.itemsPath.split('.').slice(-1)[0].toLowerCase();
  const sampleCount = candidate.items.length;
  const avgKeys =
    candidate.items.slice(0, 5).reduce((sum, obj) => sum + Object.keys(obj).length, 0) /
    Math.max(1, Math.min(5, sampleCount));

  let score = 0;
  if (sampleCount >= 2) score += 100;
  else if (sampleCount === 1) score += 20;

  if (candidate.itemsPath === '$') score += 35;
  if (PREFERRED_COLLECTION_KEYS.has(lastSeg)) score += 45;
  score += Math.min(40, sampleCount * 3);
  score += Math.min(30, avgKeys * 4);
  score -= depth * 8;
  return score;
}

export function findAllJsonObjectArrays(payload: unknown): JsonItemsArrayMatch[] {
  const results: JsonItemsArrayMatch[] = [];
  const seenPaths = new Set<string>();
  const visited = new Set<object>();

  const walk = (node: unknown, currentPath: string, depth: number) => {
    if (depth > 6 || node === null || node === undefined) return;
    if (typeof node !== 'object') return;
    if (visited.has(node)) return;
    visited.add(node);

    if (Array.isArray(node)) {
      const objects = node.filter(isPlainObject);
      if (objects.length > 0 && objects.length >= Math.ceil(node.length * 0.5)) {
        const itemsPath = currentPath || '$';
        if (!seenPaths.has(itemsPath)) {
          seenPaths.add(itemsPath);
          results.push({ itemsPath, items: objects });
        }
      }
      return;
    }

    for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
      const nextPath = currentPath ? `${currentPath}.${key}` : key;
      walk(val, nextPath, depth + 1);
    }
  };

  walk(payload, '', 0);
  results.sort((a, b) => scoreItemsCandidate(b) - scoreItemsCandidate(a));
  return results;
}

export function findJsonItemsArray(payload: unknown): JsonItemsArrayMatch | null {
  if (Array.isArray(payload)) {
    const objects = payload.filter(isPlainObject);
    if (objects.length > 0 && objects.length >= Math.ceil(payload.length * 0.5)) {
      return { itemsPath: '$', items: objects };
    }
  }
  const all = findAllJsonObjectArrays(payload);
  return all[0] ?? null;
}

export function resolvePathAllowingRoot(source: unknown, pathExpr: string): unknown {
  const trimmed = pathExpr.trim();
  if (!trimmed || trimmed === '$' || trimmed === '.') {
    return source;
  }
  const cleaned = trimmed.replace(/^\$\.?/, '');
  if (!cleaned) return source;
  return resolveJsonPath(source, cleaned);
}

function buildJsonAcceptHeaders(headers?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  let hasAccept = false;
  if (headers) {
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === 'accept') {
        hasAccept = true;
      }
      out[k] = v;
    }
  }
  if (!hasAccept) {
    out.accept = 'application/json';
  }
  return out;
}

function isSingleItem(payload: unknown): payload is Record<string, unknown> {
  const values = isPlainObject(payload) ? Object.values(payload) : [];
  return values.some((value) => value !== null && typeof value !== 'object') && !values.some(Array.isArray);
}

export async function probeCapturedApiDirectHttp(
  api: CapturedApiEndpoint,
  opts: DirectHttpProbeOptions = {},
): Promise<DirectHttpProbeResult> {
  await assertSafeResolvedUrl(api.url, {
    allowLocalhost: opts.allowLocalhost,
    lookupImpl: opts.lookupImpl,
  });

  const method = (api.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'POST') {
    return {
      ok: false,
      statusCode: 0,
      reason: `Unsupported HTTP method "${api.method}" for direct JSON API promotion (only GET and POST are supported)`,
    };
  }

  if (method === 'POST' && (!api.requestBody || api.requestBody.trim().length === 0)) {
    return {
      ok: false,
      statusCode: 0,
      reason: 'POST endpoint is missing a captured JSON request body',
    };
  }

  const effectiveHeaders = opts.siteOrigin
    ? getSameOriginHeaders(api.url, opts.siteOrigin, opts.headers)
    : opts.headers;

  let mergedHeaders: Record<string, string>;
  if (method === 'POST') {
    const safeCapturedHeaders = filterSafeRequestHeaders(api.requestHeaders ?? {}) ?? {};
    const combined: Record<string, string> = {
      'content-type': 'application/json',
      ...safeCapturedHeaders,
      ...(effectiveHeaders ?? {}),
    };
    mergedHeaders = buildJsonAcceptHeaders(combined);
  } else {
    mergedHeaders = buildJsonAcceptHeaders(effectiveHeaders);
  }

  const fetched = await fetchPage(api.url, {
    method: method === 'POST' ? 'POST' : 'GET',
    ...(method === 'POST' ? { body: api.requestBody } : {}),
    useHeadless: false,
    headers: mergedHeaders,
    allowLocalhost: opts.allowLocalhost,
    timeoutMs: opts.timeoutMs ?? 8000,
    maxRetries: 0,
    fetchImpl: opts.fetchImpl,
    lookupImpl: opts.lookupImpl,
    checkUrl: opts.checkUrl,
  });

  const isLogin = method === 'GET' && isRedirectedToAuthUrl(api.url, fetched.url);
  if (fetched.statusCode === 401 || fetched.statusCode === 403 || isLogin) {
    return {
      ok: false,
      statusCode: fetched.statusCode,
      responseHeaders: fetched.headers,
      reason: 'Requires browser session or auth headers',
    };
  }

  if (!fetched.ok) {
    return {
      ok: false,
      statusCode: fetched.statusCode,
      responseHeaders: fetched.headers,
      reason: fetched.error ?? `HTTP ${fetched.statusCode}`,
    };
  }

  let payload: unknown;
  try {
    payload = JSON.parse(fetched.html) as unknown;
  } catch {
    return {
      ok: false,
      statusCode: fetched.statusCode,
      responseHeaders: fetched.headers,
      reason: 'Endpoint did not return valid JSON',
    };
  }

  if (api.itemsJsonPath) {
    const resolved = resolvePathAllowingRoot(payload, api.itemsJsonPath);
    if (Array.isArray(resolved)) {
      const objects = resolved.filter(isPlainObject);
      if (objects.length > 0) {
        return {
          ok: true,
          statusCode: fetched.statusCode,
          payload,
          itemsPath: api.itemsJsonPath,
          items: objects,
          responseHeaders: fetched.headers,
        };
      }
    }
    if (api.source && api.itemsJsonPath === '$' && isPlainObject(payload)) {
      return {
        ok: true,
        statusCode: fetched.statusCode,
        payload,
        itemsPath: '$',
        items: [payload],
        single: true,
        responseHeaders: fetched.headers,
      };
    }
  }

  const detected = findJsonItemsArray(payload);
  if (!detected && api.source && !api.itemsJsonPath && isSingleItem(payload)) {
    return {
      ok: true,
      statusCode: fetched.statusCode,
      payload,
      itemsPath: '$',
      items: [payload],
      single: true,
      responseHeaders: fetched.headers,
    };
  }
  if (!detected || detected.items.length === 0) {
    return {
      ok: false,
      statusCode: fetched.statusCode,
      payload,
      responseHeaders: fetched.headers,
      reason: 'JSON payload does not contain a non-empty array of item objects',
    };
  }

  return {
    ok: true,
    statusCode: fetched.statusCode,
    payload,
    itemsPath: detected.itemsPath,
    items: detected.items,
    responseHeaders: fetched.headers,
  };
}

interface LeafFieldSummary {
  jsonPath: string;
  rawValues: unknown[];
  stringValues: string[];
  multiple: boolean;
  coverage: number;
}

function collectItemLeafFields(items: Record<string, unknown>[]): LeafFieldSummary[] {
  const leafMap = new Map<
    string,
    { rawValues: unknown[]; stringValues: string[]; hits: number; multiple: boolean }
  >();

  const visitItem = (
    node: Record<string, unknown>,
    prefix: string,
    depth: number,
    seenInItem: Set<string>,
  ) => {
    if (depth > 3) return;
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
          stringValues: [],
          hits: 0,
          multiple: false,
        };
        entry.rawValues.push(val);
        entry.stringValues.push(strVal);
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
            stringValues: [],
            hits: 0,
            multiple: true,
          };
          entry.multiple = true;
          entry.rawValues.push(primitives);
          entry.stringValues.push(primitives.map(String).join(', '));
          entry.hits++;
          leafMap.set(path, entry);
        }
      } else if (isPlainObject(val)) {
        visitItem(val, path, depth + 1, seenInItem);
      }
    }
  };

  const sampleItems = items.slice(0, 25);
  for (const item of sampleItems) {
    visitItem(item, '', 0, new Set<string>());
  }

  const total = Math.max(1, sampleItems.length);
  const summaries: LeafFieldSummary[] = [];
  for (const [jsonPath, info] of leafMap.entries()) {
    summaries.push({
      jsonPath,
      rawValues: info.rawValues,
      stringValues: info.stringValues,
      multiple: info.multiple,
      coverage: info.hits / total,
    });
  }

  return summaries;
}

export function usefulFieldsOf(items: Record<string, unknown>[]): LeafFieldSummary[] {
  return collectItemLeafFields(items)
    .filter((leaf) => leaf.coverage >= 0.3)
    .map((leaf) => ({
      leaf,
      isPrimary: splitIdentifierTokens(leaf.jsonPath).some((token) => PRIMARY_SEMANTIC_TOKENS.has(token)),
    }))
    .sort(
      (a, b) =>
        Number(b.isPrimary) - Number(a.isPrimary) ||
        b.leaf.coverage - a.leaf.coverage ||
        a.leaf.jsonPath.split('.').length - b.leaf.jsonPath.split('.').length,
    )
    .map(({ leaf }) => leaf);
}

function inferJsonFieldValueType(leaf: LeafFieldSummary): ValueType {
  const tokens = splitIdentifierTokens(leaf.jsonPath);
  const allStrings = leaf.stringValues;
  const allNumbers = leaf.rawValues.every((v) => typeof v === 'number');
  const allBooleans = leaf.rawValues.every((v) => typeof v === 'boolean');

  if (allBooleans) {
    return 'boolean';
  }

  const priceToken = tokens.some((t) =>
    ['price', 'cost', 'amount', 'fee', 'salary', 'msrp', 'pricing'].includes(t),
  );
  const imageToken = tokens.some((t) =>
    ['image', 'img', 'thumb', 'thumbnail', 'avatar', 'photo', 'cover', 'icon'].includes(t),
  );
  const urlToken = tokens.some((t) =>
    ['url', 'link', 'href', 'permalink', 'uri'].includes(t),
  );

  if (imageToken && allStrings.some((v) => matchesValueType(v, 'image') || matchesValueType(v, 'url'))) {
    return 'image';
  }
  if (urlToken && allStrings.some((v) => matchesValueType(v, 'url'))) {
    return 'url';
  }

  const priceMatchRatio =
    allStrings.filter((v) => matchesValueType(v, 'price')).length / Math.max(1, allStrings.length);
  if (priceMatchRatio >= 0.7) {
    return 'price';
  }

  if (allNumbers) {
    return priceToken ? 'price' : 'number';
  }

  if (
    allStrings.length > 0 &&
    allStrings.every((v) => PLAIN_NUMBER_RE.test(v))
  ) {
    return priceToken ? 'price' : 'number';
  }

  return inferValueType(allStrings, { tokens });
}

export function toSnakeCaseIdentifier(raw: string): string {
  return asciiName(raw.replace(/([a-z0-9])([A-Z])/g, '$1_$2'), '_') || 'field';
}

function assignUniqueFieldName(jsonPath: string, used: Set<string>): string {
  const segments = jsonPath.split('.');
  const leafCandidate = toSnakeCaseIdentifier(segments[segments.length - 1] ?? jsonPath);
  if (!used.has(leafCandidate)) {
    used.add(leafCandidate);
    return leafCandidate;
  }
  const fullCandidate = toSnakeCaseIdentifier(jsonPath);
  if (!used.has(fullCandidate)) {
    used.add(fullCandidate);
    return fullCandidate;
  }
  let suffix = 2;
  while (used.has(`${fullCandidate}_${suffix}`)) {
    suffix++;
  }
  const unique = `${fullCandidate}_${suffix}`;
  used.add(unique);
  return unique;
}

function buildJsonFieldFingerprint(
  fieldName: string,
  leaf: LeafFieldSummary,
  valueType: ValueType,
): SemanticFingerprint {
  const lengths = leaf.stringValues.map((v) => v.length);
  const lengthMin = lengths.length > 0 ? Math.min(...lengths) : 0;
  const lengthMax = lengths.length > 0 ? Math.max(...lengths) : 0;
  const lengthAvg =
    lengths.length > 0
      ? Math.round((lengths.reduce((sum, n) => sum + n, 0) / lengths.length) * 10) / 10
      : 0;

  const tokenSet = new Set<string>([
    ...splitIdentifierTokens(leaf.jsonPath),
    ...splitIdentifierTokens(fieldName),
  ]);

  return {
    valueType,
    regexHint: getRegexHintForType(valueType),
    lengthMin,
    lengthMax,
    lengthAvg,
    semanticTokens: Array.from(tokenSet).slice(0, 20),
    preferredTags: [],
    attributeHints: [leaf.jsonPath],
    structuralDepth: leaf.jsonPath.split('.').length,
    sampleValues: leaf.stringValues
      .slice(0, 5)
      .map((v) => (v.length > 120 ? `${v.slice(0, 117)}...` : v)),
  };
}

function derivePromotedToolName(
  apiUrl: string,
  itemsPath: string,
  overrideName?: string,
  existingToolNames: string[] = [],
  graphqlOperationName?: string,
  verb = 'fetch',
): string {
  const existing = new Set(existingToolNames);
  let baseName: string;

  if (overrideName && overrideName.trim().length > 0) {
    baseName = toSnakeCaseIdentifier(overrideName);
  } else {
    let entity = '';
    if (graphqlOperationName && graphqlOperationName.trim().length > 0) {
      entity = toSnakeCaseIdentifier(graphqlOperationName);
    }

    if (!entity) {
      try {
        const parsed = new URL(apiUrl);
        const segments = parsed.pathname
          .split('/')
          .map((s) => s.replace(/\.[a-z0-9]+$/i, '').trim())
          .filter(Boolean);
        for (let i = segments.length - 1; i >= 0; i--) {
          const clean = toSnakeCaseIdentifier(segments[i]);
          if (clean && !GENERIC_PATH_SEGMENTS.has(clean) && !/^\d+$/.test(clean)) {
            entity = clean;
            break;
          }
        }
      } catch {
        void 0;
      }
    }

    if (!entity && itemsPath && itemsPath !== '$') {
      const lastSeg = toSnakeCaseIdentifier(itemsPath.split('.').slice(-1)[0] ?? '');
      if (lastSeg && !GENERIC_PATH_SEGMENTS.has(lastSeg)) {
        entity = lastSeg;
      }
    }

    baseName = `${verb}_${entity || 'items'}_api`;
  }

  if (!existing.has(baseName)) {
    return baseName;
  }

  let idx = 2;
  while (existing.has(`${baseName}_${idx}`)) {
    idx++;
  }
  return `${baseName}_${idx}`;
}

export const CURSOR_PARAM_NAMES = new Set([
  'cursor',
  'after',
  'next_cursor',
  'nextcursor',
  'page_token',
  'pagetoken',
  'continuation',
  'continuationtoken',
]);

const PAGE_PARAM_NAMES = new Set([
  'page',
  'p',
  'pagenumber',
  'page_number',
  'pagenum',
  'page_num',
]);

const OFFSET_PARAM_NAMES = new Set(['offset', 'skip', 'start', 'from']);

const PAGE_SIZE_PARAM_NAMES = new Set([
  'limit',
  'per_page',
  'perpage',
  'pagesize',
  'page_size',
  'first',
  'count',
  'size',
  'take',
]);

const CURSOR_RESPONSE_KEYS = new Set([
  'next_cursor',
  'nextcursor',
  'endcursor',
  'end_cursor',
  'next_page_token',
  'nextpagetoken',
  'continuationtoken',
  'continuation_token',
  'cursor',
]);

const NEXT_URL_RESPONSE_KEYS = new Set([
  'next',
  'next_url',
  'nexturl',
  'next_page_url',
  'nextpageurl',
  'next_page',
  'nextpage',
]);

export function findResponsePaginationPaths(payload: unknown): {
  cursorJsonPath?: string;
  nextUrlJsonPath?: string;
} {
  if (!isPlainObject(payload)) return {};

  let cursorJsonPath: string | undefined;
  let nextUrlJsonPath: string | undefined;
  const visited = new Set<object>();

  const walk = (node: unknown, currentPath: string, depth: number) => {
    if (depth > 4 || !isPlainObject(node) || visited.has(node)) return;
    visited.add(node);

    for (const [key, val] of Object.entries(node)) {
      const nextPath = currentPath ? `${currentPath}.${key}` : key;
      const lowerKey = key.toLowerCase();

      if (typeof val === 'string' && val.trim().length > 0) {
        const trimmed = val.trim();
        const looksLikeUrl = /^https?:\/\//i.test(trimmed) || trimmed.startsWith('/');
        if (!cursorJsonPath && CURSOR_RESPONSE_KEYS.has(lowerKey) && !looksLikeUrl) {
          cursorJsonPath = nextPath;
        }
        if (!nextUrlJsonPath && NEXT_URL_RESPONSE_KEYS.has(lowerKey) && looksLikeUrl) {
          nextUrlJsonPath = nextPath;
        }
      } else if (isPlainObject(val)) {
        walk(val, nextPath, depth + 1);
      }
    }
  };

  walk(payload, '', 0);
  return {
    ...(cursorJsonPath ? { cursorJsonPath } : {}),
    ...(nextUrlJsonPath ? { nextUrlJsonPath } : {}),
  };
}

export function detectJsonPagination(
  api: CapturedApiEndpoint,
  requestBodyTemplate: Record<string, unknown> | undefined,
  isGraphql: boolean,
  payload: unknown,
  responseHeaders: Record<string, string> | undefined,
  itemCount: number,
): JsonPaginationConfig | undefined {
  const paramEntries: Array<{ key: string; value?: unknown }> = [];
  const seenKeys = new Set<string>();

  const addParam = (key: string, value?: unknown) => {
    if (!key || seenKeys.has(key)) return;
    seenKeys.add(key);
    paramEntries.push({ key, value });
  };

  try {
    const parsed = new URL(api.url);
    for (const [key, value] of parsed.searchParams.entries()) {
      addParam(key, value);
    }
  } catch {
    void 0;
  }

  for (const key of api.queryParams ?? []) {
    addParam(key);
  }

  if (isGraphql && requestBodyTemplate && isPlainObject(requestBodyTemplate.variables)) {
    for (const [key, value] of Object.entries(requestBodyTemplate.variables)) {
      addParam(key, value);
    }
  } else if (!isGraphql && requestBodyTemplate) {
    for (const [key, value] of Object.entries(requestBodyTemplate)) {
      addParam(key, value);
    }
  }

  let pageSize: number | undefined;
  for (const entry of paramEntries) {
    if (PAGE_SIZE_PARAM_NAMES.has(entry.key.toLowerCase())) {
      const num =
        typeof entry.value === 'number'
          ? entry.value
          : typeof entry.value === 'string'
            ? Number.parseInt(entry.value, 10)
            : Number.NaN;
      if (Number.isFinite(num) && num > 0) {
        pageSize = Math.floor(num);
        break;
      }
    }
  }
  if (!pageSize && itemCount > 0) {
    pageSize = itemCount;
  }

  const cursorParam = paramEntries.find((e) => CURSOR_PARAM_NAMES.has(e.key.toLowerCase()))?.key;
  const pageParam = paramEntries.find((e) => PAGE_PARAM_NAMES.has(e.key.toLowerCase()))?.key;
  const offsetParam = paramEntries.find((e) => OFFSET_PARAM_NAMES.has(e.key.toLowerCase()))?.key;
  const { cursorJsonPath, nextUrlJsonPath } = findResponsePaginationPaths(payload);

  if (cursorParam || cursorJsonPath) {
    return {
      mode: 'cursor',
      paramName: cursorParam ?? 'cursor',
      ...(cursorJsonPath ? { cursorJsonPath } : {}),
      ...(nextUrlJsonPath ? { nextUrlJsonPath } : {}),
      ...(pageSize ? { pageSize } : {}),
    };
  }

  if (pageParam) {
    return {
      mode: 'page',
      paramName: pageParam,
      ...(nextUrlJsonPath ? { nextUrlJsonPath } : {}),
      ...(pageSize ? { pageSize } : {}),
    };
  }

  if (offsetParam) {
    return {
      mode: 'offset',
      paramName: offsetParam,
      ...(nextUrlJsonPath ? { nextUrlJsonPath } : {}),
      ...(pageSize ? { pageSize } : {}),
    };
  }

  const linkHeader = responseHeaders?.link;
  if (linkHeader && /<[^>]+>;\s*rel="?next"?/i.test(linkHeader)) {
    return {
      mode: 'link_header',
      paramName: 'link',
      ...(pageSize ? { pageSize } : {}),
    };
  }

  if (nextUrlJsonPath) {
    return {
      mode: 'cursor',
      paramName: 'cursor',
      nextUrlJsonPath,
      ...(pageSize ? { pageSize } : {}),
    };
  }

  return undefined;
}

function inferScalarParamType(val: unknown): 'string' | 'number' | 'boolean' {
  if (typeof val === 'number') return 'number';
  if (typeof val === 'boolean') return 'boolean';
  return 'string';
}

function buildPromotedToolParams(
  api: CapturedApiEndpoint,
  requestBodyTemplate: Record<string, unknown> | undefined,
  isGraphql: boolean,
  jsonPagination: JsonPaginationConfig | undefined,
): ToolParam[] {
  const params: ToolParam[] = [...(api.params ?? [])];
  const seenNames = new Set<string>(params.map(({ name }) => name));
  const seenKeys = new Set<string>(params.map(({ name, queryParamName }) => queryParamName ?? name));
  const claimName = (rawKey: string): string | undefined => {
    if (seenKeys.has(rawKey)) return undefined;
    seenKeys.add(rawKey);
    const name = uniqueName(rawKey, params);
    seenNames.add(name);
    return name;
  };

  const observedKeys = new Set<string>(api.params ? [] : api.queryParams);
  try {
    const parsed = new URL(api.url);
    for (const key of api.params ? [] : parsed.searchParams.keys()) {
      observedKeys.add(key);
    }
  } catch {
    void 0;
  }

  for (const rawKey of observedKeys) {
    const name = isActionKey(rawKey) ? undefined : claimName(rawKey);
    if (!name) continue;
    params.push({
      name,
      type: 'string',
      description: `API query parameter "${rawKey}"`,
      required: false,
      in: 'query',
      queryParamName: rawKey,
    });
  }

  if (isGraphql && requestBodyTemplate && isPlainObject(requestBodyTemplate.variables)) {
    for (const [rawKey, val] of Object.entries(requestBodyTemplate.variables)) {
      if (typeof val !== 'string' && typeof val !== 'number' && typeof val !== 'boolean') {
        continue;
      }
      const name = claimName(rawKey);
      if (!name) continue;
      params.push({
        name,
        type: inferScalarParamType(val),
        description: `GraphQL variable "${rawKey}"`,
        required: false,
        defaultValue: val,
        in: 'variable',
        queryParamName: rawKey,
      });
    }
  } else if (!isGraphql && requestBodyTemplate) {
    for (const [rawKey, val] of Object.entries(requestBodyTemplate)) {
      if (typeof val !== 'string' && typeof val !== 'number' && typeof val !== 'boolean') {
        continue;
      }
      const name = claimName(rawKey);
      if (!name) continue;
      params.push({
        name,
        type: inferScalarParamType(val),
        description: `POST JSON body parameter "${rawKey}"`,
        required: false,
        defaultValue: val,
        in: 'body',
        queryParamName: rawKey,
      });
    }
  }

  if (!seenNames.has('query') && !seenNames.has('q')) {
    seenNames.add('query');
    params.push({
      name: 'query',
      type: 'string',
      description: 'Filter returned items by keyword',
      required: false,
      in: 'filter',
    });
  }

  if (!seenNames.has('limit')) {
    seenNames.add('limit');
    params.push({
      name: 'limit',
      type: 'number',
      description: 'Maximum number of items to return',
      required: false,
      in: 'filter',
    });
  }

  if (!seenNames.has('offset')) {
    seenNames.add('offset');
    params.push({
      name: 'offset',
      type: 'number',
      description: 'Number of items to skip before returning results',
      required: false,
      in: 'filter',
    });
  }

  if (jsonPagination && !seenNames.has('maxpages') && !seenNames.has('max_pages')) {
    seenNames.add('maxPages');
    params.push({
      name: 'maxPages',
      type: 'number',
      description: 'Maximum pages to fetch via API pagination (1-5)',
      required: false,
      defaultValue: 1,
      in: 'filter',
    });
  }

  return params;
}

export async function promoteCapturedApiToTool(
  api: CapturedApiEndpoint,
  opts: PromoteApiOptions = {},
): Promise<PromoteApiResult> {
  if (api.source && !isReadingCall(api)) {
    throw new ApiPromotionError('Only reading calls can become tools', 0, api);
  }
  const missing = (api.params ?? []).filter(
    ({ required, defaultValue = '' }) => required && defaultValue === '',
  );
  if (missing.length > 0) {
    const names = missing.map(({ name }) => name).join(', ');
    throw new ApiPromotionError(`Give an example value for: ${names}`, 0, api);
  }
  const url = api.params ? buildToolRequestUrl({ urlTemplate: api.url, params: api.params }) : api.url;
  if (api.source && isWriteLike(url, api.source === 'published' ? api.url : undefined)) {
    throw new ApiPromotionError('This address looks like it changes data, so it was not called', 0, api);
  }
  const params = api.params ?? [];
  const requestBody = params.some((param) => param.in === 'variable')
    ? buildToolRequestBody({
        method: 'POST',
        isGraphql: true,
        requestBodyTemplate: JSON.parse(api.requestBody!) as Record<string, unknown>,
        params,
      }).body
    : api.requestBody;
  const probe = await probeCapturedApiDirectHttp({ ...api, url, requestBody }, opts);

  const observedQueryParams = new Set<string>(api.queryParams ?? []);
  try {
    const parsed = new URL(api.url);
    for (const key of parsed.searchParams.keys()) {
      observedQueryParams.add(key);
    }
  } catch {
    void 0;
  }

  const updatedApi: CapturedApiEndpoint = {
    ...api,
    ...(observedQueryParams.size > 0 ? { queryParams: Array.from(observedQueryParams) } : {}),
    directHttpVerified: probe.ok,
    directHttpStatus: probe.statusCode,
    ...(probe.ok ? {} : { directHttpReason: probe.reason ?? 'Direct HTTP probe failed' }),
  };

  if (probe.ok) {
    delete updatedApi.directHttpReason;
    delete updatedApi.methodGuessed;
  }

  if (!probe.ok || !probe.items || probe.items.length === 0 || !probe.itemsPath) {
    throw new ApiPromotionError(
      probe.reason ?? 'Failed to promote captured API endpoint via direct HTTP',
      probe.statusCode,
      updatedApi,
    );
  }

  updatedApi.itemsJsonPath = probe.itemsPath;
  updatedApi.itemCountHint = probe.items.length;
  const isRecorded = api.source === 'recorded';
  const isScript = api.source === 'script';
  const isPrivate = isRecorded || isScript;
  if (!isPrivate) updatedApi.sampleItems = compactSampleItems(probe.items, 3, 240);
  updatedApi.sampleKeys = Object.keys(probe.items[0])
    .filter((key) => !isScript || !isDataName(key))
    .slice(0, 12);

  const shown = isRecorded ? api.sampleKeys : undefined;
  const leafSummaries = usefulFieldsOf(probe.items)
    .filter(({ jsonPath }) => !shown || shown.includes(jsonPath))
    .filter(({ jsonPath }) => !isScript || !jsonPath.split('.').some(isDataName))
    .slice(0, MAX_FIELDS);

  if (isRecorded && (probe.itemsPath !== api.itemsJsonPath || (shown && leafSummaries.length === 0))) {
    const reason = 'The answer does not look like the recorded one. Record again.';
    throw new ApiPromotionError(reason, probe.statusCode, updatedApi);
  }

  if (leafSummaries.length === 0) {
    const reason = 'Captured JSON array items contain no extractable scalar fields';
    updatedApi.directHttpVerified = false;
    updatedApi.directHttpReason = reason;
    throw new ApiPromotionError(reason, probe.statusCode, updatedApi);
  }

  const usedFieldNames = new Set<string>();
  const fields: FieldRecipe[] = leafSummaries.map((leaf, index) => {
    const fieldName = assignUniqueFieldName(leaf.jsonPath, usedFieldNames);
    const valueType = inferJsonFieldValueType(leaf);
    const fingerprint = {
      ...buildJsonFieldFingerprint(fieldName, leaf, valueType),
      ...(isPrivate ? { sampleValues: [] } : {}),
    };
    const transform =
      valueType === 'url' || valueType === 'image' ? ('url' as const) : undefined;

    return {
      name: fieldName,
      description: `Extracted from JSON path "${leaf.jsonPath}"`,
      strategy: 'json_api',
      selector: leaf.jsonPath,
      jsonPath: leaf.jsonPath,
      fallbackSelectors: [],
      valueType,
      required: probe.single ? index === 0 : leaf.coverage >= 0.85,
      ...(leaf.multiple ? { multiple: true } : {}),
      ...(transform ? { transform } : {}),
      fingerprint,
    };
  });

  if (!fields.some((f) => f.required) && fields.length > 0) {
    fields[0].required = true;
  }

  const method: 'GET' | 'POST' =
    (api.method || 'GET').toUpperCase() === 'POST' ? 'POST' : 'GET';

  let requestBodyTemplate: Record<string, unknown> | undefined;
  if (method === 'POST' && api.requestBody) {
    try {
      const parsedBody: unknown = JSON.parse(api.requestBody);
      if (isPlainObject(parsedBody)) {
        requestBodyTemplate = parsedBody;
      }
    } catch {
      void 0;
    }
  }

  const isGraphql = Boolean(
    api.isGraphql ||
      (requestBodyTemplate &&
        typeof requestBodyTemplate.query === 'string' &&
        requestBodyTemplate.query.trim().length > 0),
  );

  const hasNewPaging =
    shown && Object.values(findResponsePaginationPaths(probe.payload)).some((path) => !api.pagePaths?.includes(path));
  const jsonPagination = probe.single
    ? undefined
    : detectJsonPagination(
        updatedApi,
        requestBodyTemplate,
        isGraphql,
        hasNewPaging ? undefined : probe.payload,
        probe.responseHeaders,
        probe.items.length,
      );

  const toolName = derivePromotedToolName(
    api.params ? api.url.replace(/\{\w+\}/g, '') : api.url,
    probe.itemsPath,
    opts.toolName,
    opts.existingToolNames,
    api.graphqlOperationName,
    probe.single && 'get',
  );
  const toolParams = probe.single
    ? (api.params ?? [])
    : buildPromotedToolParams(updatedApi, requestBodyTemplate, isGraphql, jsonPagination);
  const now = new Date().toISOString();

  let displayPath = api.url;
  try {
    displayPath = new URL(api.url).pathname.replace(/%7B(\w+)%7D/g, '{$1}');
  } catch {
    void 0;
  }

  const modeLabel = isGraphql
    ? `Direct GraphQL API tool (${api.graphqlOperationName ?? displayPath})`
    : method === 'POST'
      ? `Direct POST JSON API tool for ${displayPath}`
      : `Direct JSON API tool for ${displayPath}`;

  const tool: ToolSpec = {
    id: `tool_${crypto.randomUUID().slice(0, 8)}`,
    name: toolName,
    description: `${api.description ? `${api.description} - ` : ''}${modeLabel} (bypasses headless browser)`,
    kind: probe.single ? 'detail' : 'collection',
    method,
    urlTemplate: api.url,
    sourceMode: 'json_api',
    itemsJsonPath: probe.itemsPath,
    ...(requestBodyTemplate ? { requestBodyTemplate } : {}),
    ...(isGraphql ? { isGraphql: true } : {}),
    ...(jsonPagination ? { jsonPagination } : {}),
    minItems: 1,
    params: toolParams,
    fields,
    baselineSampleCount: probe.items.length,
    lastVerifiedAt: now,
  };

  return { tool, updatedApi };
}
