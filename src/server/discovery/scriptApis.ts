import { APIS_PER_SOURCE, findApiTool } from '../../shared/capturedApis.js';
import type { CapturedApiEndpoint, ScriptSearch, SiteBlueprint } from '../../shared/types.js';
import { isSensitiveHeaderName } from '../store/secretCrypto.js';
import {
  apiShape,
  coversApi,
  describePattern,
  groupApiCalls,
  isActionKey,
  isActionWord,
  isGraphqlAddress,
  isWriteLike,
  type ApiCall,
} from './apiPatterns.js';
import { isNonPrimaryApiCandidate } from './apiPromoter.js';
import { isValueSegment } from './privateNames.js';
import { isRecordedHost } from './recordedCall.js';
import { scanScript, type Token } from './scriptScanner.js';

export interface ScriptCall {
  address: string;
  method?: string;
  request: boolean;
  bare: boolean;
}

export interface ScriptFindings {
  calls: ScriptCall[];
  imports: string[];
  bases: string[];
}

const LIMITS = {
  lookAhead: 200,
  steps: 3_000_000,
  address: 300,
  segments: 30,
  names: 20,
  name: 40,
  calls: 5_000,
  imports: 200,
  bases: 20,
  allCalls: 5_000,
};
const UNKNOWN = '{x}';
const UNKNOWN_VALUE = '?';
const VERBS = new Map([
  ['get', 'GET'],
  ['getjson', 'GET'],
  ['post', 'POST'],
  ['put', 'PUT'],
  ['patch', 'PATCH'],
  ['delete', 'DELETE'],
  ['head', 'HEAD'],
]);
const METHOD = /^(get|head|post|put|patch|delete|options)$/i;
const ADDRESS = /^(https?:\/|(\{x\})*)\/[^\s"'`<>\\]+$/i;
const IMPORT = /^(\.{0,2}\/|https?:\/\/)[^\s"'`<>\\]+\.m?js$/i;
const PLACEHOLDER = /^(\{[^{}]*\}|:[a-z_]\w*)$/i;
const MARK = /^(apis?|rest|ajax|rpc|wp-json|v\d{1,2})$/i;
const FILE =
  /\.(png|jpe?g|gif|webp|avif|svg|ico|css|m?js|jsx|tsx?|map|html?|xml|txt|md|csv|pdf|zip|gz|woff2?|ttf|otf|eot|mp[34]|webm|wasm)$/i;

function constantsOf(tokens: Token[]): Map<string, string | undefined> {
  const constants = new Map<string, string | undefined>();
  for (let at = 2; at < tokens.length; at++) {
    const [name, sign, value, next] = [tokens[at - 2], tokens[at - 1], tokens[at], tokens[at + 1]];
    const isGiven = value.kind === 'string' && name.kind === 'name' && sign.kind === 'mark' && '=:'.includes(sign.text);
    const isWhole = next?.kind !== 'mark' || !'+.'.includes(next.text);
    if (!isGiven || !isWhole || name.text.length < 3) continue;
    const isSame = !constants.has(name.text) || constants.get(name.text) === value.text;
    constants.set(name.text, isSame ? value.text : undefined);
  }
  return constants;
}

export function readScript(source: string): ScriptFindings {
  const tokens = scanScript(source);
  const constants = constantsOf(tokens);
  const calls = new Map<string, ScriptCall>();
  const imports = new Set<string>();
  const bases = new Set<string>();
  const used = new Uint8Array(tokens.length);
  let steps = 0;

  const isMark = (at: number, marks: string) => tokens[at]?.kind === 'mark' && marks.includes(tokens[at].text);
  const isConcat = (at: number) => isMark(at, '.') && tokens[at + 1]?.text === 'concat' && isMark(at + 2, '(');

  function endOfPart(from: number, stops: string): number {
    const limit = Math.min(tokens.length, from + LIMITS.lookAhead);
    let depth = 0;
    let at = from;
    for (; at < limit; at++) {
      steps += 1;
      if (depth === 0 && (isMark(at, stops) || isConcat(at))) break;
      if (isMark(at, '([{')) depth += 1;
      else if (isMark(at, ')]}')) depth -= 1;
    }
    return at;
  }

  function readAddress(from: number): { text: string; end: number; strings: number[] } | undefined {
    const strings: number[] = [];
    let text = '';
    let at = from;
    const add = (from: number, to: number) => {
      const isWrapped = isMark(from, '(') && isMark(to - 1, ')') && to - from > 2;
      const [start, end] = isWrapped ? [from + 1, to - 1] : [from, to];
      const last = tokens[end - 1];
      const isString = end - start === 1 && last.kind === 'string';
      if (isString) strings.push(start);
      text += isString ? last.text : ((last.kind === 'name' && constants.get(last.text)) || UNKNOWN);
    };
    while (at < from + LIMITS.lookAhead && text.length <= LIMITS.address) {
      steps += 1;
      const end = tokens[at]?.kind === 'string' ? at + 1 : endOfPart(at, '+,;:?=<>&|)]}');
      if (end === at) return undefined;
      add(at, end);
      at = end;
      while (isConcat(at) && at < from + LIMITS.lookAhead) {
        at += 2;
        do {
          const stop = endOfPart(at + 1, ',)');
          if (stop > at + 1) add(at + 1, stop);
          at = stop;
        } while (isMark(at, ',') && at < from + LIMITS.lookAhead);
        at += 1;
      }
      const isDone = !isMark(at, '+') || isMark(at + 1, '+');
      if (!isDone) {
        at += 1;
        continue;
      }
      const isAddress = strings.length > 0 && !isMark(at, '?=<>&|') && text.length <= LIMITS.address && ADDRESS.test(text);
      return isAddress ? { text, end: at, strings } : undefined;
    }
    return undefined;
  }

  function methodIn(opening: number): string | undefined {
    const limit = Math.min(tokens.length, opening + LIMITS.lookAhead);
    let depth = 0;
    let hasMore = false;
    for (let at = opening; at < limit; at++) {
      steps += 1;
      if (isMark(at, '([{')) depth += 1;
      else if (isMark(at, ')]}') && --depth === 0) return hasMore ? undefined : '';
      if (depth !== 1 || !isMark(at, '{,')) continue;
      hasMore ||= isMark(at + 1, '.');
      const name = tokens[at + 1]?.text;
      const value = tokens[at + 3];
      const isStated = isMark(at + 2, ':') && value?.kind === 'string' && METHOD.test(value.text);
      if (isStated && (name === 'method' || name === 'type')) return value.text.toUpperCase();
      if (name === 'method') return undefined;
    }
    return undefined;
  }

  function openingBefore(from: number): number {
    let depth = 0;
    for (let at = from - 1; at >= Math.max(0, from - LIMITS.lookAhead); at--) {
      steps += 1;
      if (isMark(at, ')]}')) depth += 1;
      else if (isMark(at, '([{') && depth-- === 0) return at;
    }
    return tokens.length;
  }

  function add(address: { text: string; strings: number[] }, method: string | undefined, request: boolean, bare = false): void {
    for (const at of address.strings) used[at] = 1;
    const call = { address: address.text, method, request, bare };
    if (calls.size < LIMITS.calls) calls.set(`${method} ${request} ${bare} ${address.text}`, call);
  }

  function readCall(opening: number): void {
    const nameAt = isMark(opening - 1, ')') ? opening - 2 : opening - 1;
    const address = tokens[nameAt]?.kind === 'name' ? readAddress(opening + 1) : undefined;
    if (!address) return;
    const name = tokens[nameAt].text;
    const verb = isMark(nameAt - 1, '.') ? VERBS.get(name.toLowerCase()) : undefined;
    if (verb) {
      add(address, verb, true);
      return;
    }
    const method = !isMark(address.end, ',') ? '' : isMark(address.end + 1, '{') ? methodIn(address.end + 1) : undefined;
    if (name === 'fetch') add(address, method === '' ? 'GET' : method, true);
    else add(address, method || undefined, Boolean(method));
  }

  for (let at = 0; at < tokens.length; at++) {
    const { kind, text } = tokens[at];
    const isGiven = isMark(at + 1, ':=') && tokens[at + 2]?.kind === 'string' && !isMark(at + 3, '+.');
    if (/^baseurl$/i.test(text) && isGiven && bases.size < LIMITS.bases) bases.add(tokens[at + 2].text);
    if (kind === 'string' && text.length <= LIMITS.address && IMPORT.test(text) && imports.size < LIMITS.imports) imports.add(text);
    if (steps >= LIMITS.steps) continue;
    if (isMark(at, '(')) {
      readCall(at);
    } else if (kind === 'string' && METHOD.test(text) && isMark(at + 1, ',')) {
      const address = readAddress(at + 2);
      if (address) add(address, text.toUpperCase(), true);
    } else if (text === 'url' && isMark(at + 1, ':')) {
      const address = readAddress(at + 2);
      const method = address && methodIn(openingBefore(at));
      if (address) add(address, method || undefined, Boolean(method));
    }
  }
  for (let at = 0; at < tokens.length && steps < LIMITS.steps; at++) {
    const { kind, text } = tokens[at];
    const canStart = text === '' ? isMark(at + 1, '+') || isConcat(at + 1) : /^(\/|https?:)/i.test(text);
    if (kind !== 'string' || used[at] || !canStart) continue;
    const address = readAddress(at);
    if (address) add({ ...address, text: (isMark(at - 1, '+') ? UNKNOWN : '') + address.text }, undefined, false, true);
  }
  return { calls: [...calls.values()], imports: [...imports], bases: [...bases] };
}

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

function maskSegment(segment: string, before: string[]): string | undefined {
  const [ending = ''] = /\.json$/i.exec(segment) ?? [];
  const stem = segment.slice(0, segment.length - ending.length);
  if (PLACEHOLDER.test(stem)) return UNKNOWN + ending;
  if (!/^[\w.~-]*\w[\w.~-]*$/.test(segment) || isKey(segment, before.at(-1))) return undefined;
  return isValueSegment(stem, before) ? UNKNOWN + ending : segment;
}

function queryOf(text: string): string {
  const query = new URLSearchParams();
  for (const pair of text.split('&').slice(0, LIMITS.names)) {
    const [name, value = ''] = pair.split('=');
    if (name && name.length <= LIMITS.name && !name.includes('{')) query.append(name, value.includes('{') ? UNKNOWN_VALUE : value);
  }
  return query.size > 0 ? `?${query}` : '';
}

function placeOf(address: string, siteUrl: string): Place | undefined {
  const [, start = '', rest = ''] = /^(https?:\/\/[^/?#]*|(?:\{[^{}]*\})*)(\/[^/#][^#]*)/i.exec(address) ?? [];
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
  const segments = literal.map((segment, at) => maskSegment(segment, literal.slice(Math.max(0, at - 3), at)));
  const last = literal.at(-1) ?? '';
  if (segments.length > LIMITS.segments || segments.includes(undefined) || segments[0]?.startsWith('{') || FILE.test(last)) {
    return undefined;
  }
  return {
    origin: new URL(isRelative ? siteUrl : start).origin,
    path: `/${segments.join('/')}${slash}`,
    query: queryOf(query.join('?')),
    isRelative,
    isMarked: literal.some((segment) => MARK.test(segment)) || /\.json$/i.test(last),
    isOnlyBase: MARK.test(last),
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
  const keyOf = ({ method, url }: ApiCall) => `${method} ${apiShape(url)}`;
  for (const api of known) {
    if (URL.canParse(api.url)) byShape.set(keyOf(api), [...(byShape.get(keyOf(api)) ?? []), api]);
  }
  return (api) => (byShape.get(keyOf(api)) ?? []).some((other) => coversApi(other, api));
}

interface ScoredCall extends ApiCall {
  isGuessed: boolean;
  score: number;
}

function isReadable({ method, url }: ApiCall): boolean {
  const isUnclear = [...new URL(url).searchParams].some(([key, value]) => isActionKey(key) && !isActionWord(value));
  return method === 'GET' && !isUnclear && !isGraphqlAddress(url) && !isWriteLike(url);
}

export function suggestApis(
  findings: ScriptFindings[],
  site: KnownSite,
): { apis: CapturedApiEndpoint[]; unused: number } {
  const all = findings.flatMap(({ calls }) => calls);
  const places = [...all.filter(({ request }) => request), ...all.filter(({ request }) => !request)]
    .slice(0, LIMITS.allCalls)
    .flatMap((call) => {
      const place = placeOf(call.address, site.url);
      const isKept = place?.isMarked ? call.request || !place.isOnlyBase : call.request && !place?.startsUnknown;
      return place && isKept ? { ...place, ...call } : [];
    });
  const unmarked = places.filter(({ isMarked, isRelative }) => !isMarked && isRelative);
  const base = baseOf(
    findings.flatMap(({ bases }) => bases),
    new Set(unmarked.map(({ path }) => path)),
    site,
  );
  const calls = places.map(({ origin, path, query, method, request, isMarked, isRelative, startsUnknown }): ScoredCall => {
    const hasBase = !isMarked && isRelative && base !== undefined;
    return {
      method: method ?? 'GET',
      url: (hasBase ? base : origin) + path + query,
      isGuessed: !method,
      score:
        (request ? 4 : 0) +
        (isMarked || hasBase ? 3 : 0) +
        (method === 'GET' ? 1 : 0) -
        (startsUnknown ? 1 : 0) -
        (path.includes('{') ? 1 : 0),
    };
  });
  const isKnown = knownApis(site.capturedApis ?? []);
  const apis = groupApiCalls(calls.filter(isReadable))
    .map((pattern) => {
      const described = describePattern(pattern);
      const api: CapturedApiEndpoint = {
        ...described,
        statusCode: 0,
        contentType: 'application/json',
        source: 'script',
        ...(/\{id\d*\}\/?$/.test(pattern.url.split('?')[0]) ? { itemsJsonPath: '$' } : {}),
        ...(pattern.calls.every(({ isGuessed }) => isGuessed) ? { methodGuessed: true } : {}),
      };
      const best = pattern.calls.reduce((score, call) => Math.max(score, call.score), -Infinity);
      return { api, score: best - (isNonPrimaryApiCandidate(api) ? 3 : 0) };
    })
    .filter(({ api }) => !isKnown(api))
    .sort((a, b) => b.score - a.score || a.api.url.length - b.api.url.length)
    .map(({ api }) => api);
  return { apis, unused: groupApiCalls(calls.filter((call) => !isReadable(call))).length };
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
  const { apis, unused } = suggestApis(findings, { url: site.url, capturedApis: [...kept, ...tools] });
  const room = APIS_PER_SOURCE - kept.filter(({ source, dismissed }) => source === 'script' && !dismissed).length;
  const added = apis.slice(0, Math.max(0, room));
  const left = apis.length - added.length;
  return {
    ...site,
    capturedApis: [...kept, ...added],
    scripts: { ...search, unusedApis: unused + left, ...(left > 0 ? { apisCut: true } : {}) },
  };
}
