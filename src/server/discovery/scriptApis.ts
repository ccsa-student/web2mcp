import { APIS_PER_SOURCE, findApiTool } from '../../shared/capturedApis.js';
import { isSensitiveHeaderName } from '../../shared/headerNames.js';
import type { CapturedApiEndpoint, ScriptSearch, SiteBlueprint } from '../../shared/types.js';
import { isIdSegment } from '../growth/linkPatterns.js';
import {
  apiShape,
  coversApi,
  describePattern,
  groupApiCalls,
  isActionKey,
  isActionWord,
  isGraphqlAddress,
  isOpenSegment,
  isWriteLike,
  type ApiCall,
  type ApiPattern,
} from './apiPatterns.js';
import { isNonPrimaryApiCandidate } from './apiPromoter.js';
import { isDataName, isValueSegment } from './privateNames.js';
import { isRecordedHost } from './recordedCall.js';
import { BASE_NAME, UNKNOWN, type ScriptCall, type ScriptFindings } from './scriptReader.js';

const LIMITS = { segments: 30, names: 20, name: 40, calls: 2_000 };
const UNKNOWN_VALUE = '?';
const PLACEHOLDER = /^(\{[^{}]*\}|:[a-z_]\w*)$/i;
const FILE =
  /\.(png|jpe?g|gif|webp|avif|svg|ico|css|m?js|jsx|tsx?|map|html?|xml|txt|md|csv|pdf|zip|gz|woff2?|ttf|otf|eot|mp[34]|webm|wasm)$/i;

interface Place {
  origin: string;
  path: string;
  query: string;
  isRelative: boolean;
  isMarked: boolean;
  isOnlyBase: boolean;
  startsUnknown: boolean;
}

function isKey(segment: string, before = ''): boolean {
  return (
    (/\d/.test(segment) && isSensitiveHeaderName(before)) ||
    segment.split(/[-_.~]/).some((part) => part.length >= 24 || (part.length >= 16 && /\d/.test(part) && /[a-z]/i.test(part)))
  );
}

function isWrittenId(text: string): boolean {
  const isMixed = text.length >= 8 && (/\d[a-z]+\d[a-z]+\d/i.test(text) || /^(?=\D*\d)[\da-f]+$/i.test(text));
  return isMixed || isIdSegment(text) || isDataName(text);
}

function maskSegment(segment: string, before: string[], publicNames?: Set<string>): string | undefined {
  const [ending = ''] = /\.json$/i.exec(segment) ?? [];
  const stem = segment.slice(0, segment.length - ending.length);
  if (PLACEHOLDER.test(stem)) return UNKNOWN + ending;
  if (!/^[\w.~-]*\w[\w.~-]*$/.test(segment) || isKey(segment, before.at(-1))) return undefined;
  const isValue = publicNames ? isValueSegment(stem, before) : isWrittenId(stem);
  if (isValue) return UNKNOWN + ending;
  return !publicNames || BASE_NAME.test(segment) || publicNames.has(segment) ? segment : undefined;
}

function queryOf(text: string): string {
  const query = new URLSearchParams();
  for (const pair of text.split('&').slice(0, LIMITS.names)) {
    const [name, value = ''] = pair.split('=');
    if (name && name.length <= LIMITS.name && !name.includes('{')) query.append(name, value.includes('{') ? UNKNOWN_VALUE : value);
  }
  return query.size > 0 ? `?${query}` : '';
}

function fromPage(address: string, siteUrl: string): string {
  if (address.startsWith('//')) return new URL(siteUrl).protocol + address;
  if (/^(https?:|\/|\{)/i.test(address)) return address;
  return new URL('.', siteUrl).pathname + address.replace(/^\.\//, '');
}

function placeOf(address: string, siteUrl: string, publicNames?: Set<string>): Place | undefined {
  const [, start = '', rest = ''] =
    /^(https?:\/\/[^/?#]*|(?:\{[^{}]*\})*)(\/[^/#][^#]*)/i.exec(fromPage(address, siteUrl)) ?? [];
  const isRelative = !/^h/i.test(start);
  if (!rest || (!isRelative && (/[{}@]/.test(start) || !URL.canParse(start) || !isRecordedHost(start, siteUrl, [])))) {
    return undefined;
  }
  const [path, ...query] = rest.split('?');
  const literal = path
    .replace(/([a-z\d])(\{[^{}]*\})+$/i, '$1')
    .split('/')
    .slice(1);
  const slash = literal.at(-1) === '' ? '/' : '';
  if (slash) literal.pop();
  const segments = literal.map((segment, at) => maskSegment(segment, literal.slice(Math.max(0, at - 3), at), publicNames));
  const last = literal.at(-1) ?? '';
  if (segments.length > LIMITS.segments || segments.includes(undefined) || segments[0]?.startsWith('{') || FILE.test(last)) {
    return undefined;
  }
  return {
    origin: new URL(isRelative ? siteUrl : start).origin,
    path: `/${segments.join('/')}${slash}`,
    query: queryOf(query.join('?')),
    isRelative,
    isMarked: literal.some((segment) => BASE_NAME.test(segment)) || /\.json$/i.test(last),
    isOnlyBase: BASE_NAME.test(last) && query.length === 0,
    startsUnknown: start.startsWith('{'),
  };
}

interface KnownSite {
  url: string;
  capturedApis?: ApiCall[];
}

function baseOf(bases: string[], paths: Set<string>, { url, capturedApis = [] }: KnownSite): string | undefined {
  const stated = new Set(
    bases.flatMap((base) => {
      const place = placeOf(`${base.replace(/\/$/, '')}/x`, url);
      return place && !place.path.includes('{') ? (place.origin + place.path).slice(0, -2) : [];
    }),
  );
  if (stated.size === 1) return [...stated][0];
  const shapes = new Set([...paths].map((path) => apiShape(new URL(url).origin + path).slice(new URL(url).origin.length)));
  const matches = new Map<string, Set<string>>();
  for (const api of capturedApis) {
    if (!URL.canParse(api.url) || !isRecordedHost(api.url, url, [])) continue;
    const { origin } = new URL(api.url);
    const segments = apiShape(api.url).slice(origin.length).split('/');
    for (let at = 1; at < Math.min(segments.length, LIMITS.segments); at++) {
      const path = `/${segments.slice(at).join('/')}`;
      const base = origin + segments.slice(0, at).join('/');
      if (shapes.has(path)) matches.set(base, (matches.get(base) ?? new Set()).add(path));
    }
  }
  const [best] = [...matches].sort(([, a], [, b]) => b.size - a.size);
  return best && best[1].size >= 2 ? best[0] : undefined;
}

export function knownApis(known: ApiCall[]): (api: ApiCall) => boolean {
  const byShape = new Map<string, ApiCall[]>();
  const keyOf = ({ method, url }: ApiCall) => `${method} ${apiShape(url, isOpenSegment)}`;
  for (const api of known) {
    if (URL.canParse(api.url)) byShape.set(keyOf(api), [...(byShape.get(keyOf(api)) ?? []), api]);
  }
  return (api) => (byShape.get(keyOf(api)) ?? []).some((other) => coversApi(other, api));
}

interface PlacedCall extends ApiCall {
  isReadable: boolean;
  isGuessed: boolean;
  score: number;
}

function isReadable({ method, url }: ApiCall): boolean {
  const isUnclear = [...new URL(url).searchParams].some(([key, value]) => isActionKey(key) && !isActionWord(value));
  return method === 'GET' && !isUnclear && !isGraphqlAddress(url) && !isWriteLike(url);
}

function isElsewhere(base: string, siteUrl: string): boolean {
  const url = fromPage(base, siteUrl);
  return /^http/i.test(url) && (!URL.canParse(url) || !isRecordedHost(url, siteUrl, []));
}

function placesOf(findings: ScriptFindings[], { url: siteUrl, capturedApis = [] }: KnownSite): (Place & ScriptCall)[] {
  const publicAddresses = findings.flatMap(({ calls, isPrivate }) => (isPrivate ? [] : calls.map(({ address }) => address)));
  const publicNames = new Set(
    [...publicAddresses, ...capturedApis.map(({ url }) => url)].flatMap((address) => address.split('?')[0].split('/')),
  );
  const all = findings.flatMap(({ calls, bases, isPrivate }) => {
    const foreign = bases.filter((base) => isElsewhere(base, siteUrl)).length;
    return calls.map((call) => {
      const mayBeForeign = foreign > 0 && ['verb', 'options'].includes(call.kind);
      return { call, isPrivate, mayBeForeign, isForeign: mayBeForeign && foreign === bases.length };
    });
  });
  return [...all.filter(({ call }) => call.request), ...all.filter(({ call }) => !call.request)]
    .slice(0, LIMITS.calls)
    .flatMap(({ call, isPrivate, mayBeForeign, isForeign }) => {
      const place = placeOf(call.address, siteUrl, isPrivate ? publicNames : undefined);
      const isUnclear = place?.isRelative && (isForeign || (mayBeForeign && !place.isMarked));
      return place && !isUnclear ? { ...place, ...call } : [];
    });
}

function patternsOf(findings: ScriptFindings[], site: KnownSite): { patterns: ApiPattern<PlacedCall>[]; unused: number } {
  const all = placesOf(findings, site);
  const places = all.filter(({ isMarked, isOnlyBase, request, startsUnknown }) =>
    isMarked ? !isOnlyBase : request && !startsUnknown,
  );
  const wrapped = all.filter(({ isOnlyBase, request, address }) => isOnlyBase && request && address.endsWith(UNKNOWN));
  const unmarked = places.filter(({ isMarked, isRelative }) => !isMarked && isRelative);
  const base = baseOf(
    [...findings.flatMap(({ bases }) => bases), ...wrapped.map(({ origin, path }) => origin + path)],
    new Set(unmarked.map(({ path }) => path)),
    site,
  );
  const calls = places.map(({ origin, path, query, method, request, isMarked, isRelative, startsUnknown }): PlacedCall => {
    const hasBase = !isMarked && isRelative && base !== undefined;
    const url = (hasBase ? base : origin) + path + query;
    const call = { method: method ?? 'GET', url };
    return {
      ...call,
      isReadable: isReadable(call),
      isGuessed: !method,
      score:
        (request ? 4 : 0) +
        (isMarked || hasBase ? 3 : 0) +
        (method === 'GET' ? 1 : 0) -
        (startsUnknown ? 1 : 0) -
        (path.includes('{') ? 1 : 0),
    };
  });
  const [readable, others] = [true, false].map((isWanted) =>
    groupApiCalls(calls.filter((call) => call.isReadable === isWanted), [], isOpenSegment),
  );
  return { patterns: readable, unused: others.length };
}

function describe(pattern: ApiPattern<PlacedCall>): CapturedApiEndpoint {
  return {
    ...describePattern(pattern),
    statusCode: 0,
    contentType: 'application/json',
    source: 'script',
    ...(/\{id\d*\}\/?$/.test(pattern.url.split('?')[0]) ? { itemsJsonPath: '$' } : {}),
    ...(pattern.calls.every(({ isGuessed }) => isGuessed) ? { methodGuessed: true } : {}),
  };
}

export function suggestApis(
  findings: ScriptFindings[],
  site: KnownSite,
  room = Infinity,
): { apis: CapturedApiEndpoint[]; unused: number; left: number } {
  const { patterns, unused } = patternsOf(findings, site);
  const isKnown = knownApis(site.capturedApis ?? []);
  const scoreOf = (pattern: ApiPattern<PlacedCall>) =>
    pattern.calls.reduce((score, call) => Math.max(score, call.score), -Infinity) - (isNonPrimaryApiCandidate(pattern) ? 3 : 0);
  const ranked = patterns
    .filter((pattern) => !isKnown(pattern))
    .map((pattern) => ({ pattern, score: scoreOf(pattern) }))
    .sort((a, b) => b.score - a.score || a.pattern.url.length - b.pattern.url.length);
  const apis = ranked.slice(0, Math.max(0, room)).map(({ pattern }) => describe(pattern));
  return { apis, unused, left: ranked.length - apis.length };
}

function isReplaceable(site: SiteBlueprint, api: CapturedApiEndpoint): boolean {
  return api.source === 'script' && !api.dismissed && !findApiTool(site, api);
}

export function dropScriptRepeats(site: SiteBlueprint, found: CapturedApiEndpoint[]): CapturedApiEndpoint[] {
  const isFound = knownApis(found);
  return (site.capturedApis ?? []).filter((api) => !isReplaceable(site, api) || !isFound(api));
}

export function addScriptApis(
  site: SiteBlueprint,
  findings: ScriptFindings[],
  search: Omit<ScriptSearch, 'unusedApis' | 'apisCut'>,
): SiteBlueprint {
  const kept = (site.capturedApis ?? []).filter((api) => !isReplaceable(site, api));
  const tools = site.tools
    .filter(({ sourceMode }) => sourceMode === 'json_api')
    .map(({ method, urlTemplate }) => ({ method, url: urlTemplate }));
  const room = APIS_PER_SOURCE - kept.filter(({ source, dismissed }) => source === 'script' && !dismissed).length;
  const { apis, unused, left } = suggestApis(findings, { url: site.url, capturedApis: [...kept, ...tools] }, room);
  return {
    ...site,
    capturedApis: [...kept, ...apis],
    scripts: { ...search, unusedApis: unused + left, ...(left > 0 ? { apisCut: true } : {}) },
  };
}
