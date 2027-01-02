import type { CheerioAPI } from 'cheerio';
import type { Element } from 'domhandler';
import { PRICE_FIELD_RE, PRICE_TEXT_RE } from '../../shared/prices.js';
import type { SemanticFingerprint, ValueType } from '../../shared/types.js';
import {
  extractElementTokens,
  getDomSignature,
  getElementTag,
  getRelativeDepth,
  splitIdentifierTokens,
} from '../healing/selectorUtils.js';
import { OTHER_DATE, OTHER_DATE_WITHIN } from './writtenDates.js';

const PRICE_RE =
  /^(?:[£$€¥₹]\s*\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?|\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?\s*(?:USD|EUR|GBP|CAD|AUD|JPY|CHF|£|\$|€))$/i;
const CURRENCY_RE = /^(?:USD|EUR|GBP|CAD|AUD|JPY|CHF|\$|€|£|¥)$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const URL_RE = /^(?:https?:\/\/|\/[^\s]*|\.{1,2}\/[^\s]*)/i;
const IMAGE_URL_RE = /\.(?:png|jpe?g|gif|webp|avif|svg)(?:\?.*)?$/i;
const ENGLISH_DATE_RE =
  /^(?:\d{4}-\d{2}-\d{2}(?:[T\s]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?|\d{1,2}[/-]\d{1,2}[/-]\d{2,4}|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2},?\s+\d{2,4}|\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{2,4})$/i;
export const DATE_RE = new RegExp(`^(?:${OTHER_DATE})$|${ENGLISH_DATE_RE.source}`, 'i');
const ENGLISH_DATE_WITHIN_RE =
  /\b\d{4}-\d{2}-\d{2}\b|\b\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b|\b(?:(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*,? )?(?:\d{1,2} (?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b|(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.? \d{1,2}\b)(?:,? \d{4}\b)?|\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?) \d{4}\b|\b(?:19|20)\d{2}$/i;
export const DATE_WITHIN_RE = new RegExp(`\\b(?:${OTHER_DATE_WITHIN})\\b|${ENGLISH_DATE_WITHIN_RE.source}`, 'i');
const NUMBER_RE = /^[+-]?\d{1,3}(?:,\d{3})*(?:\.\d+)?(?:\s*\/\s*\d+(?:\.\d+)?)?%?$/;
const BOOLEAN_RE = /^(?:true|false|yes|no)$/i;

export function getRegexHintForType(valueType: ValueType): string | undefined {
  switch (valueType) {
    case 'price':
      return PRICE_RE.source;
    case 'currency':
      return CURRENCY_RE.source;
    case 'email':
      return EMAIL_RE.source;
    case 'url':
      return URL_RE.source;
    case 'image':
      return IMAGE_URL_RE.source;
    case 'date':
      return DATE_RE.source;
    case 'number':
      return NUMBER_RE.source;
    case 'boolean':
      return BOOLEAN_RE.source;
    case 'text':
    default:
      return undefined;
  }
}

export function dateWithin(text: string): string | undefined {
  return DATE_WITHIN_RE.exec(text)?.[0];
}

function hasPriceSign(value: string): boolean {
  return PRICE_RE.test(value) || /[£$€¥₹]\s*\d+(?:[.,]\d+)?/.test(value);
}

export function nameTypeOf(valueType: ValueType, values: string[]): ValueType {
  const signed = values.filter((value) => hasPriceSign(value.trim())).length;
  return valueType === 'price' && signed < values.length * 0.7 ? 'text' : valueType;
}

export function looksLikePrice(rawValue: string): boolean {
  const value = rawValue.trim();
  return hasPriceSign(value) || PRICE_TEXT_RE.test(value);
}

export function matchesValueType(rawValue: string, valueType: ValueType): boolean {
  const value = rawValue.trim();
  if (!value) return false;

  switch (valueType) {
    case 'price':
      return hasPriceSign(value) || PRICE_FIELD_RE.test(value);
    case 'currency':
      return CURRENCY_RE.test(value);
    case 'email':
      return EMAIL_RE.test(value);
    case 'url':
      return URL_RE.test(value);
    case 'image':
      return IMAGE_URL_RE.test(value) || URL_RE.test(value) || value.startsWith('data:image/');
    case 'date':
      return DATE_RE.test(value) || /\b\d{4}-\d{2}-\d{2}\b/.test(value);
    case 'number':
      return NUMBER_RE.test(value) || /^\d+(?:\.\d+)?\s*(?:stars?|pts?|points?|reviews?|views?)$/i.test(value);
    case 'boolean':
      return BOOLEAN_RE.test(value);
    case 'text':
      return value.length > 0;
  }
}

export function inferValueType(
  values: string[],
  options: { attribute?: string; tagName?: string; tokens?: string[] } = {},
): ValueType {
  const nonEmpty = values.map((v) => v.trim()).filter(Boolean);
  const attr = options.attribute?.toLowerCase();
  const tag = options.tagName?.toLowerCase();
  const tokens = options.tokens ?? [];

  if (tag === 'img' || attr === 'src' || (nonEmpty.length > 0 && nonEmpty.every((v) => IMAGE_URL_RE.test(v)))) {
    return 'image';
  }
  if (attr === 'href') {
    return 'url';
  }
  if (tag === 'time' || attr === 'datetime') {
    return 'date';
  }
  if (nonEmpty.length === 0) {
    if (tokens.some((t) => ['price', 'cost', 'amount'].includes(t))) return 'price';
    if (tokens.some((t) => ['date', 'time', 'published', 'updated'].includes(t))) return 'date';
    if (tokens.some((t) => ['url', 'link', 'href'].includes(t))) return 'url';
    if (tokens.some((t) => ['image', 'img', 'thumb', 'avatar', 'photo'].includes(t))) return 'image';
    return 'text';
  }

  const ratio = (vt: ValueType) =>
    nonEmpty.filter((v) => (vt === 'price' ? looksLikePrice(v) : matchesValueType(v, vt))).length / nonEmpty.length;

  if (ratio('email') >= 0.8) return 'email';
  if (ratio('price') >= 0.7) return 'price';
  if (ratio('date') >= 0.7) return 'date';
  if (ratio('boolean') >= 0.85) return 'boolean';
  if (ratio('currency') >= 0.85) return 'currency';
  if (ratio('number') >= 0.8) return 'number';
  if (ratio('url') >= 0.85 && (attr || nonEmpty.every((v) => /^https?:\/\//i.test(v)))) return 'url';

  return 'text';
}

export function jaccardSimilarity(a: string[], b: string[]): number {
  if (a.length === 0 && b.length === 0) return 0;
  const setA = new Set(a.map((s) => s.toLowerCase()));
  const setB = new Set(b.map((s) => s.toLowerCase()));
  let intersection = 0;
  for (const item of setA) {
    if (setB.has(item)) intersection++;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

export function buildSemanticFingerprint(
  $: CheerioAPI,
  elements: Element[],
  values: string[],
  options: { rootEl?: Element; attribute?: string; fieldName?: string; valueType?: ValueType } = {},
): SemanticFingerprint {
  const cleanedValues = values.map((v) => v.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const lengths = cleanedValues.map((v) => v.length);
  const lengthMin = lengths.length > 0 ? Math.min(...lengths) : 0;
  const lengthMax = lengths.length > 0 ? Math.max(...lengths) : 0;
  const lengthAvg =
    lengths.length > 0
      ? Math.round((lengths.reduce((sum, n) => sum + n, 0) / lengths.length) * 10) / 10
      : 0;

  const tokenSet = new Set<string>();
  const tagSet = new Set<string>();
  const attrHintSet = new Set<string>();
  const depths: number[] = [];
  let domSignature: string | undefined;

  if (options.fieldName) {
    for (const tok of splitIdentifierTokens(options.fieldName)) {
      tokenSet.add(tok);
    }
  }
  if (options.attribute) {
    attrHintSet.add(options.attribute);
  }

  for (const el of elements.slice(0, 10)) {
    const tag = getElementTag(el);
    if (tag) tagSet.add(tag);
    for (const tok of extractElementTokens($, el)) {
      tokenSet.add(tok);
    }
    for (const attrKey of Object.keys(el.attribs ?? {})) {
      if (['href', 'src', 'datetime', 'itemprop', 'data-testid', 'aria-label'].includes(attrKey)) {
        attrHintSet.add(attrKey);
      }
    }
    depths.push(getRelativeDepth(el, options.rootEl));
    if (!domSignature) {
      domSignature = getDomSignature(el, options.rootEl);
    }
  }

  const tokens = Array.from(tokenSet);
  const firstTag = elements[0] ? getElementTag(elements[0]) : undefined;
  const valueType =
    options.valueType ??
    inferValueType(cleanedValues, {
      attribute: options.attribute,
      tagName: firstTag,
      tokens,
    });

  const structuralDepth =
    depths.length > 0 ? Math.round(depths.reduce((s, n) => s + n, 0) / depths.length) : 0;

  return {
    valueType,
    regexHint: getRegexHintForType(valueType),
    lengthMin,
    lengthMax,
    lengthAvg,
    semanticTokens: tokens.slice(0, 20),
    preferredTags: Array.from(tagSet).slice(0, 6),
    attributeHints: Array.from(attrHintSet).slice(0, 8),
    structuralDepth,
    domSignature,
    sampleValues: cleanedValues.slice(0, 5).map((v) => (v.length > 120 ? `${v.slice(0, 117)}...` : v)),
  };
}
