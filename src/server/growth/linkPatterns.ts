import type { CheerioAPI } from 'cheerio';
import type { ToolParam } from '../../shared/types.js';
import {
  ACTION_KEY,
  ACTION_NOUN,
  ACTION_ON_ITEM,
  ACTIONS,
  CHANGES,
  ENDS_LOGIN,
  hasWriteWord,
  NOUN_PHRASE,
  PAGE_TITLE,
  SEARCH_KEY,
  VERB_AFTER_ID,
  VERB_BY_ID,
  VERBS_ON_THINGS,
  type ActionMatcher,
} from './actionWords.js';

export interface PageLink {
  url: string;
  text: string;
}

const TRACKING_KEY = /^(utm_.*|fbclid|gclid|ref)$/i;
const ASSET = /\.(png|jpe?g|gif|webp|svg|ico|css|m?js|json|xml|rss|atom|txt|csv|pdf|zip|gz|tar|exe|dmg|mp3|mp4|webm|woff2?|ttf|eot)$/i;
const EXTENSION = /\.(html?|xhtml|php|aspx?|jspx?|cfm|cgi)$/i;
const ID = /^(\d+|.*[-_]\d+|[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12})$/i;
const LONG_HEX = /^(?=.*\d)[\da-f]{12,}$/i;
const SHORT_CODE = /^(?!v\d+$|[a-z]\d+[a-z]$)(?=.*[a-z])(?=(?:[a-z]*\d){2})[a-z\d]{4,12}$/i;
const ITEM_KEY = /^(?!(page|variant|utm|campaign|session)[-_]id$)(.*[-_])?id$/i;
const ADDRESS = /^\/|:\/\//;
const CAPITAL_CODE = /^(?=.*\d)(?=.*[A-Z])[A-Z\d]{5,12}$/;
const PAGE_NAME = /^page-\d+$/i;
const DATE = /^(19|20)\d\d([-_]\d\d?){0,2}$/;
const DATE_PART = /^\d\d?$/;
const DATE_PAGE_NAME = /^archive$/i;
const MAX_NAME_LENGTH = 200;
const SIBLINGS_TO_COLLAPSE = 5;
const MAX_SEGMENTS = 30;

interface Address {
  segments: string[];
  keys: string[];
  paged: boolean;
}

export function canonicalUrl(raw: string): string {
  const url = new URL(raw);
  url.hash = '';
  for (const key of [...url.searchParams.keys()]) {
    if (TRACKING_KEY.test(key)) url.searchParams.delete(key);
  }
  url.searchParams.sort();
  url.pathname =
    url.pathname
      .replace(/\/+/g, '/')
      .replace(/\/$/, '')
      .replace(/\/index\.(html?|php)$/i, '')
      .replace(/%[\da-f]{2}/gi, (escape) => escape.toUpperCase()) || '/';
  return url.href;
}

function addressOf(raw: string): Address {
  const url = new URL(canonicalUrl(raw));
  const segments = url.pathname.split('/').filter(Boolean);
  const last = segments.at(-1) ?? '';
  const depth = segments.length;
  if (PAGE_NAME.test(last.replace(/\.html$/i, ''))) segments.pop();
  else if (/^\d+$/.test(last) && segments.at(-2) === 'page') segments.splice(-2);
  const allKeys = [...new Set(url.searchParams.keys())];
  const keys = allKeys.filter(
    (key) => !((key === 'page' || key === 'p') && /^\d+$/.test(url.searchParams.get(key) ?? '')),
  );
  return { segments, keys, paged: segments.length < depth || keys.length < allKeys.length };
}

export function isPaged(url: string): boolean {
  return addressOf(url).paged;
}

export function isSamePage(a: string, b: string): boolean {
  const [first, second] = [a, b].map((url) => {
    const { segments, keys } = addressOf(url);
    const { searchParams } = new URL(url);
    return JSON.stringify([segments, keys.map((key) => [key, searchParams.getAll(key)])]);
  });
  return first === second;
}

function extensionOf(segment: string): string {
  return EXTENSION.exec(segment)?.[0] ?? '';
}

export function stemOf(segment: string): string {
  return segment.slice(0, segment.length - extensionOf(segment).length);
}

export function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function isIdSegment(segment: string): boolean {
  return ID.test(segment);
}

function placeholderFor(segment: string): string {
  return `{slug}${extensionOf(segment)}`;
}

function maskIds(segments: string[]): string[] {
  return segments.map((segment) => (isIdSegment(stemOf(segment)) ? placeholderFor(segment) : segment));
}

function formatPattern(masked: string[], keys: string[]): string {
  let count = 0;
  const path = masked.map((segment) =>
    segment.replace('{slug}', () => {
      count += 1;
      return `{slug${count > 1 ? count : ''}}`;
    }),
  );
  const query = keys.length > 0 ? `?${keys.join('&')}` : '';
  return `/${path.join('/')}${query}`;
}

export function patternOf(url: string): string {
  const { segments, keys } = addressOf(url);
  return formatPattern(maskIds(segments), keys);
}

function splitPattern(pattern: string): [string, string | undefined] {
  const at = pattern.indexOf('?');
  return at < 0 ? [pattern, undefined] : [pattern.slice(0, at), pattern.slice(at + 1)];
}

export function matchesPattern(pattern: string, url: string): boolean {
  const [path, query = ''] = splitPattern(pattern);
  const expected = path.split('/').filter(Boolean);
  const { segments, keys } = addressOf(url);
  return (
    keys.join('&') === query &&
    segments.length === expected.length &&
    expected.every((part, position) =>
      part.startsWith('{slug')
        ? extensionOf(part) === extensionOf(segments[position])
        : part === segments[position],
    )
  );
}

export function groupLinks(urls: string[]): Map<string, string[]> {
  const families = new Map<string, (Address & { url: string; masked: string[] })[]>();
  for (const url of urls) {
    const address = addressOf(url);
    const { segments, keys } = address;
    const family = JSON.stringify([segments.length, extensionOf(segments.at(-1) ?? ''), keys]);
    const members = families.get(family) ?? [];
    members.push({ ...address, url, masked: maskIds(segments) });
    families.set(family, members);
  }

  const groups = new Map<string, string[]>();
  for (const members of families.values()) {
    for (let position = 1; position < members[0].segments.length; position++) {
      const siblings = new Map<string, Set<string>>();
      const parentOf = (masked: string[]) => masked.slice(0, position).join('/');
      for (const { segments, masked } of members) {
        const parent = parentOf(masked);
        siblings.set(parent, (siblings.get(parent) ?? new Set()).add(segments[position]));
      }
      for (const { segments, masked } of members) {
        if (siblings.get(parentOf(masked))!.size >= SIBLINGS_TO_COLLAPSE) {
          masked[position] = placeholderFor(segments[position]);
        }
      }
    }
    for (const { url, masked, keys } of members) {
      const pattern = formatPattern(masked, keys);
      const samples = groups.get(pattern) ?? [];
      samples.push(url);
      groups.set(pattern, samples);
    }
  }
  for (const samples of groups.values()) {
    samples.sort((a, b) => Number(isPaged(a)) - Number(isPaged(b)));
  }
  return groups;
}

export function pageAddress(href: string, base: string | URL, origin: string): string | undefined {
  try {
    const url = new URL(href, base);
    decodeURIComponent(url.href);
    const isPage = url.origin === origin && /^https?:$/.test(url.protocol) && !ASSET.test(url.pathname);
    return isPage && url.pathname.split('/').length <= MAX_SEGMENTS + 1 ? url.href : undefined;
  } catch {
    return undefined;
  }
}

export function collectPageLinks($: CheerioAPI, pageUrl: string): PageLink[] {
  const { origin } = new URL(pageUrl);
  const baseHref = $('base').attr('href') ?? '';
  if (!URL.canParse(baseHref, pageUrl)) return [];
  const base = new URL(baseHref, pageUrl);
  const links = new Map<string, PageLink>();
  $('a[href]').each((_, element) => {
    const anchor = $(element);
    const url = pageAddress(anchor.attr('href')!, base, origin);
    if (!url) return;
    const key = canonicalUrl(url);
    if (links.has(key)) return;
    const rel = anchor.attr('rel')?.split(/\s+/).find((value) => value === 'next' || value === 'prev');
    links.set(key, { url, text: rel ?? anchor.text().trim() });
  });
  return [...links.values()];
}

function bareName(text: string): string {
  return decodeSegment(text)
    .slice(0, MAX_NAME_LENGTH)
    .replace(/[;?#].*$/, '')
    .replace(/\.\w+$/, '');
}

function plainName(text: string): string {
  return bareName(text).replace(/([a-z\d])([A-Z])/g, '$1-$2');
}

function isRecordId(text: string): boolean {
  if (PAGE_NAME.test(text)) return false;
  return [ID, LONG_HEX, SHORT_CODE, CAPITAL_CODE].some((form) => form.test(text));
}

function partsOf(value: string): string[] {
  return value.split(/[/.:]/).map(plainName);
}

function changesCartOrAccount(url: string): boolean {
  const { pathname, hash, searchParams } = new URL(url);
  const names = (pathname + hash).split('/').map(plainName);
  const verbs = [...names];
  for (const [key, value] of searchParams) {
    if (SEARCH_KEY.test(key)) continue;
    const parts = ADDRESS.test(value) ? [] : partsOf(value);
    names.push(plainName(key), ...parts);
    verbs.push(plainName(key), ...(ACTION_KEY.test(key) || value.includes('/') ? parts : []));
  }
  return VERBS_ON_THINGS.some(
    ({ thing, verb, both }) =>
      names.some((name) => both.test(name)) ||
      (names.some((name) => thing.test(name)) && verbs.some((name) => verb.test(name))),
  );
}

function isPhrase(name: string, phrase: RegExp): boolean {
  return phrase.test(name) && !NOUN_PHRASE.test(name);
}

function endsDate(segments: string[], at: number): boolean {
  let start = at;
  while (at - start < 2 && DATE_PART.test(segments[start])) start -= 1;
  return DATE.test(segments[start]);
}

function actsOnRecord(segments: string[], ids: boolean[], at: number, hasItem: boolean): boolean {
  const name = segments[at];
  if ((hasItem || ids[at + 1]) && VERB_BY_ID.test(name)) return true;
  if (!VERB_AFTER_ID.test(name) || !ids[at - 1]) return false;
  return !DATE_PAGE_NAME.test(name) || !endsDate(segments, at - 1);
}

function cancelsRecord(segments: string[], ids: boolean[], at: number, hasItem: boolean): boolean {
  const besideId = hasItem || ids[at - 1] || ids[at + 1];
  return besideId && ACTION_NOUN.test(segments[at]);
}

function isShortName(name: string): boolean {
  return name.split(/[-_.]/).filter(Boolean).length === 2;
}

function namesAction(url: string, { phrase, start, opening }: ActionMatcher): boolean {
  const { pathname, hash, searchParams } = new URL(url);
  const parts = (pathname + hash).split('/');
  const segments = parts.map(plainName);
  const ids = parts.map((part) => isRecordId(bareName(part)));
  const hasItem = [...searchParams].some(([key, value]) => ITEM_KEY.test(plainName(key)) && isRecordId(value));
  const isAction = (name: string, beforeId = false, afterId = false) =>
    isPhrase(name, phrase) ||
    ((beforeId || !PAGE_TITLE.test(name)) &&
      (opening.test(name) ||
        ((beforeId || hasItem || (afterId && isShortName(name))) &&
          ACTION_ON_ITEM.test(name) &&
          !NOUN_PHRASE.test(name))));
  return (
    segments.some(
      (name, at) =>
        isAction(name, ids[at + 1], ids[at - 1] && !endsDate(segments, at - 1)) ||
        actsOnRecord(segments, ids, at, hasItem) ||
        cancelsRecord(segments, ids, at, hasItem),
    ) ||
    [...searchParams].some(([key, value]) => {
      const parts = partsOf(value);
      if (SEARCH_KEY.test(key)) return parts.some((part) => ENDS_LOGIN.test(part));
      const name = plainName(key);
      if (isPhrase(name, phrase) || start.test(name)) return true;
      if (ADDRESS.test(value)) return false;
      return (
        parts.some((part) => isAction(part)) ||
        (ACTION_KEY.test(key) && (hasWriteWord(value) || parts.some((part) => ACTION_NOUN.test(part))))
      );
    })
  );
}

export function isActionLink(url: string): boolean {
  return namesAction(url, ACTIONS) || changesCartOrAccount(url);
}

export function isChangingLink(url: string): boolean {
  return namesAction(url, CHANGES) || changesCartOrAccount(url);
}

export function isPagerLink({ text }: PageLink): boolean {
  return text !== '' && /^(next|prev|previous|more|older|newer|\d*)$/i.test(text.replace(/[\s←→‹›«»<>]/g, ''));
}

export function buildPatternTemplate(
  pattern: string,
  sampleUrl: string,
): { urlTemplate: string; params: ToolParam[] } {
  const [path, query] = splitPattern(pattern);
  const expected = path.split('/').filter(Boolean);
  const sample = new URL(sampleUrl);
  const params: ToolParam[] = [];
  let position = 0;
  const templatePath = sample.pathname.split('/').map((segment) => {
    if (!segment) return segment;
    const part = expected[position++];
    const name = part?.match(/^\{(slug\d*)\}/)?.[1];
    if (!name) return segment;
    params.push({
      name,
      type: 'string',
      description: `Value of {${name}} in the page address`,
      required: true,
      defaultValue: decodeSegment(stemOf(segment)),
      in: 'path',
    });
    return part;
  });
  for (const key of query?.split('&') ?? []) {
    params.push({
      name: key,
      type: 'string',
      description: `Value of the ${key} query parameter`,
      required: true,
      defaultValue: sample.searchParams.get(key) ?? '',
      in: 'query',
      queryParamName: key,
    });
  }
  return { urlTemplate: `${sample.origin}${templatePath.join('/')}${sample.search}`, params };
}

export function paramsForSample(pattern: string, sampleUrl: string): Record<string, string> {
  const { params } = buildPatternTemplate(pattern, sampleUrl);
  return Object.fromEntries(params.map((param) => [param.name, String(param.defaultValue)]));
}
