import type { CapturedApiEndpoint, SiteBlueprint } from '../../shared/types.js';
import { isSensitiveHeaderName } from '../store/secretCrypto.js';
import type { McpToolExecutor } from './mcpServerFactory.js';

const HIDDEN = '[hidden header]';
const ORDINARY = /^([a-z]+|[a-z]+\/[\w.+-]+|https?:\/\/[^?]+)$/i;

function isDistinctive(value: string): boolean {
  return value.length >= 8 && !ORDINARY.test(value);
}

function savedValues({ headers = {}, slug, url }: SiteBlueprint): string[] {
  const values = Object.entries(headers).flatMap(([name, raw]) => {
    const value = raw.trim();
    const isWhole =
      /[\r\n]/.test(value) || (isSensitiveHeaderName(name) ? value.length >= 6 : isDistinctive(value));
    const parts = isSensitiveHeaderName(name) ? value.split(/[;\s]+/).filter(isDistinctive) : [];
    return isWhole ? [value, JSON.stringify(value).slice(1, -1), ...parts] : parts;
  });
  return values
    .filter((value) => value && !slug.includes(value) && !url.includes(value))
    .sort((a, b) => b.length - a.length);
}

export function hideHeaders<T>(site: SiteBlueprint | undefined, payload: T): T {
  const values = site ? savedValues(site) : [];
  const hide = (text: string) => {
    const hidden = values.reduce((rest, value) => rest.replaceAll(value, HIDDEN), text);
    return hidden.includes('" is an invalid header value')
      ? hidden.replace(/"[^]*" is an invalid header value/, `${HIDDEN} is an invalid header value`)
      : hidden;
  };
  return JSON.parse(JSON.stringify(payload), (_key, value) =>
    typeof value === 'string' ? hide(value) : value,
  ) as T;
}

export function withoutRequestHeaders(apis?: CapturedApiEndpoint[]): CapturedApiEndpoint[] | undefined {
  return apis?.map((api) => ({ ...api, requestHeaders: undefined }));
}

export function hidingHeaders(executeToolFn: McpToolExecutor): McpToolExecutor {
  return async (site, ...rest) => {
    try {
      const result = await executeToolFn(site, ...rest);
      return hideHeaders(site, { ...result, capturedApis: withoutRequestHeaders(result.capturedApis) });
    } catch (err) {
      throw new Error(hideHeaders(site, err instanceof Error ? err.message : String(err)));
    }
  };
}
