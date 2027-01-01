import type { CapturedApiEndpoint, ToolParam } from '../../shared/types.js';
import { hasWriteWord } from '../growth/actionWords.js';
import { decodeSegment } from '../growth/linkPatterns.js';
import {
  describePattern,
  graphqlBodiesOf,
  hasWrittenValue,
  isActionKey,
  isActionWord,
  isGraphqlAddress,
  isReadOnlyQuery,
  isWriteLike,
  PATTERN_LIMITS,
  uniqueName,
  withoutComments,
  type ApiCall,
  type ApiPattern,
} from './apiPatterns.js';
import {
  findResponsePaginationPaths,
  MAX_FIELDS,
  PREFERRED_COLLECTION_KEYS,
  resolvePathAllowingRoot,
  usefulFieldsOf,
} from './apiPromoter.js';
import { analyzeJsonPayload, isJsonContentType, shouldIgnoreCapturedUrl } from './headlessBrowser.js';
import { isDataName, isHarmless, isPagingName, isPlainName, isSecretName } from './privateNames.js';

type Values = Record<string, unknown>;

export interface SeenCall {
  method: string;
  url: string;
  resourceType: string;
  status: number;
  contentType: string;
  headers: Record<string, string>;
  body?: string;
}

export interface RecordedCall extends ApiCall {
  statusCode: number;
  contentType: string;
  sentNames: string[];
  document?: string;
  operationName?: string;
  variables?: Values;
  itemsJsonPath?: string;
  itemCount?: number;
  fields: { items: string[]; root: string[] };
  pagePaths: string[];
}

export type Verdict =
  | { kind: 'ignored' | 'login' | 'api' }
  | { kind: 'otherHost'; host: string }
  | { kind: 'unused'; reason: string };

const LIMITS = { address: 2_000, segments: 30, body: 16_384, answerDepth: 8, answerNames: 5_000, listItems: 3, valueDepth: 5, envelopes: 3, shapeNames: 30 };
const TRACKING = /^(collect|beacon|telemetry|analytics|track|tracking|metrics|pixel|rum|log|logs|ads)$/i;
const LOGIN =
  /^(login|log-in|signin|sign-in|signup|sign-up|register|logout|signout|sign-out|auth|oauth2?|sso|saml|openid|token|sessions?|password|otp|mfa|2fa|csrf|captcha)([-_.]|$)/i;
const LOGOUT = /^(logout|signout|sign-out)([-_.]|$)/i;
const USUAL_HEADER =
  /^(:.*|accept.*|user-agent|sec-.*|referer|origin|host|cookie|content-.*|connection|cache-control|pragma|priority|dnt|if-.*)$/i;
const NAME = /^[_a-z]\w{0,99}$/i;

const isObject = (value: unknown): value is Values =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function isRecordedHost(url: string, siteUrl: string, extraHosts: string[]): boolean {
  const { host, hostname, port } = new URL(url);
  const site = new URL(siteUrl);
  const base = site.hostname.replace(/^www\./, '');
  const isOwn = port === site.port && (hostname === base || hostname.endsWith(`.${base}`));
  return isOwn || extraHosts.includes(host);
}

export function isLoginAddress(url: string, siteUrl: string, extraHosts: string[]): boolean {
  if (!/^https?:/i.test(url) || !URL.canParse(url) || !isRecordedHost(url, siteUrl, extraHosts)) return false;
  const segments = new URL(url).pathname.split('/').map(decodeSegment);
  return segments.some((segment) => LOGIN.test(segment)) && !segments.some((segment) => LOGOUT.test(segment));
}

interface GraphqlCall {
  document: string;
  operation: string;
  operationName?: string;
  variables: Values;
}

function parseBody(body = ''): Values | undefined {
  return body.trim().startsWith('{') ? graphqlBodiesOf(body)[0] : undefined;
}

function readGraphql({ query, operationName, variables }: Values): GraphqlCall | undefined {
  if (typeof query !== 'string' || !isReadOnlyQuery(query)) return undefined;
  const document = withoutComments(query);
  const sentName = operationName || undefined;
  const operation =
    sentName ?? /\bquery\s+(\w+)/.exec(document)?.[1] ?? /\{\s*(?:\w+\s*:\s*)?(\w+)/.exec(document)?.[1];
  if (typeof operation !== 'string' || !NAME.test(operation)) return undefined;
  return {
    document,
    operation,
    ...(sentName ? { operationName: operation } : {}),
    variables: isObject(variables) ? variables : {},
  };
}

export function judgeCall(call: SeenCall, siteUrl: string, extraHosts: string[]): Verdict {
  const { method, url, resourceType, status, contentType, body = '' } = call;
  const unused = (reason: string): Verdict => ({ kind: 'unused', reason });
  if (!/^(fetch|xhr)$/.test(resourceType) || !/^https?:/i.test(url) || !URL.canParse(url)) return { kind: 'ignored' };
  const { host, pathname, searchParams } = new URL(url);
  if (shouldIgnoreCapturedUrl(`https://${host}/`)) return { kind: 'ignored' };
  if (!isRecordedHost(url, siteUrl, extraHosts)) return { kind: 'otherHost', host };
  if (url.length > LIMITS.address) return unused('address too long');
  const segments = pathname.split('/').filter(Boolean).map(decodeSegment);
  if (shouldIgnoreCapturedUrl(url) || segments.some((segment) => TRACKING.test(segment))) return { kind: 'ignored' };
  if (segments.some((segment) => LOGIN.test(segment))) return { kind: 'login' };
  if (segments.length > LIMITS.segments) return unused('address too long');

  if (method !== 'GET') {
    if (method !== 'POST') return unused('may change data');
    if (Buffer.byteLength(body) > LIMITS.body) return unused('request over 16 KB');
    const parsed = parseBody(body);
    if (!parsed) return unused('may change data');
    const graphql = readGraphql(parsed);
    if (!graphql) return unused('not clearly a read-only query');
    if (hasWriteWord(graphql.operation)) return unused('may change data');
    if (hasWrittenValue(graphql.document)) return unused('values are written into the query');
  }
  if (method === 'GET' && isGraphqlAddress(url)) return unused('GraphQL in the address');
  const isUnclear = [...searchParams].some(
    ([key, value]) => isActionKey(key) && value !== '' && !/^\d+$/.test(value) && !isActionWord(value),
  );
  if (isUnclear || isWriteLike(url)) return unused('may change data');
  return status >= 200 && status < 300 && isJsonContentType(contentType) ? { kind: 'api' } : { kind: 'ignored' };
}

export function operationOf({ method, body }: SeenCall): string | undefined {
  const parsed = method === 'POST' ? parseBody(body) : undefined;
  return parsed && readGraphql(parsed)?.operation;
}

export function callKey(call: SeenCall): string {
  return `${call.method} ${call.url} ${operationOf(call) ?? ''}`;
}

function problemOf(answer: unknown): string | undefined {
  let names = 0;
  const visit = (value: unknown, depth: number): string | undefined => {
    if (depth > LIMITS.answerDepth || typeof value !== 'object' || value === null) return undefined;
    if (Array.isArray(value)) {
      let seen = 0;
      for (const item of value) {
        if (typeof item !== 'object' || item === null) continue;
        const problem = visit(item, depth + 1);
        if (problem) return problem;
        if (++seen === LIMITS.listItems) break;
      }
      return undefined;
    }
    for (const [name, entry] of Object.entries(value)) {
      if (++names > LIMITS.answerNames) return 'answer has too many field names';
      if (isDataName(name)) return 'field names look like data';
      if (typeof entry === 'string' && entry.length >= 8 && isSecretName(name)) return 'answer contains a login token';
      const problem = visit(entry, depth + 1);
      if (problem) return problem;
    }
    return undefined;
  };
  return visit(answer, 0);
}

const ENVELOPE = ['data', 'result', 'results', 'items', 'payload'];

function contentOf(answer: unknown): { path: string; content: unknown } {
  const path: string[] = [];
  let content = answer;
  while (isObject(content) && !('id' in content) && path.length < LIMITS.envelopes) {
    const outer: Values = content;
    const isBare = Object.values(outer).every((value) => value === null || typeof value === 'number' || Array.isArray(value));
    const name =
      ENVELOPE.find((key) => typeof outer[key] === 'object' && outer[key] !== null) ??
      Object.keys(outer).find((key) => Array.isArray(outer[key]) && (isBare || PREFERRED_COLLECTION_KEYS.has(key)));
    if (name === undefined) break;
    path.push(name);
    content = outer[name];
  }
  return { path: path.join('.') || '$', content };
}

export function summarizeCall(call: SeenCall, answer: unknown): RecordedCall | { unused: string } {
  const problem = problemOf(answer);
  if (problem) return { unused: problem };
  const { path, content } = contentOf(answer);
  const isList = Array.isArray(content);
  const { itemsJsonPath = isList ? path : undefined, itemCountHint } = analyzeJsonPayload(answer);
  const fieldsAt = (place: string) => {
    const items = [resolvePathAllowingRoot(answer, place)].flat().filter(isObject).slice(0, LIMITS.listItems);
    return usefulFieldsOf(items).slice(0, MAX_FIELDS).map(({ jsonPath }) => jsonPath);
  };
  const names = Object.keys(Object((isList ? content[0] : content) ?? {})).sort();
  const parsed = call.method === 'POST' ? parseBody(call.body) : undefined;
  const graphql = parsed && readGraphql(parsed);
  return {
    method: call.method,
    url: call.url,
    statusCode: call.status,
    contentType: 'application/json',
    sentNames: Object.keys(call.headers)
      .filter((name) => !USUAL_HEADER.test(name) && isPlainName(name))
      .slice(0, PATTERN_LIMITS.leftOut),
    ...graphql,
    ...(itemsJsonPath ? { itemsJsonPath } : {}),
    ...(itemCountHint === undefined ? {} : { itemCount: itemCountHint }),
    fields: { items: fieldsAt(itemsJsonPath ?? '$'), root: fieldsAt('$') },
    pagePaths: Object.values(findResponsePaginationPaths(answer)),
    ...(names.length >= 3 ? { shape: JSON.stringify([isList, ...names.slice(0, LIMITS.shapeNames)]) } : {}),
    isList,
  };
}

export function summarizeText(call: SeenCall, text: string): RecordedCall | { unused: string } {
  try {
    return summarizeCall(call, JSON.parse(text));
  } catch {
    return { unused: 'answer is not valid JSON' };
  }
}

const PRIVATE = Symbol('private');

function storableOf(name: string, value: unknown, depth = 0): unknown {
  if (isPagingName(name)) return null;
  if (typeof value !== 'object' || value === null) return isHarmless(name, value) ? value : PRIVATE;
  if (depth > LIMITS.valueDepth) return PRIVATE;
  const entries = Object.entries(value).map(([key, entry]) => {
    const isKnown = Array.isArray(value) || isPlainName(key);
    return [key, isKnown ? storableOf(Array.isArray(value) ? name : key, entry, depth + 1) : PRIVATE] as const;
  });
  if (entries.some(([, entry]) => entry === PRIVATE)) return PRIVATE;
  return Array.isArray(value) ? entries.map(([, entry]) => entry) : Object.fromEntries(entries);
}

export function toSuggestion(pattern: ApiPattern<RecordedCall>): CapturedApiEndpoint | { unused: string } {
  const { calls, operation } = pattern;
  const described = describePattern(pattern);
  const params: ToolParam[] = [...(described.params ?? [])];
  const secrets = [...(described.leftOut ?? [])];
  const stored: Values = {};
  const { document, operationName } = calls[0];
  if (document !== undefined) {
    const sent = calls.filter((call) => call.document === document).map(({ variables = {} }) => variables);
    const names = [...new Set(sent.flatMap((variables) => Object.keys(variables)))].filter((name) => NAME.test(name));
    for (const name of names) {
      if (isSecretName(name)) {
        secrets.push(name);
        continue;
      }
      const value = sent.find((variables) => name in variables)![name];
      const storable = storableOf(name, value);
      if (storable !== PRIVATE) {
        stored[name] = storable;
        continue;
      }
      if (typeof value === 'object') return { unused: 'a nested value would have to be saved' };
      if (params.length >= PATTERN_LIMITS.names) return { unused: 'needs too many values' };
      params.push({
        name: uniqueName(name, params),
        type: typeof value === 'number' ? 'number' : typeof value === 'boolean' ? 'boolean' : 'string',
        description: `GraphQL variable "${name}"`,
        required: sent.every((variables) => name in variables),
        in: 'variable',
        queryParamName: name,
      });
    }
  }
  if (params.filter(({ required }) => required).length > PATTERN_LIMITS.params) return { unused: 'needs too many values' };

  const example = calls.find(({ itemCount }) => itemCount) ?? calls[0];
  const { itemsJsonPath = '$', itemCount, pagePaths } = example;
  const endsInValue = /\{id\d*\}(\.json)?\/?$/.test(pattern.url.split('?')[0]);
  const listName = itemsJsonPath.split('.').at(-1)!.toLowerCase();
  const isItem = endsInValue && !PREFERRED_COLLECTION_KEYS.has(listName);
  const fields = isItem ? example.fields.root : example.fields.items;
  const leftOut = [...new Set([...secrets, ...calls.flatMap(({ sentNames }) => sentNames)])];
  return {
    ...described,
    statusCode: example.statusCode,
    contentType: example.contentType,
    source: 'recorded',
    itemsJsonPath: isItem ? '$' : itemsJsonPath,
    ...(itemCount === undefined || isItem ? {} : { itemCountHint: itemCount }),
    ...(fields.length > 0 ? { sampleKeys: fields } : {}),
    ...(pagePaths.length > 0 && itemCount !== undefined && !isItem ? { pagePaths } : {}),
    ...(document === undefined
      ? {}
      : {
          requestBody: JSON.stringify({ query: document, ...(operationName ? { operationName } : {}), variables: stored }),
          isGraphql: true,
          graphqlOperationName: operation,
          graphqlVariables: stored,
        }),
    ...(params.length > 0 ? { params } : {}),
    ...(leftOut.length > 0 ? { leftOut: leftOut.slice(0, PATTERN_LIMITS.leftOut) } : {}),
  };
}
