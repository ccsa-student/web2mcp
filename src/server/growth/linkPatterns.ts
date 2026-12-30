import type { CheerioAPI } from 'cheerio';
import type { ToolParam } from '../../shared/types.js';

export interface PageLink {
  url: string;
  text: string;
}

const TRACKING_KEY = /^(utm_.*|fbclid|gclid|ref)$/i;
const ASSET = /\.(png|jpe?g|gif|webp|svg|ico|css|m?js|json|xml|rss|atom|txt|csv|pdf|zip|gz|tar|exe|dmg|mp3|mp4|webm|woff2?|ttf|eot)$/i;
const EXTENSION = /\.[a-z][a-z\d]{0,4}$/i;
const ID = /^(\d+|.*[-_]\d+|[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12})$/i;
const ACTION_WORD =
  '(vote|log[-_]?out|log[-_]?in|sign[-_]?out|sign[-_]?in|sign[-_]?up|register|delete|remove|unsubscribe|cart|basket|check[-_]?out|flag|hide|fave|submit|reply)';
const ACTION_SEGMENT = new RegExp(`^${ACTION_WORD}([-_].*)?$`, 'i');
const ACTION_QUERY = new RegExp(`^${ACTION_WORD}$`, 'i');
const SIBLINGS_TO_COLLAPSE = 5;

interface Address {
  segments: string[];
  keys: string[];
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
  if (/^page-\d+(\.html)?$/i.test(last)) segments.pop();
  else if (/^\d+$/.test(last) && segments.at(-2) === 'page') segments.splice(-2);
  const keys = [...new Set(url.searchParams.keys())].filter(
    (key) => !((key === 'page' || key === 'p') && /^\d+$/.test(url.searchParams.get(key) ?? '')),
  );
  return { segments, keys };
}

function extensionOf(segment: string): string {
  return EXTENSION.exec(segment)?.[0] ?? '';
}

function stemOf(segment: string): string {
  return segment.slice(0, segment.length - extensionOf(segment).length);
}

function formatPattern({ segments, keys }: Address, isPlaceholder: (position: number) => boolean): string {
  let count = 0;
  const path = segments.map((segment, position) => {
    if (!ID.test(stemOf(segment)) && !isPlaceholder(position)) return segment;
    count += 1;
    return `{slug${count > 1 ? count : ''}}${extensionOf(segment)}`;
  });
  const query = keys.length > 0 ? `?${keys.join('&')}` : '';
  return `/${path.join('/')}${query}`;
}

export function patternOf(url: string): string {
  return formatPattern(addressOf(url), () => false);
}

export function matchesPattern(pattern: string, url: string): boolean {
  const [path, query = ''] = pattern.split('?');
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
  const families = new Map<string, { url: string; address: Address }[]>();
  for (const url of urls) {
    const address = addressOf(url);
    const { segments, keys } = address;
    const family = JSON.stringify([segments.length, extensionOf(segments.at(-1) ?? ''), keys, segments[0]]);
    families.set(family, [...(families.get(family) ?? []), { url, address }]);
  }

  const groups = new Map<string, string[]>();
  for (const members of families.values()) {
    const collapsed = members[0].address.segments.map(
      (_, position) =>
        position > 0 &&
        new Set(members.map((member) => member.address.segments[position])).size >= SIBLINGS_TO_COLLAPSE,
    );
    for (const { url, address } of members) {
      const pattern = formatPattern(address, (position) => collapsed[position]);
      groups.set(pattern, [...(groups.get(pattern) ?? []), url]);
    }
  }
  return groups;
}

export function collectPageLinks($: CheerioAPI, pageUrl: string): PageLink[] {
  const { origin } = new URL(pageUrl);
  const links = new Map<string, PageLink>();
  $('a[href]').each((_, element) => {
    const anchor = $(element);
    try {
      const url = new URL(anchor.attr('href')!, new URL($('base').attr('href') ?? '', pageUrl));
      decodeURIComponent(url.href);
      if (url.origin !== origin || !/^https?:$/.test(url.protocol) || ASSET.test(url.pathname)) return;
      const key = canonicalUrl(url.href);
      if (links.has(key)) return;
      const rel = anchor.attr('rel')?.split(/\s+/).find((value) => value === 'next' || value === 'prev');
      links.set(key, { url: url.href, text: rel ?? anchor.text().trim() });
    } catch {
      return;
    }
  });
  return [...links.values()];
}

export function isActionLink(url: string): boolean {
  const { pathname, searchParams } = new URL(url);
  return (
    pathname.split('/').some((segment) => ACTION_SEGMENT.test(stemOf(segment))) ||
    [...searchParams].flat().some((part) => ACTION_QUERY.test(part))
  );
}

export function isPagerLink({ text }: PageLink): boolean {
  return text !== '' && /^(next|prev|previous|more|older|newer|\d*)$/i.test(text.replace(/[\s←→‹›«»<>]/g, ''));
}

export function buildPatternTemplate(
  pattern: string,
  sampleUrl: string,
): { urlTemplate: string; params: ToolParam[] } {
  const [path, query] = pattern.split('?');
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
      defaultValue: decodeURIComponent(stemOf(segment)),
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
