import * as cheerio from 'cheerio';
import type { Cheerio, CheerioAPI } from 'cheerio';
import type { AnyNode } from 'domhandler';
import type {
  FieldRecipe,
  ToolSpec,
  ValidationFailureKind,
  ValidationResult,
} from '../../shared/types.js';
import { dropUnshown, extractReadableText } from '../discovery/domTextUtils.js';
import { dateWithin, matchesValueType } from '../discovery/fingerprint.js';
import {
  extractStructuredData,
  resolveJsonPath,
  type ExtractedStructuredData,
} from '../discovery/structuredExtractor.js';
import { NAMED_DATE_RE, NUMERIC_DATE_RE, readNamedDate, settleDatesOf, type WrittenDate } from '../discovery/writtenDates.js';
import { nearbyReader, type NearbyReader } from './nearby.js';
import { noteRow, type PricePage } from './priceValues.js';
import { findPart, itemRows } from './tableGrid.js';
import { readingLength } from '../discovery/textScripts.js';

export interface ExtractionOutput {
  data: unknown;
  items: Record<string, unknown>[];
  rawItemCount: number;
  structured: ExtractedStructuredData;
  writtenDates?: WrittenDate[];
}

export const MAINTENANCE_PATTERNS = [
  /\bunder\s+maintenance\b/i,
  /\bscheduled\s+maintenance\b/i,
  /\btemporarily\s+unavailable\b/i,
  /\bservice\s+unavailable\b/i,
  /\bwe(?:'ll|\s+will)\s+be\s+right\s+back\b/i,
  /\bsite\s+is\s+down\b/i,
  /\bcoming\s+soon\b/i,
  /\b503\s+service\b/i,
];

const PLAIN_FINITE_NUMBER_RE = /^[+-]?\d+(?:\.\d+)?$/;

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function createEmptyStructuredData(): ExtractedStructuredData {
  return {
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
  };
}

function resolveJsonPathWithRoot(source: unknown, pathExpr: string | undefined): unknown {
  if (source === null || source === undefined) return undefined;
  const trimmed = (pathExpr ?? '').trim();
  if (!trimmed || trimmed === '$' || trimmed === '.') {
    return source;
  }
  const cleaned = trimmed.replace(/^\$\.?/, '');
  if (!cleaned) return source;
  return resolveJsonPath(source, cleaned);
}

function hasAnyNonEmptyObjectArray(payload: unknown, depth = 0, visited = new Set<object>()): boolean {
  if (depth > 6 || payload === null || payload === undefined || typeof payload !== 'object') {
    return false;
  }
  if (visited.has(payload)) return false;
  visited.add(payload);

  if (Array.isArray(payload)) {
    return payload.some((entry) => isPlainJsonObject(entry) && Object.keys(entry).length > 0);
  }

  for (const val of Object.values(payload as Record<string, unknown>)) {
    if (hasAnyNonEmptyObjectArray(val, depth + 1, visited)) {
      return true;
    }
  }
  return false;
}

export function isExplicitMaintenanceJson(payloadOrText: unknown): boolean {
  let payload: unknown = payloadOrText;
  if (typeof payloadOrText === 'string') {
    const trimmed = payloadOrText.trim();
    if (!trimmed) return true;
    try {
      payload = JSON.parse(trimmed) as unknown;
    } catch {
      return true;
    }
  }

  if (payload === null || payload === undefined || typeof payload !== 'object') {
    return true;
  }

  if (Array.isArray(payload)) {
    return false;
  }

  const obj = payload as Record<string, unknown>;
  if (obj.maintenance === true || obj.offline === true || obj.unavailable === true) {
    return true;
  }

  if (Array.isArray(obj.errors) && (obj.data === null || obj.data === undefined)) {
    for (const errEntry of obj.errors) {
      if (isPlainJsonObject(errEntry) && typeof errEntry.message === 'string') {
        const msg = errEntry.message;
        if (
          /\bmaintenance\b|\bunavailable\b|\boffline\b|\bdown\b/i.test(msg) ||
          MAINTENANCE_PATTERNS.some((re) => re.test(msg))
        ) {
          return true;
        }
      }
    }
  }

  for (const key of ['status', 'state', 'message', 'error', 'detail', 'notice']) {
    const val = obj[key];
    if (typeof val === 'string') {
      if (
        /\bmaintenance\b|\bunavailable\b|\boffline\b|\bdown\b/i.test(val) ||
        MAINTENANCE_PATTERNS.some((re) => re.test(val))
      ) {
        if (!hasAnyNonEmptyObjectArray(payload)) {
          return true;
        }
      }
    }
  }

  return false;
}

export function hasEmptyArrayAtItemsPath(
  payloadOrText: unknown,
  itemsJsonPath: string | undefined,
): boolean {
  let payload: unknown = payloadOrText;
  if (typeof payloadOrText === 'string') {
    const trimmed = payloadOrText.trim();
    if (!trimmed) return false;
    try {
      payload = JSON.parse(trimmed) as unknown;
    } catch {
      return false;
    }
  }
  const resolved = resolveJsonPathWithRoot(payload, itemsJsonPath ?? '$');
  return Array.isArray(resolved) && resolved.length === 0;
}

export function isLikelyEmptyOrMaintenanceJson(payloadOrText: unknown): boolean {
  let payload: unknown = payloadOrText;
  if (typeof payloadOrText === 'string') {
    const trimmed = payloadOrText.trim();
    if (!trimmed) return true;
    try {
      payload = JSON.parse(trimmed) as unknown;
    } catch {
      return true;
    }
  }

  if (payload === null || payload === undefined || typeof payload !== 'object') {
    return true;
  }

  if (Array.isArray(payload)) {
    return payload.length === 0 || !payload.some((item) => isPlainJsonObject(item) && Object.keys(item).length > 0);
  }

  if (isExplicitMaintenanceJson(payload)) {
    return true;
  }

  return !hasAnyNonEmptyObjectArray(payload);
}

export function extractJsonToolData(
  jsonPayload: unknown,
  tool: ToolSpec,
  baseUrl: string,
  params: Record<string, unknown> = {},
): ExtractionOutput {
  const structured = createEmptyStructuredData();
  const resolvedRoot = resolveJsonPathWithRoot(jsonPayload, tool.itemsJsonPath ?? '$');

  let rawNodes: Record<string, unknown>[] = [];
  if (Array.isArray(resolvedRoot)) {
    rawNodes = resolvedRoot.filter(isPlainJsonObject);
  } else if (isPlainJsonObject(resolvedRoot) && tool.kind === 'detail') {
    rawNodes = [resolvedRoot];
  }

  const rawItems: Record<string, unknown>[] = [];
  for (const node of rawNodes) {
    const record: Record<string, unknown> = {};
    let hasAny = false;

    for (const field of tool.fields) {
      const pathExpr = field.jsonPath || field.selector;
      if (!pathExpr) continue;
      const rawVal = resolveJsonPathWithRoot(node, pathExpr);
      if (rawVal === undefined || rawVal === null) continue;

      let extracted: unknown;
      if (Array.isArray(rawVal)) {
        if (rawVal.length === 0) continue;
        const normalized = rawVal
          .map((entry) => {
            if (typeof entry === 'string') {
              return applyTransform(entry, field, baseUrl);
            }
            if (typeof entry === 'number' || typeof entry === 'boolean') {
              return entry;
            }
            return undefined;
          })
          .filter((entry) => entry !== undefined && entry !== '');
        if (normalized.length === 0) continue;
        extracted = field.multiple ? normalized : normalized[0];
      } else if (typeof rawVal === 'string') {
        extracted = applyTransform(rawVal, field, baseUrl);
      } else if (typeof rawVal === 'number' || typeof rawVal === 'boolean') {
        extracted = rawVal;
      } else {
        continue;
      }

      if (extracted !== undefined && extracted !== '') {
        record[field.name] = extracted;
        hasAny = true;
      }
    }

    if (hasAny) {
      rawItems.push(record);
    }
  }

  const writtenDates = settleDatesOf(rawItems, tool.fields);
  const pricePage: PricePage = { fields: tool.fields, rows: [] };
  for (const item of rawItems) noteRow(pricePage, item);
  if (tool.kind === 'detail') {
    return {
      data: rawItems[0] ?? null,
      items: rawItems.slice(0, 1),
      rawItemCount: rawItems.length > 0 ? 1 : 0,
      structured,
    };
  }

  const effectiveItems = params.dedupe === false ? rawItems : dedupeCollectionItems(rawItems, tool.fields);
  const filteredItems = applyClientFilters(effectiveItems, tool, params);
  return {
    data: filteredItems,
    items: effectiveItems,
    rawItemCount: effectiveItems.length,
    structured,
    writtenDates,
  };
}

export function dedupeCollectionItems(
  items: Record<string, unknown>[],
  fields: FieldRecipe[] = [],
): Record<string, unknown>[] {
  const pictures = fields.filter((field) => field.valueType === 'image').map((field) => field.name);
  const places = new Set(
    fields
      .filter((field) => field.valueType === 'text' && field.transform !== 'date')
      .filter((field) => field.strategy === 'nearby' || field.selector?.startsWith('^ '))
      .map((field) => field.name),
  );
  const ignored = new Set([...pictures, 'rank']);
  const rows = items.map(
    (item) =>
      new Map(
        Object.entries(item)
          .filter(([name, value]) => !ignored.has(name) && (!places.has(name) || dateWithin(String(value))))
          .map(([name, value]) => {
            const text = typeof value === 'string' ? value : JSON.stringify(value);
            return [name, text.replace(/\s+/g, ' ').trim().toLowerCase()];
          }),
      ),
  );
  const names = rows.map((row) => [...row.keys()].sort());
  const sign = (row: Map<string, string>, shape: string[]) => JSON.stringify(shape.map((name) => [name, row.get(name)]));
  const linked = new Map<string, number[]>();
  rows.forEach((row, at) => {
    const url = row.get('url');
    if (url === undefined) return;
    const group = linked.get(url);
    if (group) group.push(at);
    else linked.set(url, [at]);
  });
  const richer = new Map<string, number>();
  for (const group of linked.values()) {
    for (const shape of new Map(group.map((at) => [JSON.stringify(names[at]), names[at]])).values()) {
      for (const at of group) {
        if (rows[at].size <= shape.length || !shape.every((name) => rows[at].has(name))) continue;
        const key = sign(rows[at], shape);
        if (!richer.has(key)) richer.set(key, at);
      }
    }
  }
  const first = new Map<string, number>();
  const keeperOf = (at: number): number => {
    const key = items[at].url ? sign(rows[at], names[at]) : JSON.stringify(items[at]);
    const over = items[at].url ? richer.get(key) : undefined;
    if (over !== undefined) return keeperOf(over);
    if (!first.has(key)) first.set(key, at);
    return first.get(key)!;
  };
  const keepers = items.map((_, at) => keeperOf(at));
  items.forEach((item, at) => {
    for (const name of pictures) if (item[name] !== undefined) items[keepers[at]][name] ??= item[name];
  });
  return items.filter((_, at) => keepers[at] === at);
}

function resolveUrlMaybe(val: string, baseUrl: string): string {
  const trimmed = val.trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed) || trimmed.startsWith('data:')) {
    return trimmed;
  }
  try {
    return new URL(trimmed, baseUrl).toString();
  } catch {
    return trimmed;
  }
}

function normalizeIsoDateString(raw: string): string | undefined {
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  const isoMatch = /^(\d{4}-\d{2}-\d{2})/.exec(cleaned);
  if (isoMatch) return isoMatch[1];
  if (NUMERIC_DATE_RE.test(cleaned)) return undefined;
  if (NAMED_DATE_RE.test(cleaned)) return readNamedDate(cleaned);
  const candidate = cleaned.split(/\s*[·|•—–]\s*/)[0].replace(/(\b[A-Za-z]{3})\./g, '$1').trim();
  if (!/\b\d{4}\b/.test(candidate)) return undefined;
  const parsed = new Date(candidate);
  if (Number.isNaN(parsed.getTime())) return undefined;
  const year = parsed.getFullYear();
  if (year < 1990 || year > 2100) return undefined;
  const mm = String(parsed.getMonth() + 1).padStart(2, '0');
  const dd = String(parsed.getDate()).padStart(2, '0');
  return `${year}-${mm}-${dd}`;
}

export function applyTransform(raw: string, field: FieldRecipe, baseUrl: string): unknown {
  const trimmed = raw.replace(/\s+/g, ' ').trim();
  if (!trimmed) return undefined;

  if (field.transform === 'url' || field.valueType === 'url' || field.valueType === 'image') {
    return resolveUrlMaybe(trimmed, baseUrl);
  }
  if (field.valueType === 'email') {
    return trimmed.replace(/^mailto:/i, '').split('?')[0].trim();
  }
  if (field.transform === 'date') {
    const within = dateWithin(trimmed);
    if (within && /^\d{4}$/.test(within)) return within;
    return normalizeIsoDateString(within ?? trimmed) ?? within ?? trimmed;
  }
  if (field.transform === 'lowercase') {
    return trimmed.toLowerCase();
  }
  if (field.transform === 'uppercase') {
    return trimmed.toUpperCase();
  }
  if (field.transform === 'number') {
    const cleaned = trimmed.replace(/[^0-9.+-]/g, '');
    const parsed = Number.parseFloat(cleaned);
    return Number.isNaN(parsed) ? trimmed : parsed;
  }
  return trimmed;
}

function extractCssValue(
  $: CheerioAPI,
  $scope: Cheerio<AnyNode>,
  selector: string,
  attribute: string | undefined,
  multiple: boolean | undefined,
  preferDateTimeAttr = false,
): string[] {
  if (!selector) return [];
  let $matches: Cheerio<AnyNode>;
  try {
    if (selector === ':scope' || selector === '.') {
      $matches = $scope;
    } else if (selector.startsWith('^ ')) {
      const headingSel = selector.slice(2).trim();
      const scopeNode = $scope[0];
      let found: Cheerio<AnyNode> | null = null;
      let curr = $scope.parent();
      for (let depth = 0; depth < 5 && curr.length > 0; depth++) {
        const tag = curr.prop('tagName')?.toLowerCase() ?? '';
        if (tag === 'body' || tag === 'html') break;
        const prevDirect = curr.prevAll(headingSel).first();
        if (prevDirect.length > 0) {
          found = prevDirect;
          break;
        }
        const prevNested = curr.prevAll().find(headingSel).last();
        if (prevNested.length > 0) {
          found = prevNested;
          break;
        }
        const childHeading = curr.children(headingSel).first();
        if (childHeading.length > 0 && childHeading[0] !== scopeNode) {
          found = childHeading;
          break;
        }
        const descHeading = curr
          .find(headingSel)
          .filter((_, node) => !scopeNode || !$.contains(scopeNode, node) && node !== scopeNode)
          .first();
        if (descHeading.length > 0) {
          found = descHeading;
          break;
        }
        curr = curr.parent();
      }
      $matches = found ?? $('');
    } else {
      $matches = findPart($, $scope[0], selector);
      if ($matches.length === 0 && $scope.is(selector)) {
        $matches = $scope;
      }
    }
  } catch {
    return [];
  }

  if ($matches.length === 0) return [];

  const results: string[] = [];
  const maxResults = multiple ? $matches.length : 1;
  for (let i = 0; i < $matches.length && results.length < maxResults; i++) {
    const $el = $matches.eq(i);
    let val = '';
    if (attribute) {
      val = $el.attr(attribute) ?? (attribute === 'href' ? ($el.attr('xlink:href') ?? '') : '');
    } else if (preferDateTimeAttr && $el.prop('tagName')?.toLowerCase() === 'time' && $el.attr('datetime')) {
      val = $el.attr('datetime') ?? '';
    } else {
      val = extractReadableText($, $el);
    }
    const normalized = val.replace(/\s+/g, ' ').trim();
    if (normalized) {
      results.push(normalized);
    }
  }
  return results;
}

function formatJsonLdValue(val: unknown): unknown {
  if (val === undefined || val === null) return undefined;
  if (typeof val === 'string') {
    const cleaned = val.replace(/\s+/g, ' ').trim();
    return cleaned.length > 0 ? cleaned : undefined;
  }
  if (typeof val === 'number' || typeof val === 'boolean') {
    return val;
  }
  if (Array.isArray(val)) {
    const parts = val
      .map((entry) => {
        const formatted = formatJsonLdValue(entry);
        return formatted !== undefined ? String(formatted).trim() : '';
      })
      .filter((s) => s.length > 0);
    return parts.length > 0 ? parts.join(', ') : undefined;
  }
  if (isPlainJsonObject(val)) {
    for (const key of ['name', 'headline', 'title', 'url', 'contentUrl', 'value']) {
      const candidate = val[key];
      if (typeof candidate === 'string' && candidate.trim().length > 0) {
        return candidate.replace(/\s+/g, ' ').trim();
      }
    }
  }
  return undefined;
}

const JOIN_TEXT_NOISE_RE =
  /^(?:cookie|cookies|we use cookies|subscribe|sign up|all rights reserved|privacy policy|terms of service|share this|follow us)\b/i;

function joinExtractedTextParts(parts: string[], maxChars = 5000): string | undefined {
  const collect = (minLen: number): string[] => {
    const out: string[] = [];
    let prevLower = '';
    for (const raw of parts) {
      const text = raw.replace(/\s+/g, ' ').trim();
      if (readingLength(text) < minLen) continue;
      if (JOIN_TEXT_NOISE_RE.test(text)) continue;
      const lower = text.toLowerCase();
      if (lower === prevLower) continue;
      prevLower = lower;
      out.push(text);
    }
    return out;
  };
  const primary = collect(25);
  const cleaned = primary.length > 0 ? primary : collect(15);
  if (cleaned.length === 0) return undefined;
  const joined = cleaned.join('\n\n');
  return joined.length > maxChars ? joined.slice(0, maxChars).trimEnd() : joined;
}

export function extractFieldFromScope(
  $: CheerioAPI,
  $scope: Cheerio<AnyNode>,
  field: FieldRecipe,
  structured: ExtractedStructuredData,
  baseUrl: string,
  readNearby: NearbyReader = nearbyReader($, $scope.toArray()),
): unknown {
  if (field.strategy === 'nearby') {
    const sign = readNearby(field.selector, $scope[0]);
    const [value] = sign ? extractCssValue($, $(sign), ':scope', field.attribute, false) : [];
    return value ? applyTransform(value, field, baseUrl) : undefined;
  }

  if (field.strategy === 'jsonld') {
    const pathExpr = field.jsonPath || field.selector;
    for (const block of structured.jsonLdBlocks) {
      const val = resolveJsonPath(block, pathExpr);
      if (val === undefined || val === null) continue;
      if (Array.isArray(val) && field.multiple && field.transform !== 'join_text') {
        const mapped = val
          .map((entry) => formatJsonLdValue(entry))
          .filter((v) => v !== undefined);
        if (mapped.length > 0) return mapped;
        continue;
      }
      const formatted = formatJsonLdValue(val);
      if (formatted === undefined) continue;
      if (typeof formatted === 'string') {
        return field.transform === 'join_text' ? formatted : applyTransform(formatted, field, baseUrl);
      }
      return formatted;
    }
    for (const fb of field.fallbackSelectors) {
      const fbVals = extractCssValue(
        $,
        $scope,
        fb,
        field.attribute,
        false,
        field.valueType === 'date',
      );
      if (fbVals.length > 0) {
        return applyTransform(fbVals[0], field, baseUrl);
      }
    }
    return undefined;
  }

  if (field.strategy === 'opengraph') {
    const key = field.jsonPath || field.selector;
    const val = structured.openGraph[key] ?? structured.metaTags[key];
    if (val) {
      return applyTransform(val, field, baseUrl);
    }
    for (const fb of field.fallbackSelectors) {
      const fbVals = extractCssValue(
        $,
        $scope,
        fb,
        field.attribute,
        false,
        field.valueType === 'date',
      );
      if (fbVals.length > 0) {
        return applyTransform(fbVals[0], field, baseUrl);
      }
    }
    return undefined;
  }

  if (field.strategy === 'hydration') {
    const pathExpr = field.jsonPath || field.selector;
    const source = structured.inertiaData ?? structured.nextData ?? structured.nuxtData;
    const val = resolveJsonPath(source, pathExpr);
    if (val === undefined || val === null) return undefined;
    if (typeof val === 'string') {
      return applyTransform(val, field, baseUrl);
    }
    if (typeof val === 'number' || typeof val === 'boolean') {
      return val;
    }
    if (Array.isArray(val)) {
      const formatted = val
        .map((item) => {
          if (typeof item === 'string') return item.trim();
          if (typeof item === 'number' || typeof item === 'boolean') return String(item);
          if (isPlainJsonObject(item)) {
            const nameVal = item.full_name ?? item.name ?? item.title ?? item.label;
            const roleVal =
              typeof item.title === 'string' && nameVal !== item.title ? item.title.trim() : '';
            if (typeof nameVal === 'string' && nameVal.trim()) {
              return roleVal ? `${nameVal.trim()} (${roleVal})` : nameVal.trim();
            }
          }
          return '';
        })
        .filter((s) => s.length > 0);
      if (formatted.length === 0) return undefined;
      return field.multiple ? formatted : formatted.join(', ');
    }
    if (isPlainJsonObject(val)) {
      const label = val.full_name ?? val.name ?? val.title ?? val.label;
      if (typeof label === 'string' && label.trim()) {
        return applyTransform(label, field, baseUrl);
      }
    }
    return undefined;
  }

  if (field.strategy === 'regex') {
    try {
      const re = new RegExp(field.selector, 'i');
      const m = re.exec($scope.text());
      const raw = m?.[1] ?? m?.[0];
      return raw ? applyTransform(raw, field, baseUrl) : undefined;
    } catch {
      return undefined;
    }
  }

  if (field.transform === 'join_text') {
    const rawValues = extractCssValue($, $scope, field.selector, field.attribute, true);
    if (rawValues.length === 0) return undefined;
    return joinExtractedTextParts(rawValues, 5000);
  }

  const rawValues = extractCssValue(
    $,
    $scope,
    field.selector,
    field.attribute,
    field.multiple,
    field.valueType === 'date',
  );
  if (rawValues.length === 0) return undefined;

  if (field.multiple) {
    return rawValues
      .map((v) => applyTransform(v, field, baseUrl))
      .filter((v) => v !== undefined);
  }
  return applyTransform(rawValues[0], field, baseUrl);
}

export function applyClientFilters(
  items: Record<string, unknown>[],
  tool: ToolSpec,
  params: Record<string, unknown> = {},
): Record<string, unknown>[] {
  let filtered = items;
  const isSent = (name: string) =>
    tool.params.some((param) => param.name === name && (param.in === 'query' || param.in === 'path'));

  const [rawQuery] = ['query', 'q', 'search']
    .filter((name) => tool.kind === 'search' || !isSent(name))
    .flatMap((name) => params[name] ?? []);
  if (typeof rawQuery === 'string' && rawQuery.trim().length > 0) {
    const q = rawQuery.trim().toLowerCase();
    const queryParam = tool.params.find((p) => p.name === 'query' || p.name === 'q');
    if (!queryParam || queryParam.in === 'filter' || tool.kind === 'search') {
      filtered = filtered.filter((item) =>
        Object.values(item).some(
          (v) => v !== undefined && v !== null && String(v).toLowerCase().includes(q),
        ),
      );
    }
  }

  for (const param of tool.params) {
    if (param.in !== 'filter') continue;
    if (['query', 'q', 'search', 'limit', 'offset', 'maxPages'].includes(param.name)) continue;
    const val = params[param.name];
    if (val === undefined || val === null || val === '') continue;
    const needle = String(val).toLowerCase();
    filtered = filtered.filter((item) => {
      const fieldVal = item[param.name];
      if (fieldVal === undefined || fieldVal === null) return false;
      return String(fieldVal).toLowerCase().includes(needle);
    });
  }

  const rawOffset = isSent('offset') ? undefined : params.offset;
  const rawLimit = params.limit;
  const offset = typeof rawOffset === 'number' && rawOffset > 0 ? Math.floor(rawOffset) : 0;
  const limit = typeof rawLimit === 'number' && rawLimit > 0 ? Math.floor(rawLimit) : undefined;

  if (offset > 0 || limit !== undefined) {
    filtered = filtered.slice(offset, limit !== undefined ? offset + limit : undefined);
  }

  return filtered;
}

export function extractToolData(
  html: string,
  tool: ToolSpec,
  baseUrl: string,
  params: Record<string, unknown> = {},
  preloadedCheerio?: CheerioAPI,
): ExtractionOutput {
  const $ = preloadedCheerio ?? cheerio.load(html);
  const structured = extractStructuredData($, baseUrl);
  const language = $('html').attr('lang');
  const pricePage: PricePage = { fields: tool.fields, rows: [], $ };

  if (tool.kind === 'structured') {
    const record: Record<string, unknown> = {};
    for (const field of tool.fields) {
      const val = extractFieldFromScope($, $.root(), field, structured, baseUrl);
      if (val !== undefined) {
        record[field.name] = val;
      }
    }
    settleDatesOf([record], tool.fields, language);
    const payload = {
      ...record,
      openGraph: structured.openGraph,
      metaTags: structured.metaTags,
      jsonLd: structured.jsonLdBlocks,
      feeds: structured.feeds,
    };
    noteRow(pricePage, payload, $.root()[0]);
    const hasContent =
      Object.keys(record).length > 0 ||
      Object.keys(structured.openGraph).length > 0 ||
      structured.jsonLdBlocks.length > 0 ||
      Object.keys(structured.metaTags).length > 0;
    return {
      data: payload,
      items: hasContent ? [record] : [],
      rawItemCount: hasContent ? 1 : 0,
      structured,
    };
  }

  if (tool.kind === 'detail') {
    let $scope: Cheerio<AnyNode> = $.root();
    if (tool.containerSelector) {
      try {
        const $found = $(tool.containerSelector).first();
        if ($found.length > 0) {
          $scope = $found;
        }
      } catch {
        void 0;
      }
    }
    const record: Record<string, unknown> = {};
    let populatedCount = 0;
    for (const field of tool.fields) {
      const val = extractFieldFromScope($, $scope, field, structured, baseUrl);
      if (val !== undefined && val !== '') {
        record[field.name] = val;
        populatedCount++;
      }
    }
    settleDatesOf([record], tool.fields, language);
    noteRow(pricePage, record, $scope[0]);
    const items = populatedCount > 0 ? [record] : [];
    return {
      data: populatedCount > 0 ? record : null,
      items,
      rawItemCount: items.length,
      structured,
    };
  }

  const rawItems: Record<string, unknown>[] = [];
  if (tool.containerSelector) {
    dropUnshown($);
    let $containers: Cheerio<AnyNode>;
    try {
      $containers = $(itemRows($, $(tool.containerSelector).toArray()));
    } catch {
      $containers = $([]);
    }

    const readNearby = nearbyReader($, $containers.toArray());
    $containers.each((_, el) => {
      const $item = $(el);
      const record: Record<string, unknown> = {};
      let hasAny = false;
      let hasOwnField = false;
      for (const field of tool.fields) {
        const val = extractFieldFromScope($, $item, field, structured, baseUrl, readNearby);
        if (val !== undefined && val !== '') {
          record[field.name] = val;
          hasAny = true;
          if (!field.selector.startsWith('^ ') && field.strategy !== 'nearby') {
            hasOwnField = true;
          }
        }
      }
      if (hasAny && (hasOwnField || tool.fields.every((f) => f.selector.startsWith('^ ')))) {
        rawItems.push(record);
        noteRow(pricePage, record, el);
      }
    });
  } else {
    const record: Record<string, unknown> = {};
    let hasAny = false;
    for (const field of tool.fields) {
      const val = extractFieldFromScope($, $.root(), field, structured, baseUrl);
      if (val !== undefined && val !== '') {
        record[field.name] = val;
        hasAny = true;
      }
    }
    if (hasAny) {
      rawItems.push(record);
      noteRow(pricePage, record, $.root()[0]);
    }
  }

  const writtenDates = settleDatesOf(rawItems, tool.fields, language);
  const effectiveItems = params.dedupe === false ? rawItems : dedupeCollectionItems(rawItems, tool.fields);
  const filteredItems = applyClientFilters(effectiveItems, tool, params);
  return {
    data: filteredItems,
    items: effectiveItems,
    rawItemCount: effectiveItems.length,
    structured,
    writtenDates,
  };
}

export function isLikelyEmptyOrMaintenancePage(html: string, $?: CheerioAPI): boolean {
  if (!html || html.trim().length < 60) {
    return true;
  }
  const doc = $ ?? cheerio.load(html);
  const bodyClone = doc('body').clone();
  bodyClone.find('script, style, noscript').remove();
  const visibleText = bodyClone.text().replace(/\s+/g, ' ').trim();
  if (readingLength(visibleText) < 25) {
    return true;
  }
  if (visibleText.length < 600 && MAINTENANCE_PATTERNS.some((re) => re.test(visibleText))) {
    return true;
  }
  return false;
}

export function validateExtraction(
  tool: ToolSpec,
  extraction: ExtractionOutput,
  html: string,
  options: { httpStatus?: number; transientHttpError?: boolean; allowEmptySearch?: boolean } = {},
): ValidationResult {
  if (options.transientHttpError) {
    return {
      valid: false,
      failureKind: 'transient_http',
      itemCount: 0,
      requiredCoverage: 0,
      typeAccuracy: 0,
      issues: [
        options.httpStatus
          ? `Transient HTTP error (${options.httpStatus})`
          : 'Transient network or timeout error',
      ],
    };
  }

  const issues: string[] = [];
  const items = extraction.items;

  if (tool.kind === 'structured') {
    const valid = extraction.rawItemCount > 0;
    return {
      valid,
      failureKind: valid ? 'none' : 'empty_page',
      itemCount: extraction.rawItemCount,
      requiredCoverage: valid ? 1 : 0,
      typeAccuracy: valid ? 1 : 0,
      issues: valid ? [] : ['No structured metadata found on page'],
    };
  }

  const minItems = tool.kind === 'detail' ? 1 : (tool.minItems ?? 1);

  if (items.length < minItems) {
    if (
      tool.sourceMode === 'json_api' &&
      items.length === 0 &&
      options.allowEmptySearch &&
      !isExplicitMaintenanceJson(html) &&
      hasEmptyArrayAtItemsPath(html, tool.itemsJsonPath)
    ) {
      return {
        valid: true,
        failureKind: 'none',
        itemCount: 0,
        requiredCoverage: 1,
        typeAccuracy: 1,
        issues: [],
      };
    }
    const emptyPage =
      tool.sourceMode === 'json_api'
        ? isLikelyEmptyOrMaintenanceJson(html)
        : isLikelyEmptyOrMaintenancePage(html);
    if (!emptyPage && items.length === 0 && options.allowEmptySearch) {
      return {
        valid: true,
        failureKind: 'none',
        itemCount: 0,
        requiredCoverage: 1,
        typeAccuracy: 1,
        issues: [],
      };
    }
    const failureKind: ValidationFailureKind = emptyPage ? 'empty_page' : 'empty_collection';
    const selectorDesc =
      tool.sourceMode === 'json_api'
        ? (tool.itemsJsonPath ?? '$')
        : (tool.containerSelector ?? 'root');
    issues.push(
      emptyPage
        ? tool.sourceMode === 'json_api'
          ? 'Target JSON API payload appears empty or in maintenance mode'
          : 'Target page appears empty or in maintenance mode'
        : `Expected at least ${minItems} item(s) using "${selectorDesc}", got ${items.length}`,
    );
    return {
      valid: false,
      failureKind,
      itemCount: items.length,
      requiredCoverage: 0,
      typeAccuracy: 0,
      issues,
    };
  }

  const requiredFields = tool.fields.filter((f) => f.required);
  const checkedRequiredFields = requiredFields.length > 0 ? requiredFields : tool.fields;

  let requiredHits = 0;
  const requiredTotal = checkedRequiredFields.length * items.length;

  for (const field of checkedRequiredFields) {
    let fieldHits = 0;
    for (const item of items) {
      const val = item[field.name];
      if (val !== undefined && val !== null && String(val).trim().length > 0) {
        fieldHits++;
        requiredHits++;
      }
    }
    const fieldRatio = items.length > 0 ? fieldHits / items.length : 0;
    if (fieldHits === 0) {
      issues.push(`Required field "${field.name}" matched 0/${items.length} items`);
    } else if (fieldRatio < 0.6) {
      issues.push(
        `Required field "${field.name}" only matched ${fieldHits}/${items.length} items`,
      );
    }
  }

  const requiredCoverage = requiredTotal > 0 ? requiredHits / requiredTotal : 1;

  let typedChecks = 0;
  let typedPasses = 0;

  for (const field of tool.fields) {
    let fieldMismatchCount = 0;
    let fieldPresentCount = 0;
    const maxSaneLength =
      field.transform === 'join_text'
        ? 6000
        : field.fingerprint.lengthMax > 0
          ? Math.max(400, field.fingerprint.lengthMax * 8)
          : 2000;

    for (const item of items) {
      const val = item[field.name];
      if (val === undefined || val === null) continue;
      const strVal = Array.isArray(val) ? val.map(String).join(' ') : String(val).trim();
      if (!strVal) continue;
      fieldPresentCount++;
      typedChecks++;

      const typeOk =
        matchesValueType(strVal, field.valueType) ||
        (field.valueType === 'number' && PLAIN_FINITE_NUMBER_RE.test(strVal)) ||
        (tool.sourceMode === 'json_api' &&
          field.valueType === 'price' &&
          PLAIN_FINITE_NUMBER_RE.test(strVal));
      const lengthOk = strVal.length <= maxSaneLength;
      if (typeOk && lengthOk) {
        typedPasses++;
      } else {
        fieldMismatchCount++;
      }
    }

    if (fieldPresentCount > 0 && fieldMismatchCount / fieldPresentCount > 0.4) {
      issues.push(
        `Field "${field.name}" failed valueType "${field.valueType}" check on ${fieldMismatchCount}/${fieldPresentCount} items`,
      );
    }
  }

  const typeAccuracy = typedChecks > 0 ? typedPasses / typedChecks : 1;

  let failureKind: ValidationFailureKind = 'none';
  const hasCompletelyMissingRequired = checkedRequiredFields.some((field) =>
    items.every((item) => {
      const val = item[field.name];
      return val === undefined || val === null || String(val).trim().length === 0;
    }),
  );

  if (hasCompletelyMissingRequired || requiredCoverage < 0.7) {
    failureKind = 'missing_required_fields';
  } else if (typeAccuracy < 0.7) {
    failureKind = 'type_mismatch';
  }

  const valid = failureKind === 'none';

  return {
    valid,
    failureKind,
    itemCount: items.length,
    requiredCoverage: Math.round(requiredCoverage * 1000) / 1000,
    typeAccuracy: Math.round(typeAccuracy * 1000) / 1000,
    issues,
  };
}
