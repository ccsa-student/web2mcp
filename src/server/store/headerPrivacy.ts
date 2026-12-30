import { unescape } from 'node:querystring';
import type { CapturedApiEndpoint, ExecutionResult, SiteBlueprint } from '../../shared/types.js';
import type { McpToolExecutor } from '../mcp/mcpServerFactory.js';
import { isSensitiveHeaderName } from './secretCrypto.js';

type Zone = 'text' | 'data' | 'error';

const HIDDEN = '[hidden header]';
const SHORTEST = 5;
const SHORTEST_TAIL = 8;
const DATA_KEY = /^(data|beforeSamples|afterSamples|sampleItems)$/;
const ERROR_KEY = /^(error|lastError|reason|triggerReason|directHttpReason|issues|canaryNotes)$/;
const BRANCH_KEY = /^(branch|duplicateOf)$/;
const ORDINARY_COOKIE = /^([a-z]+([-_ ][a-z]+)*|\d{4}-\d\d-\d\d|https?:\/\/[^?]+)$/;

function savedValues([name, raw]: [string, string], forErrors: boolean): string[] {
  const value = raw.trim();
  if (/cookie/i.test(name)) {
    const cookies = value.split(';').map((cookie) => cookie.slice(cookie.indexOf('=') + 1).trim());
    return forErrors
      ? [value, ...cookies]
      : cookies.filter((cookie) => cookie.length >= 8 && !ORDINARY_COOKIE.test(unescape(cookie)));
  }
  if (!isSensitiveHeaderName(name)) return forErrors ? [value] : [];
  const token = value.replace(/^\S+\s+/, '');
  if (forErrors) return [value, token];
  const shortest = /authorization/i.test(name) ? 8 : 6;
  return [...(value.length >= shortest ? [value] : []), ...(token.length >= 8 ? [token] : [])];
}

function identifiersOf({ slug, url, tools, tree = [] }: SiteBlueprint): string[] {
  const allTools = [...tools, ...tree.flatMap(({ proposedTools = [] }) => proposedTools)];
  return [
    slug,
    url,
    ...allTools.flatMap(({ name, params, fields }) => [name, ...[...params, ...fields].map((part) => part.name)]),
  ];
}

function writtenForms(site: SiteBlueprint, forErrors: boolean): string[] {
  const identifiers = identifiersOf(site);
  const forms = Object.entries(site.headers ?? {})
    .flatMap((header) => savedValues(header, forErrors))
    .flatMap((value) => [value, unescape(value), value.replace(/\s+/g, ' ')])
    .flatMap((value) => [value, JSON.stringify(value).slice(1, -1), encodeURIComponent(value)])
    .filter((form) => form.length >= SHORTEST && !identifiers.some((id) => id.includes(form)));
  return [...new Set(forms)].sort((a, b) => b.length - a.length);
}

function hideTail(text: string, forms: string[]): string {
  if (!text.endsWith('...')) return text;
  const body = text.slice(0, -3);
  for (const form of forms) {
    for (let length = form.length - 1; length >= SHORTEST_TAIL; length--) {
      if (body.endsWith(form.slice(0, length))) return `${body.slice(0, -length)}${HIDDEN}...`;
    }
  }
  return text;
}

export function hideHeaders<T>(site: SiteBlueprint | undefined, payload: T, start: Zone = 'text'): T {
  if (!site) return payload;
  const credentials = writtenForms(site, false);
  const allValues = writtenForms(site, true);

  const hideText = (text: string, zone: Zone) => {
    const forms = zone === 'error' ? allValues : credentials;
    const hidden = hideTail(forms.reduce((rest, form) => rest.replaceAll(form, HIDDEN), text), forms);
    return zone === 'error'
      ? hidden.replace(/"[^]*" is an invalid header value/, `${HIDDEN} is an invalid header value`)
      : hidden;
  };
  const hide = (value: unknown, zone: Zone): unknown => {
    if (typeof value === 'string') return hideText(value, zone);
    if (typeof value === 'number') return credentials.includes(String(value)) ? HIDDEN : value;
    if (Array.isArray(value)) return value.map((item) => hide(item, zone));
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => {
        if (zone !== 'text') return [hideText(key, zone), hide(item, zone)];
        if (BRANCH_KEY.test(key)) return [key, item];
        return [key, hide(item, DATA_KEY.test(key) ? 'data' : ERROR_KEY.test(key) ? 'error' : 'text')];
      }),
    );
  };
  return hide(payload, start) as T;
}

export function withoutRequestHeaders(apis?: CapturedApiEndpoint[]): CapturedApiEndpoint[] | undefined {
  return apis?.map((api) => ({ ...api, requestHeaders: undefined }));
}

export function hideInResult(site: SiteBlueprint, result: ExecutionResult): ExecutionResult {
  return hideHeaders(site, { ...result, capturedApis: withoutRequestHeaders(result.capturedApis) });
}

export function hideInError(site: SiteBlueprint, err: unknown): string {
  return hideHeaders(site, err instanceof Error ? err.message : String(err), 'error');
}

export function hidingHeaders(executeToolFn: McpToolExecutor): McpToolExecutor {
  return async (site, ...rest) => {
    try {
      return hideInResult(site, await executeToolFn(site, ...rest));
    } catch (err) {
      throw new Error(hideInError(site, err));
    }
  };
}
