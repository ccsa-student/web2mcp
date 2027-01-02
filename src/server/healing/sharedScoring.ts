import { PRICE_FIELD_RE } from '../../shared/prices.js';
import type { SemanticFingerprint, ValueType } from '../../shared/types.js';
import { jaccardSimilarity } from '../discovery/fingerprint.js';
import { splitIdentifierTokens } from './selectorUtils.js';

export const SEMANTIC_SYNONYM_GROUPS: string[][] = [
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
    'money',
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
  ['url', 'link', 'href', 'permalink', 'uri', 'path', 'detail', 'action', 'more', 'apply'],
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
  ['image', 'img', 'photo', 'thumb', 'thumbnail', 'picture', 'avatar', 'cover', 'media'],
  ['stock', 'status', 'availability', 'inventory', 'available', 'state', 'badge', 'in-stock'],
  ['date', 'time', 'published', 'updated', 'created', 'posted', 'timestamp', 'when'],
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

const SYNONYM_LOOKUP = new Map<string, Set<string>>();
for (const group of SEMANTIC_SYNONYM_GROUPS) {
  const groupSet = new Set(group);
  for (const word of group) {
    SYNONYM_LOOKUP.set(word, groupSet);
  }
}

export const STRICT_PRICE_SYMBOL_RE =
  /(?:[£$€¥₹]\s*\d+(?:,\d{3})*(?:\.\d{1,2})?|\d+(?:,\d{3})*(?:\.\d{1,2})?\s*(?:USD|EUR|GBP|CAD|AUD|JPY|CHF|£|\$|€))/i;

export const STRICT_CURRENCY_SYMBOL_RE =
  /^(?:USD|EUR|GBP|CAD|AUD|JPY|CHF|\$|€|£|¥|₹)$/i;

export function expandTokensWithSynonyms(tokens: string[]): string[] {
  const expanded = new Set<string>();
  for (const tok of tokens) {
    const low = tok.toLowerCase();
    expanded.add(low);
    const syns = SYNONYM_LOOKUP.get(low);
    if (syns) {
      for (const s of syns) {
        expanded.add(s);
      }
    }
  }
  return Array.from(expanded);
}

export function computeLengthSimilarity(
  values: string[],
  fp: SemanticFingerprint,
  minScale = 0.45,
  maxScale = 2.2,
): number {
  if (values.length === 0 || fp.lengthAvg <= 0) return 0.5;
  const avg = values.reduce((sum, v) => sum + v.length, 0) / values.length;
  const ratio = Math.min(avg, fp.lengthAvg) / Math.max(avg, fp.lengthAvg);
  const inBounds =
    avg >= fp.lengthMin * minScale &&
    avg <= Math.max(fp.lengthMax * maxScale, fp.lengthMax + 40);
  return inBounds ? Math.min(1, ratio * 0.8 + 0.2) : ratio * 0.7;
}

export function computeSampleOverlap(
  values: string[],
  sampleValues: string[],
  wordMultiplier = 0.85,
): number {
  if (values.length === 0 || sampleValues.length === 0) return 0;
  const normSamples = sampleValues.map((s) => s.toLowerCase().trim()).filter(Boolean);
  const normValues = values.map((v) => v.toLowerCase().trim()).filter(Boolean);
  if (normSamples.length === 0 || normValues.length === 0) return 0;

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
  return jaccardSimilarity(Array.from(sampleWords), Array.from(valueWords)) * wordMultiplier;
}

export function hasSemanticKeyCorroboration(
  candTokens: string[],
  fpTokens: string[],
): boolean {
  if (candTokens.length === 0 || fpTokens.length === 0) return false;
  const normFp = new Set(fpTokens.map((t) => t.toLowerCase()).filter((t) => t.length >= 2));
  const expandedFp = new Set(expandTokensWithSynonyms(Array.from(normFp)));
  for (const raw of candTokens) {
    const tok = raw.toLowerCase();
    if (tok.length < 2) continue;
    if (normFp.has(tok) || expandedFp.has(tok)) {
      return true;
    }
  }
  return false;
}

export function hasStrictCurrencyFormat(
  values: string[],
  valueType: 'price' | 'currency',
): boolean {
  if (values.length === 0) return false;
  const res = valueType === 'currency' ? [STRICT_CURRENCY_SYMBOL_RE] : [STRICT_PRICE_SYMBOL_RE, PRICE_FIELD_RE];
  const hits = values.filter((v) => res.some((re) => re.test(v.trim()))).length;
  return hits / values.length >= 0.6;
}

export function hasFieldCorroboration(params: {
  valueType: ValueType;
  candTokens: string[];
  fpTokens: string[];
  values: string[];
  sampleValues: string[];
}): boolean {
  if (hasSemanticKeyCorroboration(params.candTokens, params.fpTokens)) {
    return true;
  }

  const sampleOverlap = computeSampleOverlap(params.values, params.sampleValues);
  if (sampleOverlap >= 0.3) {
    return true;
  }

  if (params.valueType === 'price' || params.valueType === 'currency') {
    if (hasStrictCurrencyFormat(params.values, params.valueType)) {
      return true;
    }
  }

  return false;
}
