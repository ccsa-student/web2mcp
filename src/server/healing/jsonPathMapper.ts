import { holdsPrices } from '../../shared/prices.js';
import type {
  FieldRecipe,
  SelectorDiff,
  ToolSpec,
  ValueType,
} from '../../shared/types.js';
import {
  findAllJsonObjectArrays,
  type JsonItemsArrayMatch,
} from '../discovery/apiPromoter.js';
import {
  inferValueType,
  jaccardSimilarity,
  matchesValueType,
} from '../discovery/fingerprint.js';
import { resolveJsonPath } from '../discovery/structuredExtractor.js';
import { splitIdentifierTokens } from './selectorUtils.js';
import {
  computeLengthSimilarity,
  computeSampleOverlap,
  expandTokensWithSynonyms,
  hasFieldCorroboration,
} from './sharedScoring.js';

export interface JsonLeafCandidate {
  path: string;
  rawValues: unknown[];
  values: string[];
  coverage: number;
  tokens: string[];
  multiple: boolean;
}

const PLAIN_NUMBER_RE = /^[+-]?\d+(?:\.\d+)?$/;

export const COMMON_ITEMS_PATHS = [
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
  'edges',
  'data.items',
  'data.results',
  'data.records',
  'payload.items',
  'payload.records',
  'payload.data',
  'response.items',
  'response.results',
];

export function deepClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function findJsonObjectArrays(payload: unknown): JsonItemsArrayMatch[] {
  return findAllJsonObjectArrays(payload);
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

export function extractKeyTokens(pathExpr: string): string[] {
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

export function matchesJsonValueType(strVal: string, valueType: ValueType): boolean {
  if (matchesValueType(strVal, valueType)) {
    return true;
  }
  if ((valueType === 'number' || valueType === 'price') && PLAIN_NUMBER_RE.test(strVal.trim())) {
    return true;
  }
  return false;
}

export function collectLeafCandidates(items: Record<string, unknown>[]): JsonLeafCandidate[] {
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

export function scoreJsonLeafCandidate(field: FieldRecipe, cand: JsonLeafCandidate): number {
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
    if (['price', 'url', 'image', 'email', 'boolean'].includes(inferred) && !(inferred === 'price' && holdsPrices(field))) {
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

  const corroborated = hasFieldCorroboration({
    valueType: field.valueType,
    candTokens: cand.tokens,
    fpTokens,
    values: cand.values,
    sampleValues: fp.sampleValues,
  });
  if (!corroborated) {
    return 0;
  }

  const exactTokenSim = jaccardSimilarity(cand.tokens, fpTokens);
  const expandedTokenSim = jaccardSimilarity(
    expandTokensWithSynonyms(cand.tokens),
    expandTokensWithSynonyms(fpTokens),
  );
  const tokenScore = Math.max(exactTokenSim, expandedTokenSim * 0.94);

  const lengthScore = computeLengthSimilarity(cand.values, fp, 0.45, 2.2);
  const sampleScore = computeSampleOverlap(cand.values, fp.sampleValues, 0.85);

  const baseScore =
    typeScore * 0.34 + tokenScore * 0.36 + lengthScore * 0.14 + sampleScore * 0.16 + regexBonus;
  return Math.min(1, baseScore * (0.72 + 0.28 * cand.coverage));
}

export function assignJsonLeavesToFields(
  fields: FieldRecipe[],
  leafCandidates: JsonLeafCandidate[],
  minScore = 0.34,
): Map<number, { cand: JsonLeafCandidate; score: number }> {
  interface ScoredPair {
    fieldIdx: number;
    candIdx: number;
    score: number;
  }

  const pairs: ScoredPair[] = [];
  for (let fIdx = 0; fIdx < fields.length; fIdx++) {
    const field = fields[fIdx];
    for (let cIdx = 0; cIdx < leafCandidates.length; cIdx++) {
      const cand = leafCandidates[cIdx];
      const score = scoreJsonLeafCandidate(field, cand);
      if (score >= minScore) {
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

  return assignedField;
}

export function computeJsonToolDiffs(before: ToolSpec, after: ToolSpec): SelectorDiff[] {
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
