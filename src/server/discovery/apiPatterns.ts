import { unescape } from 'node:querystring';
import { APIS_PER_SOURCE, findApiTool } from '../../shared/capturedApis.js';
import type { CapturedApiEndpoint, SiteBlueprint, ToolParam, ToolSpec } from '../../shared/types.js';
import { isActionLink, isBareAction } from '../growth/linkPatterns.js';
import { toSnakeCaseIdentifier } from './apiPromoter.js';
import {
  isHarmless,
  isHarmlessId,
  isIgnoredName,
  isPagingName,
  isPlainName,
  isSecretName,
  isValueSegment,
  wordsOf,
} from './privateNames.js';

export interface ApiCall {
  method: string;
  url: string;
  operation?: string;
  shape?: string;
  isList?: boolean;
}

export interface ApiPattern<T extends ApiCall = ApiCall> {
  method: string;
  url: string;
  operation?: string;
  calls: T[];
}

export const PATTERN_LIMITS = { names: 100, params: 20, leftOut: 10 };
const ALIKE_TO_MERGE = 3;

const PLAIN_PARAM_WORDS = 'set start stop run like mark'.split(' ');
const NOUNS = [
  ...PLAIN_PARAM_WORDS,
  ...(
    'import archive transfer upload purchase refund trigger invite block lock release charge patch merge deposit ' +
    'reserve close move claim complete trash'
  ).split(' '),
];
const READ_WORDS = 'get list find search read fetch show count view describe'.split(' ');
const WRITE_WORDS = new Set([
  ...NOUNS,
  ...(
    'add create update edit save insert modify replace rename delete remove cancel clear destroy wipe purge erase drop ' +
    'empty truncate terminate flush restore undo rollback send submit publish unpublish buy pay redeem ' +
    'withdraw subscribe unsubscribe follow unfollow unlike enable disable activate deactivate reset revoke ' +
    'approve reject accept decline confirm restart execute toggle increment assign ' +
    'unassign ban unban unblock unlock suspend disconnect kill shut shutdown reboot rotate generate regenerate deploy ' +
    'uninstall logout pause resume reopen install grant deny migrate expire invalidate dismiss void write overwrite ' +
    'apply put'
  ).split(' '),
]);
const JOINED_VERB = /^(delete|remove|reset|create|update|clear|empty|send)(.+)$|(delete|remove|reset|create|update|clear|empty|send)$/;
const WORD_ENDING =
  /^(s|rs?|ers?|ed|ing|ly|ances?|d(at|by|on|after|before|since)?|(date|time|timestamp)s?)$/;
const NOT_JOINED = /^((thermo)?nuclear|unclear|preset)$/;
const ACTION_KEY = /^_*(action|act|do|op|operation|cmd|command|method|task|func|function)s?_*$/i;
const SEARCH_KEY = /^(q|query|search)$/i;
const READING_VERBS = 'search find query filter browse lookup suggest autocomplete'.split(' ');
const KEPT_WORDS = new Set(
  ('saved stored recent last my personal shared custom named default favorite favourite new history alert alerts preset ' +
    'presets log logs subscription subscriptions').split(' '),
);
const KIND_KEY = /^(event|type|kind)([-_]?(type|name))?$/i;
const GRAPHQL_SEGMENT = /^(graphql|gql)$/i;
const GRAPHQL_KEY = /^(operationName|extensions|variables|persistedQuery)$/i;
const STORED_QUERY_KEY = /^(doc|document|query)_?id$/i;

function isWriteWord(word: string): boolean {
  if (WRITE_WORDS.has(word)) return true;
  const joined = JOINED_VERB.exec(word);
  return joined !== null && !NOT_JOINED.test(word) && !WORD_ENDING.test(joined[2] ?? '');
}

export function hasWriteWord(text: string): boolean {
  const words = wordsOf(text);
  const readAt = words.includes('and') ? -1 : words.findIndex((word) => READ_WORDS.includes(word));
  const isNoun = (word: string, at: number) => NOUNS.includes(word) && readAt >= 0 && readAt < at;
  return words.some((word, at) => isWriteWord(word) && !isNoun(word, at));
}

export function isPlainRead(name: string): boolean {
  return wordsOf(name).some((word) => READ_WORDS.includes(word)) && !hasWriteWord(name);
}

export function startsWithWriteVerb(text: string, isKnownRead: boolean): boolean {
  const [first = ''] = wordsOf(text);
  return [first, first.replace(/s$/, ''), first.replace(/es$/, '')].some(
    (word) => isWriteWord(word) && !(isKnownRead && NOUNS.includes(word)),
  );
}

export function isActionKey(key: string): boolean {
  return ACTION_KEY.test(key);
}

export function isWriteParam(key: string, value = ''): boolean {
  if (SEARCH_KEY.test(key)) return /\bmutation\b/i.test(value) && value.includes('{');
  if (isActionKey(key)) return hasWriteWord(value);
  return wordsOf(`${key} ${value}`).some((word) => isWriteWord(word) && !PLAIN_PARAM_WORDS.includes(word));
}

function onlyWord(value: string): string {
  return /^\W*([a-z_]+)(?:\W*$|[./;?#&=:])/i.exec(unescape(value))?.[1] ?? '';
}

export function isWriteCall({ sourceMode, urlTemplate, params }: ToolSpec, values: Record<string, unknown>): boolean {
  if (sourceMode !== 'json_api') return false;
  const segments = urlTemplate.split(/[/?#]/).map((segment) => splitEnding(segment)[0]);
  return params.some(({ name, in: place, queryParamName: key = name, defaultValue = '' }) => {
    const value = String(values[name] ?? '');
    if (value === '' || value === String(defaultValue)) return false;
    if (place === 'path') {
      return segments.includes(`{${name}}`) && hasWriteWord(onlyWord(value)) && !hasWriteWord(String(defaultValue));
    }
    if (place !== 'query') return false;
    if (SEARCH_KEY.test(key)) return isWriteParam(key, value);
    return isActionKey(key) && (hasWriteWord(value) || /^\d+$/.test(String(defaultValue)));
  });
}

function wordsInAddress(text: string): string[] {
  const parts = unescape(unescape(text)).toLowerCase().split(/[/\\?&=;#]/);
  return parts.map((part) => part.trim().replace(/\.\w*$/, ''));
}

export function isActionCall({ sourceMode, kind, urlTemplate, params }: ToolSpec, url: string): boolean {
  if (sourceMode === 'json_api' || kind === 'action' || !URL.canParse(url)) return false;
  const defaults = params.map(({ defaultValue = '' }) => defaultValue);
  const known = wordsInAddress([urlTemplate.replace(/^\w+:\/\/[^/?#]*/, ''), ...defaults].join('/'));
  const { pathname, hash, searchParams } = new URL(url);
  const segments = unescape(unescape(pathname + hash)).split(/[/\\]/).map((part) => wordsInAddress(part)[0]).filter(Boolean);
  const isAction = (word: string, at: number) =>
    isBareAction(word) || (WRITE_WORDS.has(word) && (at === segments.length - 1 || !NOUNS.includes(word)));
  return (
    segments.some((word, at) => isAction(word, at) && !known.includes(word)) ||
    [...searchParams].some(([key, value]) => {
      const [word] = wordsInAddress(value);
      return isActionKey(key) && (isBareAction(word) || hasWriteWord(value)) && !known.includes(word);
    })
  );
}

export function isWriteLike(url: string, readTemplate?: string): boolean {
  const { origin, pathname, searchParams } = new URL(url);
  const query = [...searchParams];
  const segments = pathname.split('/').filter(Boolean).map((part) => unescape(part).replace(/\{[^{}]*\}/g, ' '));
  const last = wordsOf(segments.at(-1) ?? '').filter(isWriteWord);
  const lastPart = readTemplate?.split(/[?#]/)[0].split('/').filter(Boolean).at(-1);
  if (lastPart && !lastPart.includes('{') && last.every((word) => NOUNS.includes(word))) segments.pop();
  const checked = new URLSearchParams(query.filter(([key]) => !SEARCH_KEY.test(key)));
  return (
    isActionLink(`${origin}${pathname}?${checked}`) ||
    segments.some(hasWriteWord) ||
    query.some(([key, value]) => isWriteParam(key, value))
  );
}

const STRING_OR_COMMENT = /"""(?:\\"""|[^])*?"""|("""[^]*)|"(?:\\.|[^"\\\n\r])*"|("[^\n\r]*)|#[^\n\r]*/g;

const HARMLESS_IN_ARGUMENTS = /\$\w+\s*:\s*[\w[\]!\s]+|\b\w+\s*:|[$@]\w+|\b(true|false|null)\b|[\s,:=!{}[\]]/g;

export function withoutComments(document: string): string {
  return document.replace(STRING_OR_COMMENT, (part) => (part.startsWith('#') ? ' ' : part)).trim();
}

export function hasWrittenValue(document: string): boolean {
  const inBrackets = document.match(/\([^()]*/g) ?? [];
  return document.includes('"') || inBrackets.some((part) => part.slice(1).replace(HARMLESS_IN_ARGUMENTS, '') !== '');
}

const FRAGMENT_OF_AN_ITEM = /\bfragment\s+\w+\s+on\s+(?!\w*query)[^{}]{0,200}\{(?:[^{}]|\{\})*\}/gi;
const NOT_A_FIELD = /\([^()]*\)|\b\w+\s*:|\.{3}\s*(on\s)?\s*\w*|@\w+/g;

function asksForChange(name: string): boolean {
  const [first = '', ...rest] = wordsOf(name);
  return isWriteWord(first) && (rest.length > 0 || !NOUNS.includes(first));
}

export function isReadOnlyQuery(document: string): boolean {
  const text = document.replace(STRING_OR_COMMENT, ' $1$2');
  let depth = 0;
  let outside = '';
  let top = '';
  for (const char of text) {
    if (char === '}') depth -= 1;
    if (depth < 0) return false;
    if (depth === 0) outside += char;
    if (depth <= 1) top += char;
    if (char === '{') depth += 1;
  }
  return (
    depth === 0 &&
    !text.includes('"') &&
    /^(query\b|fragment\b|\{)/.test(outside.trim()) &&
    !/\b(mutation|subscription)\b/.test(outside) &&
    !(top.replace(FRAGMENT_OF_AN_ITEM, ' ').replace(NOT_A_FIELD, ' ').match(/\w+/g) ?? []).some(asksForChange)
  );
}

export function graphqlBodiesOf(body = ''): Record<string, unknown>[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return [];
  }
  return [parsed].flat().filter((entry): entry is Record<string, unknown> => {
    if (typeof entry !== 'object' || entry === null) return false;
    return 'query' in entry && typeof entry.query === 'string'
      ? entry.query.includes('{')
      : 'operationName' in entry || 'extensions' in entry;
  });
}

export function isGraphqlAddress(url: string): boolean {
  const { pathname, searchParams } = new URL(url);
  return (
    pathname.split('/').some((segment) => GRAPHQL_SEGMENT.test(segment)) ||
    [...searchParams].some(([key, value]) => GRAPHQL_KEY.test(key) || (/^(query|document)$/i.test(key) && value.includes('{')))
  );
}

function isReadingName(name: string): boolean {
  const words = wordsOf(name);
  const [first = ''] = words;
  if (words.some((word) => KEPT_WORDS.has(word))) return false;
  if (words.length === 1) return ['list', 'get', 'queries', ...READING_VERBS].includes(first);
  const isPhrase = /^(list|get)$/.test(first) || (READING_VERBS.includes(first) && /^[A-Z]?[a-z]+[A-Z]/.test(name));
  return isPhrase || READING_VERBS.includes(words.at(-1)!);
}

function hasReadingAddress(url: string): boolean {
  const segments = new URL(url).pathname.split('/').filter(Boolean).map((segment) => splitEnding(unescape(segment))[0]);
  const fixed = segments.filter((segment, at) => !isValueSegment(segment, segments.slice(Math.max(0, at - 3), at)));
  const name = fixed.at(-1) ?? '';
  const isListChange = name === 'list' && name !== segments.at(-1);
  return isReadingName(name) && !isListChange && !isWriteLike(url);
}

function isReadingAddress(url: string): boolean {
  if (isWriteLike(url)) return false;
  if (!isGraphqlAddress(url)) return true;
  const { searchParams } = new URL(url);
  const documents = ['query', 'document'].flatMap((key) => searchParams.getAll(key));
  return (
    documents.length > 0 && documents.every(isReadOnlyQuery) && !searchParams.getAll('operationName').some(hasWriteWord)
  );
}

export function isRepeatable({ method: rawMethod, url, requestBody = '' }: CapturedApiEndpoint): boolean {
  const method = rawMethod.toUpperCase();
  if (method !== 'POST') return method === 'GET' && isReadingAddress(url);
  let isChange = false;
  let isDoubtful = false;
  const check = (key: string, value: unknown) => {
    const text = typeof value === 'object' ? '' : String(value);
    isChange ||= /\bmutation\b/i.test(`${key} ${text}`) || (isActionKey(key) && hasWriteWord(text));
    isDoubtful ||= (KIND_KEY.test(key) && hasWriteWord(text)) || (text === 'true' && asksForChange(key));
    return value;
  };
  const isJson = /^\s*[[{]/.test(requestBody);
  const pairs = isJson ? [] : [...new URLSearchParams(requestBody)];
  for (const [key, value] of pairs) check(key, value);
  let body: unknown;
  try {
    body = isJson ? JSON.parse(requestBody, check) : Object.fromEntries(pairs);
  } catch {
    return false;
  }
  const entries = [body].flat().map((entry) => Object(entry) as Record<string, unknown>);
  const isGraphql =
    isGraphqlAddress(url) ||
    pairs.flat().some((text) => text.includes('{')) ||
    entries.some(
      (entry) =>
        String(entry.query).includes('{') ||
        Object.keys(entry).some((key) => GRAPHQL_KEY.test(key) || STORED_QUERY_KEY.test(key)),
    );
  if (isChange) return false;
  if (!isGraphql) return !isDoubtful && hasReadingAddress(url);
  return (
    isJson &&
    entries.every(
      ({ query, operationName }) =>
        typeof query === 'string' && isReadOnlyQuery(query) && !hasWriteWord(String(operationName ?? '')),
    )
  );
}

export function isReadingCall(api: CapturedApiEndpoint): boolean {
  const method = api.method.toUpperCase();
  if (method !== 'POST') return method === 'GET';
  const bodies = graphqlBodiesOf(api.requestBody);
  const names = [api.graphqlOperationName, bodies[0]?.operationName].map((name) => String(name ?? ''));
  return bodies.length === 1 && isRepeatable(api) && !names.some(hasWriteWord);
}

interface Address {
  origin: string;
  segments: string[];
  slash: string;
  action: string;
  query: [string, string][];
}

export function isActionWord(value: string): boolean {
  return /^[a-z][\w.-]{0,39}$/i.test(value) && !isValueSegment(value);
}

function addressOf(url: string): Address {
  const { origin, pathname, searchParams } = new URL(url);
  const pairs = [...searchParams];
  const isAction = ([key, value]: [string, string]) => isActionKey(key) && isActionWord(value);
  return {
    origin,
    segments: pathname.replace(/\/$/, '').split('/').slice(1),
    slash: pathname.endsWith('/') ? '/' : '',
    action: pairs.filter(isAction).map((pair) => pair.join('=')).join('&'),
    query: pairs.filter((pair) => !isAction(pair)),
  };
}

function splitEnding(segment: string): [string, string] {
  const [ending = ''] = /\.json$/i.exec(segment) ?? [];
  return [segment.slice(0, segment.length - ending.length), ending];
}

export function isOpenSegment(segment: string): boolean {
  return /^%7B.*%7D$/i.test(segment);
}

type ValueCheck = (segment: string, before: string[]) => boolean;

function maskSegments(segments: string[], isValue: ValueCheck): string[] {
  return segments.map((segment, at) => {
    const [stem, ending] = splitEnding(segment);
    return isValue(stem, segments.slice(Math.max(0, at - 3), at)) ? `{}${ending}` : segment;
  });
}

export function apiShape(url: string, isValue: ValueCheck = isValueSegment): string {
  const { origin, segments } = addressOf(url);
  return [origin, ...maskSegments(segments, isValue)].join('/');
}

function mergeAlike(calls: { call: ApiCall; origin: string; masked: string[] }[], lists: string[]): void {
  const deepest = Math.max(0, ...calls.map(({ masked }) => masked.length));
  const addressUpTo = (origin: string, masked: string[], at: number) => splitEnding([origin, ...masked.slice(0, at)].join('/'))[0];
  const knownLists = new Set(lists.map((url) => splitEnding(apiShape(url))[0]));
  for (let at = 1; at < deepest; at++) {
    for (const { call, origin, masked } of calls) {
      if (call.isList && masked.length === at) knownLists.add(addressUpTo(origin, masked, at));
    }
    const families = new Map<string, string[][]>();
    for (const { call, origin, masked } of calls) {
      if (!call.shape || at >= masked.length || /^v\d+$/i.test(masked[at])) continue;
      if (!knownLists.has(addressUpTo(origin, masked, at))) continue;
      const key = JSON.stringify([call.method, origin, masked.length, masked.slice(0, at), call.shape]);
      const members = families.get(key) ?? [];
      members.push(masked);
      families.set(key, members);
    }
    for (const members of families.values()) {
      if (new Set(members.map((masked) => masked[at])).size < ALIKE_TO_MERGE) continue;
      for (const masked of members) masked[at] = `{}${splitEnding(masked[at])[1]}`;
    }
  }
}

function nameSegments(masked: string[]): string[] {
  let count = 0;
  return masked.map((segment) => segment.replace('{}', () => `{id${++count > 1 ? count : ''}}`));
}

export function groupApiCalls<T extends ApiCall>(
  calls: T[],
  lists: string[] = [],
  isValue: ValueCheck = isValueSegment,
): ApiPattern<T>[] {
  const read = calls.map((call) => {
    const address = addressOf(call.url);
    return { ...address, call, masked: maskSegments(address.segments, isValue) };
  });
  mergeAlike(read, lists);
  const patterns = new Map<string, ApiPattern<T>>();
  for (const { call, origin, masked, slash, action } of read) {
    const { method, operation } = call;
    const address = [origin, ...nameSegments(masked)].join('/');
    const url = address + slash + (action && `?${action}`);
    const key = JSON.stringify([method, address, action, operation]);
    const pattern = patterns.get(key) ?? { method, url, ...(operation ? { operation } : {}), calls: [] };
    pattern.calls.push(call);
    patterns.set(key, pattern);
  }
  return [...patterns.values()];
}

export function uniqueName(raw: string, taken: { name: string }[]): string {
  const base = toSnakeCaseIdentifier(raw);
  let name = base;
  for (let count = 2; taken.some((param) => param.name === name); count++) name = `${base}_${count}`;
  return name;
}

function pathParams(pattern: ApiPattern, example: Address): ToolParam[] {
  const segments = pattern.url.split('?')[0].slice(example.origin.length + 1).split('/');
  return segments.flatMap((segment, at) => {
    const name = /^\{(id\d*)\}/.exec(segment)?.[1];
    if (!name) return [];
    const [value] = splitEnding(example.segments[at]);
    return {
      name,
      type: 'string' as const,
      description: `Value of {${name}} in the address`,
      required: true,
      ...(isHarmlessId(value, example.segments.slice(0, at)) ? { defaultValue: value } : {}),
      in: 'path' as const,
    };
  });
}

export function describePattern(
  pattern: ApiPattern,
): Pick<CapturedApiEndpoint, 'url' | 'method' | 'params' | 'queryParams' | 'leftOut'> {
  const addresses = pattern.calls.map(({ url }) => addressOf(url));
  const example = addresses.find(({ segments }) => !segments.some((segment) => segment.startsWith('%7B'))) ?? addresses[0];
  const names = [...new Set(addresses.flatMap(({ query }) => query.map(([name]) => name)))]
    .filter((name) => isPlainName(name) && !isIgnoredName(name))
    .slice(0, PATTERN_LIMITS.names);
  const leftOut = names.filter(isSecretName).slice(0, PATTERN_LIMITS.leftOut);
  const params = pathParams(pattern, example);
  const kept: string[] = [];
  for (const name of names) {
    if (isSecretName(name)) continue;
    const value = example.query.find(([key]) => key === name)?.[1];
    const isKept = value !== undefined && isHarmless(name, value);
    if (isKept) kept.push(`${encodeURIComponent(name)}=${encodeURIComponent(value)}`);
    const isAlways = addresses.every(({ query }) => query.some(([key]) => key === name));
    params.push({
      name: uniqueName(name, params),
      type: 'string',
      description: `API query parameter "${name}"`,
      required: isAlways && !isKept && !isPagingName(name),
      in: 'query',
      queryParamName: name,
    });
  }
  params.sort((a, b) => Number(b.required) - Number(a.required));
  const shown = params.filter(({ required }, at) => required || at < PATTERN_LIMITS.params);
  const queryParams = shown.flatMap(({ queryParamName }) => queryParamName ?? []);
  return {
    url: kept.length > 0 ? `${pattern.url}${pattern.url.includes('?') ? '&' : '?'}${kept.join('&')}` : pattern.url,
    method: pattern.method,
    ...(shown.length > 0 ? { params: shown } : {}),
    ...(queryParams.length > 0 ? { queryParams } : {}),
    ...(leftOut.length > 0 ? { leftOut } : {}),
  };
}

export function coversApi(known: ApiCall, api: ApiCall): boolean {
  if (known.method !== api.method || known.operation !== api.operation) return false;
  const [first, second] = [known, api].map(({ url }) => addressOf(url));
  return (
    first.origin === second.origin &&
    first.action === second.action &&
    first.segments.length === second.segments.length &&
    first.segments.every((segment, at) => {
      const [stem, ending] = splitEnding(segment);
      const isOpen = isOpenSegment(stem) && ending === splitEnding(second.segments[at])[1];
      return isOpen || segment === second.segments[at];
    })
  );
}

export function listAddresses(
  { capturedApis = [], tools }: Pick<SiteBlueprint, 'capturedApis' | 'tools'>,
  kept: CapturedApiEndpoint[],
): string[] {
  const apis = [...kept, ...capturedApis].filter(
    ({ itemCountHint, itemsJsonPath = '$' }) => itemCountHint !== undefined || itemsJsonPath !== '$',
  );
  const lists = tools.filter(({ sourceMode, kind }) => sourceMode === 'json_api' && kind === 'collection');
  return [...apis.map(({ url }) => url), ...lists.map(({ urlTemplate }) => urlTemplate)].filter((url) => URL.canParse(url));
}

export function addSuggestions(
  kept: CapturedApiEndpoint[],
  found: CapturedApiEndpoint[],
  { capturedApis = [], tools }: Pick<SiteBlueprint, 'capturedApis' | 'tools'>,
): { kept: CapturedApiEndpoint[]; added: number; alreadyKnown: number; notKept: number } {
  const callOf = ({ method, url, graphqlOperationName }: CapturedApiEndpoint) => ({
    method,
    url,
    operation: graphqlOperationName,
  });
  const apiTools = tools.filter(({ sourceMode }) => sourceMode === 'json_api');
  const seen = capturedApis.filter(({ source, dismissed }) => source !== 'script' && !dismissed);
  const known = [
    ...[...kept, ...seen].map(callOf),
    ...apiTools.map(({ method, urlTemplate }) => ({ method, url: urlTemplate })),
  ].filter(({ url }) => URL.canParse(url));
  const fresh = new Map<string, CapturedApiEndpoint>();
  for (const api of found) {
    const call = callOf(api);
    const isKnown = known.some((other) => coversApi(other, call)) || findApiTool({ tools }, api);
    if (!isKnown) fresh.set(JSON.stringify(Object.values(call)), api);
  }
  const added = [...fresh.values()].slice(0, Math.max(0, APIS_PER_SOURCE - kept.length));
  return {
    kept: [...kept, ...added],
    added: added.length,
    alreadyKnown: found.length - fresh.size,
    notKept: fresh.size - added.length,
  };
}
