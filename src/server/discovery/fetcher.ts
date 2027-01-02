import dns from 'node:dns';
import fs from 'node:fs';
import net from 'node:net';
import type { CapturedApiEndpoint, HeadlessEnvironmentStatus } from '../../shared/types.js';
import { inRun, NoProxyError, proxyFetch, throughPool } from '../proxy/proxyPool.js';
import { isSensitiveHeaderName } from '../../shared/headerNames.js';
import type { PlaywrightStorageState } from '../store/sessionVault.js';
import { bodyDecoder } from './decodeBody.js';
import {
  closeHeadlessBrowser,
  DEFAULT_EDGE_EXECUTABLE_PATH,
  detectHeadlessEnvironment,
  fetchWithHeadlessBrowser,
  type CapturedHtmlFragment,
} from './headlessBrowser.js';

export { closeHeadlessBrowser, DEFAULT_EDGE_EXECUTABLE_PATH, type CapturedHtmlFragment };

const MAX_REDIRECT_HOPS = 5;
const DEFAULT_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const USER_AGENT = 'unlatch/0.1 (+https://github.com/ccsa-student/unlatch)';
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);
const SENSITIVE_HEADER_NAMES = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'x-api-key',
]);

export type DnsLookupFn = (
  hostname: string,
  options: { all: true; verbatim: true },
) => Promise<Array<{ address: string; family: number }>>;

export interface HeadlessAdapter {
  fetchHtml(url: string, options: { timeoutMs: number; headers?: Record<string, string> }): Promise<{
    html: string;
    finalUrl: string;
    statusCode: number;
    capturedApis?: CapturedApiEndpoint[];
    capturedHtmlFragments?: CapturedHtmlFragment[];
  }>;
}

export type UrlCheck = (url: string) => void;

export interface FetchOptions {
  method?: 'GET' | 'POST';
  body?: string;
  timeoutMs?: number;
  maxRetries?: number;
  retryDelayMs?: number;
  maxResponseBytes?: number;
  headers?: Record<string, string>;
  allowLocalhost?: boolean;
  useHeadless?: boolean;
  storageState?: PlaywrightStorageState;
  scrollPasses?: number;
  waitForSelector?: string;
  headlessAdapter?: HeadlessAdapter;
  fetchImpl?: typeof fetch;
  lookupImpl?: DnsLookupFn;
  checkUrl?: UrlCheck;
}

export interface FetchResult {
  ok: boolean;
  url: string;
  statusCode: number;
  contentType: string;
  html: string;
  headers: Record<string, string>;
  durationMs: number;
  transientError: boolean;
  error?: string;
  headlessNotice?: string;
  capturedApis?: CapturedApiEndpoint[];
  capturedHtmlFragments?: CapturedHtmlFragment[];
  renderedWithHeadless?: boolean;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

const ALWAYS_BLOCKED_HOSTS = new Set([
  '169.254.169.254',
  'metadata.google.internal',
  'metadata.goog',
  '169.254.170.2',
  'fd00:ec2::254',
  '[fd00:ec2::254]',
  '100.100.100.200',
  '168.63.129.16',
  '192.0.0.192',
  '0.0.0.0',
  '::',
]);

function isIpv4InPrivateOrLinkLocalRange(host: string): {
  isPrivate: boolean;
  isLoopback: boolean;
  isLinkLocal: boolean;
} {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) {
    return { isPrivate: false, isLoopback: false, isLinkLocal: false };
  }
  const octets = match.slice(1).map((n) => Number.parseInt(n, 10));
  if (octets.some((o) => o < 0 || o > 255)) {
    return { isPrivate: true, isLoopback: false, isLinkLocal: false };
  }
  const [a, b] = octets;
  const isLoopback = a === 127;
  const isLinkLocal = a === 169 && b === 254;
  const isPrivate =
    a === 0 ||
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127);
  return { isPrivate, isLoopback, isLinkLocal };
}

function extractIpv4FromMappedIpv6(host: string): string | null {
  const clean = host.replace(/^\[|\]$/g, '').toLowerCase();
  const dotted = /^(?:::ffff:|0:0:0:0:0:ffff:)(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(clean);
  if (dotted) {
    return dotted[1];
  }
  const hexPair = /^(?:::ffff:|0:0:0:0:0:ffff:)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(clean);
  if (hexPair) {
    const hi = Number.parseInt(hexPair[1], 16);
    const lo = Number.parseInt(hexPair[2], 16);
    if (!Number.isNaN(hi) && !Number.isNaN(lo)) {
      return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    }
  }
  return null;
}

function isIpv6PrivateOrLinkLocal(host: string): { isPrivate: boolean; isLoopback: boolean } {
  const clean = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (net.isIP(clean) !== 6) {
    return { isPrivate: false, isLoopback: false };
  }
  if (clean === '::1' || clean === '0:0:0:0:0:0:0:1') {
    return { isPrivate: false, isLoopback: true };
  }
  if (
    clean === '::' ||
    clean === '0:0:0:0:0:0:0:0' ||
    clean.startsWith('fc') ||
    clean.startsWith('fd') ||
    /^fe[89ab]/.test(clean) ||
    clean.startsWith('::ffff:')
  ) {
    return { isPrivate: true, isLoopback: false };
  }
  return { isPrivate: false, isLoopback: false };
}

function assertSafeHostOrIp(
  candidate: string,
  label: string,
  options: { allowLocalhost?: boolean } = {},
): { isLoopback: boolean } {
  const host = candidate.toLowerCase();
  const bareHost = host.replace(/^\[|\]$/g, '');

  if (ALWAYS_BLOCKED_HOSTS.has(host) || ALWAYS_BLOCKED_HOSTS.has(bareHost)) {
    throw new UnsafeUrlError(`Blocked metadata or unspecified host: "${label}"`);
  }

  const mappedIpv4 = extractIpv4FromMappedIpv6(host);
  if (mappedIpv4) {
    if (ALWAYS_BLOCKED_HOSTS.has(mappedIpv4)) {
      throw new UnsafeUrlError(`Blocked IPv4-mapped metadata host: "${label}"`);
    }
    const mappedCheck = isIpv4InPrivateOrLinkLocalRange(mappedIpv4);
    if (mappedCheck.isLinkLocal) {
      throw new UnsafeUrlError(`Blocked IPv4-mapped link-local address: "${label}"`);
    }
    if (mappedCheck.isLoopback) {
      if (!options.allowLocalhost) {
        throw new UnsafeUrlError(
          `Localhost access is blocked by default for "${label}". Enable allowLocalhost to access local targets.`,
        );
      }
      return { isLoopback: true };
    }
    if (mappedCheck.isPrivate) {
      throw new UnsafeUrlError(`Blocked IPv4-mapped private network address: "${label}"`);
    }
  }

  const ipv4 = isIpv4InPrivateOrLinkLocalRange(bareHost);
  if (ipv4.isLinkLocal) {
    throw new UnsafeUrlError(`Blocked link-local address: "${label}"`);
  }

  const ipv6 = isIpv6PrivateOrLinkLocal(bareHost);
  const isLoopback =
    LOOPBACK_HOSTS.has(host) ||
    LOOPBACK_HOSTS.has(bareHost) ||
    bareHost.endsWith('.localhost') ||
    ipv4.isLoopback ||
    ipv6.isLoopback;

  if (isLoopback) {
    if (!options.allowLocalhost) {
      throw new UnsafeUrlError(
        `Localhost access is blocked by default for "${label}". Enable allowLocalhost to access local targets.`,
      );
    }
    return { isLoopback: true };
  }

  if (ipv4.isPrivate || ipv6.isPrivate) {
    throw new UnsafeUrlError(`Blocked private network address: "${label}"`);
  }

  return { isLoopback: false };
}

function ipv4Within(address: string): string {
  if (!net.isIPv6(address)) return address;
  const short = new URL(`http://[${address}]`).hostname.slice(1, -1);
  const [, high, low] = /^(?:::(?:ffff:(?:0:)?)?|64:ff9b::)([\da-f]{1,4}):([\da-f]{1,4})$/.exec(short) ?? [];
  if (!low) return short;
  return [high, low].flatMap((pair) => [parseInt(pair, 16) >> 8, parseInt(pair, 16) & 255]).join('.');
}

export function assertSafeProxyHost(host: string): void {
  const address = ipv4Within(host.toLowerCase().replace(/^\[|\]$|\.$/g, ''));
  if (
    ALWAYS_BLOCKED_HOSTS.has(address) ||
    isIpv4InPrivateOrLinkLocalRange(address).isLinkLocal ||
    (net.isIPv6(address) && /^fe[89ab]/.test(address))
  ) {
    throw new UnsafeUrlError('Blocked metadata or link-local proxy address');
  }
}

export const lookupProxyHost: net.LookupFunction = (host, options, done) => {
  dns.lookup(host, options, (err, found, family) => {
    try {
      const addresses = Array.isArray(found) ? found.map(({ address }) => address) : [found];
      if (!err) addresses.forEach(assertSafeProxyHost);
    } catch (unsafe) {
      return done(unsafe as Error, found, family);
    }
    return done(err, found, family);
  });
};

export class UnsafeUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsafeUrlError';
  }
}

class ResponseTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ResponseTooLargeError';
  }
}

export function getSameOriginHeaders(
  targetUrl: string,
  allowedOrigin: string,
  headers?: Record<string, string>,
): Record<string, string> | undefined {
  if (!headers || Object.keys(headers).length === 0) {
    return undefined;
  }
  try {
    return new URL(targetUrl).origin === allowedOrigin ? { ...headers } : undefined;
  } catch {
    return undefined;
  }
}

export function headersForSameHost(
  givenUrl: string,
  targetUrl: string,
  headers?: Record<string, string>,
): Record<string, string> | undefined {
  const given = new URL(givenUrl);
  const target = new URL(targetUrl);
  const sameHost = given.host.replace(/^www\./, '') === target.host.replace(/^www\./, '');
  const downgraded = given.protocol === 'https:' && target.protocol !== 'https:';
  return sameHost && !downgraded ? headers : undefined;
}

export function stripHeadersForCrossOrigin(
  headers: Record<string, string>,
  customHeaderKeys: Set<string>,
): Record<string, string> {
  const cleaned: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (customHeaderKeys.has(lower) || SENSITIVE_HEADER_NAMES.has(lower)) {
      continue;
    }
    cleaned[key] = value;
  }
  return cleaned;
}

export function assertSafeUrl(
  rawUrl: string,
  options: { allowLocalhost?: boolean } = {},
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new UnsafeUrlError(`Invalid URL: "${rawUrl}"`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new UnsafeUrlError(
      `Unsupported URL protocol "${parsed.protocol}". Only http: and https: are allowed.`,
    );
  }

  const host = parsed.hostname.toLowerCase();
  if (!host) {
    throw new UnsafeUrlError('URL hostname is required.');
  }

  assertSafeHostOrIp(host, host, options);
  return parsed;
}

interface SafeUrlOptions {
  allowLocalhost?: boolean;
  lookupImpl?: DnsLookupFn;
}

export function carriesLogin(headers: Record<string, string> = {}, storageState?: PlaywrightStorageState): boolean {
  return Boolean(storageState) || Object.keys(headers).some(isSensitiveHeaderName);
}

export async function resolveSafeUrl(
  rawUrl: string,
  options: SafeUrlOptions = {},
): Promise<{ url: URL; isLoopback: boolean }> {
  const parsed = assertSafeUrl(rawUrl, { allowLocalhost: options.allowLocalhost });
  const cleanHost = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const isLiteralIp = net.isIP(cleanHost) !== 0;
  const isAllowedLoopbackName =
    cleanHost === 'localhost' || cleanHost.endsWith('.localhost');

  if (isLiteralIp || (isAllowedLoopbackName && options.allowLocalhost)) {
    return { url: parsed, ...assertSafeHostOrIp(cleanHost, cleanHost, options) };
  }

  const lookupFn: DnsLookupFn = options.lookupImpl ?? dns.promises.lookup;
  const records = await lookupFn(cleanHost, { all: true, verbatim: true });
  if (!Array.isArray(records) || records.length === 0) {
    throw new UnsafeUrlError(`DNS lookup returned no addresses for "${cleanHost}"`);
  }

  const checks = records.map(({ address }) =>
    assertSafeHostOrIp(address, `${cleanHost} -> ${address}`, { allowLocalhost: options.allowLocalhost }),
  );
  return { url: parsed, isLoopback: checks.every(({ isLoopback }) => isLoopback) };
}

export async function assertSafeResolvedUrl(rawUrl: string, options: SafeUrlOptions = {}): Promise<URL> {
  return (await resolveSafeUrl(rawUrl, options)).url;
}

export function isTransientHttpStatus(statusCode: number): boolean {
  return statusCode === 408 || statusCode === 429 || (statusCode >= 500 && statusCode <= 599);
}

export function getHeadlessEnvironmentStatus(): HeadlessEnvironmentStatus & {
  edgeAvailable: boolean;
  edgePath: string;
} {
  const status = detectHeadlessEnvironment();
  return {
    ...status,
    edgeAvailable: fs.existsSync(DEFAULT_EDGE_EXECUTABLE_PATH),
    edgePath: DEFAULT_EDGE_EXECUTABLE_PATH,
  };
}

async function tryHeadlessFallback(
  url: string,
  options: FetchOptions,
): Promise<{
  result?: {
    html: string;
    finalUrl: string;
    statusCode: number;
    capturedApis?: CapturedApiEndpoint[];
    capturedHtmlFragments?: CapturedHtmlFragment[];
  };
  notice?: string;
}> {
  const timeoutMs = options.timeoutMs ?? 15000;
  if (options.headlessAdapter) {
    const result = await options.headlessAdapter.fetchHtml(url, {
      timeoutMs,
      headers: options.headers,
    });
    return { result };
  }

  try {
    const result = await fetchWithHeadlessBrowser(url, {
      timeoutMs,
      headers: options.headers,
      allowLocalhost: options.allowLocalhost,
      storageState: options.storageState,
      scrollPasses: options.scrollPasses,
      waitForSelector: options.waitForSelector,
      lookupImpl: options.lookupImpl,
      checkUrl: options.checkUrl,
    });
    return { result };
  } catch (err) {
    if (err instanceof UnsafeUrlError || err instanceof NoProxyError) {
      throw err;
    }
    return {
      notice: `Headless fetch failed (${err instanceof Error ? err.message : String(err)}); fell back to fast HTTP fetch.`,
    };
  }
}

async function readResponseBodyWithLimit(
  response: Response,
  maxBytes: number,
): Promise<string> {
  const contentLengthHeader = response.headers.get('content-length');
  if (contentLengthHeader) {
    const declaredLength = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      if (response.body && typeof response.body.cancel === 'function') {
        await response.body.cancel().catch(() => undefined);
      }
      throw new ResponseTooLargeError(
        `Response body exceeded maximum allowed size of ${maxBytes} bytes`,
      );
    }
  }

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const decoder = bodyDecoder(response.headers.get('content-type') ?? '');
    let totalBytes = 0;
    let result = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => undefined);
            throw new ResponseTooLargeError(
              `Response body exceeded maximum allowed size of ${maxBytes} bytes`,
            );
          }
          result += decoder.write(value);
        }
      }
      result += decoder.end();
      return result;
    } finally {
      try {
        reader.releaseLock();
      } catch {
        void 0;
      }
    }
  }

  const text = await response.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new ResponseTooLargeError(
      `Response body exceeded maximum allowed size of ${maxBytes} bytes`,
    );
  }
  return text;
}

async function readUpTo(response: Response, maxBytes: number): Promise<{ bytes: Buffer; truncated: boolean }> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body?.getReader();
  while (reader && size <= maxBytes) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
  }
  await reader?.cancel();
  return { bytes: Buffer.concat(chunks).subarray(0, maxBytes), truncated: size > maxBytes };
}

async function fetchFollowingSafeRedirects(
  initialUrl: string,
  method: 'GET' | 'POST',
  body: string | undefined,
  requestHeaders: Record<string, string>,
  customHeaderKeys: Set<string>,
  signal: AbortSignal,
  allowLocalhost: boolean | undefined,
  lookupImpl: DnsLookupFn | undefined,
  fetchFn: typeof fetch,
  checkUrl: UrlCheck | undefined,
  storageState?: PlaywrightStorageState,
): Promise<{ response: Response; finalUrl: string }> {
  const initialOrigin = new URL(initialUrl).origin;
  let currentUrl = initialUrl;
  let currentMethod: 'GET' | 'POST' = method;
  let currentBody: string | undefined = method === 'POST' ? body : undefined;
  let currentHeaders = { ...requestHeaders };

  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    checkUrl?.(currentUrl);
    const { url, isLoopback } = await resolveSafeUrl(currentUrl, { allowLocalhost, lookupImpl });
    const isInitialOrigin = url.origin === initialOrigin;
    if (!isInitialOrigin) {
      currentHeaders = stripHeadersForCrossOrigin(currentHeaders, customHeaderKeys);
      if (currentMethod === 'POST') {
        currentMethod = 'GET';
        currentBody = undefined;
      }
    }

    const hasLogin = carriesLogin(currentHeaders, isInitialOrigin ? storageState : undefined);
    const response = await throughPool({ url, isLoopback, hasLogin }, (proxy) =>
      (proxy ? proxyFetch(proxy) : fetchFn)(currentUrl, {
        method: currentMethod,
        headers: currentHeaders,
        ...(currentMethod === 'POST' && currentBody !== undefined ? { body: currentBody } : {}),
        redirect: 'manual',
        signal,
      }),
    );

    const location = response.headers.get('location');
    if (REDIRECT_STATUS_CODES.has(response.status) && location) {
      void response.body?.cancel().catch(() => undefined);
      if (hop >= MAX_REDIRECT_HOPS) {
        throw new Error(`Too many redirects (exceeded ${MAX_REDIRECT_HOPS} hops)`);
      }
      const nextUrl = new URL(location, currentUrl).toString();
      await assertSafeResolvedUrl(nextUrl, { allowLocalhost, lookupImpl });
      const crossOrigin = new URL(nextUrl).origin !== initialOrigin;
      if (crossOrigin) {
        currentHeaders = stripHeadersForCrossOrigin(currentHeaders, customHeaderKeys);
      }
      if (
        response.status === 301 ||
        response.status === 302 ||
        response.status === 303 ||
        crossOrigin
      ) {
        currentMethod = 'GET';
        currentBody = undefined;
      }
      currentUrl = nextUrl;
      continue;
    }

    const finalUrl = response.url || currentUrl;
    await assertSafeResolvedUrl(finalUrl, { allowLocalhost, lookupImpl });
    return { response, finalUrl };
  }

  throw new Error(`Too many redirects (exceeded ${MAX_REDIRECT_HOPS} hops)`);
}

export async function fetchBytes(
  url: string,
  options: Pick<FetchOptions, 'timeoutMs' | 'allowLocalhost' | 'fetchImpl' | 'lookupImpl' | 'checkUrl'> & {
    maxBytes: number;
  },
): Promise<{ url: string; statusCode: number; bytes: Buffer; truncated: boolean }> {
  const { response, finalUrl } = await inRun(() =>
    fetchFollowingSafeRedirects(
      url,
      'GET',
      undefined,
      { 'user-agent': USER_AGENT, accept: '*/*' },
      new Set(),
      AbortSignal.timeout(options.timeoutMs ?? 12000),
      options.allowLocalhost,
      options.lookupImpl,
      options.fetchImpl ?? globalThis.fetch,
      options.checkUrl,
    ),
  );
  return { url: finalUrl, statusCode: response.status, ...(await readUpTo(response, options.maxBytes)) };
}

export async function fetchPage(
  rawUrl: string,
  options: FetchOptions = {},
): Promise<FetchResult> {
  const startedAt = Date.now();
  try {
    return await inRun(() => visitPage(rawUrl, options));
  } catch (err) {
    if (!(err instanceof NoProxyError)) throw err;
    return {
      ok: false,
      url: rawUrl,
      statusCode: 0,
      contentType: '',
      html: '',
      headers: {},
      durationMs: Date.now() - startedAt,
      transientError: true,
      error: err.message,
    };
  }
}

async function visitPage(rawUrl: string, options: FetchOptions): Promise<FetchResult> {
  const startedAt = Date.now();
  options.checkUrl?.(rawUrl);
  const parsedUrl = await assertSafeResolvedUrl(rawUrl, {
    allowLocalhost: options.allowLocalhost,
    lookupImpl: options.lookupImpl,
  });
  const timeoutMs = options.timeoutMs ?? 12000;
  const maxRetries = options.maxRetries ?? 2;
  const retryDelayMs = options.retryDelayMs ?? 150;
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const fetchFn = options.fetchImpl ?? globalThis.fetch;

  let headlessNotice: string | undefined;
  if (options.useHeadless) {
    try {
      const headless = await tryHeadlessFallback(parsedUrl.toString(), options);
      if (headless.result) {
        await assertSafeResolvedUrl(headless.result.finalUrl, {
          allowLocalhost: options.allowLocalhost,
          lookupImpl: options.lookupImpl,
        });
        return {
          ok: headless.result.statusCode >= 200 && headless.result.statusCode < 400,
          url: headless.result.finalUrl,
          statusCode: headless.result.statusCode,
          contentType: 'text/html; charset=utf-8',
          html: headless.result.html,
          headers: {},
          durationMs: Date.now() - startedAt,
          transientError: isTransientHttpStatus(headless.result.statusCode),
          renderedWithHeadless: true,
          ...(headless.result.capturedApis && headless.result.capturedApis.length > 0
            ? { capturedApis: headless.result.capturedApis }
            : {}),
          ...(headless.result.capturedHtmlFragments &&
          headless.result.capturedHtmlFragments.length > 0
            ? { capturedHtmlFragments: headless.result.capturedHtmlFragments }
            : {}),
        };
      }
      headlessNotice = headless.notice;
    } catch (err) {
      if (err instanceof UnsafeUrlError || err instanceof NoProxyError) {
        throw err;
      }
      headlessNotice = `Headless fetch failed (${err instanceof Error ? err.message : String(err)}); fell back to HTTP fetch.`;
    }
  }

  const requestMethod: 'GET' | 'POST' = options.method === 'POST' ? 'POST' : 'GET';
  const requestBody = requestMethod === 'POST' ? options.body : undefined;
  const customHeaderKeys = new Set(
    Object.keys(options.headers ?? {}).map((k) => k.toLowerCase()),
  );
  const requestHeaders: Record<string, string> = {
    'user-agent': USER_AGENT,
    accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    ...(options.headers ?? {}),
  };

  let lastError: string | undefined;
  let lastStatusCode = 0;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const { response, finalUrl } = await fetchFollowingSafeRedirects(
        parsedUrl.toString(),
        requestMethod,
        requestBody,
        requestHeaders,
        customHeaderKeys,
        controller.signal,
        options.allowLocalhost,
        options.lookupImpl,
        fetchFn,
        options.checkUrl,
        options.storageState,
      );

      const statusCode = response.status;
      lastStatusCode = statusCode;
      const contentType = response.headers.get('content-type') ?? '';
      const responseHeaders: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        responseHeaders[key.toLowerCase()] = value;
      });

      const body = await readResponseBodyWithLimit(response, maxResponseBytes);
      const transient = isTransientHttpStatus(statusCode);

      if (transient && attempt < maxRetries) {
        lastError = `HTTP ${statusCode}`;
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs * (attempt + 1)));
        continue;
      }

      return {
        ok: response.ok,
        url: finalUrl,
        statusCode,
        contentType,
        html: body,
        headers: responseHeaders,
        durationMs: Date.now() - startedAt,
        transientError: transient,
        ...(response.ok ? {} : { error: `HTTP ${statusCode} ${response.statusText || ''}`.trim() }),
        ...(headlessNotice ? { headlessNotice } : {}),
      };
    } catch (err) {
      if (err instanceof UnsafeUrlError || err instanceof NoProxyError) {
        throw err;
      }
      if (err instanceof ResponseTooLargeError) {
        return {
          ok: false,
          url: parsedUrl.toString(),
          statusCode: lastStatusCode,
          contentType: '',
          html: '',
          headers: {},
          durationMs: Date.now() - startedAt,
          transientError: false,
          error: err.message,
          ...(headlessNotice ? { headlessNotice } : {}),
        };
      }
      const isAbort = err instanceof Error && err.name === 'AbortError';
      lastError = isAbort
        ? `Request timed out after ${timeoutMs}ms`
        : err instanceof Error
          ? err.message
          : String(err);

      if (attempt < maxRetries) {
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs * (attempt + 1)));
        continue;
      }

      return {
        ok: false,
        url: parsedUrl.toString(),
        statusCode: lastStatusCode,
        contentType: '',
        html: '',
        headers: {},
        durationMs: Date.now() - startedAt,
        transientError: true,
        error: lastError,
        ...(headlessNotice ? { headlessNotice } : {}),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    ok: false,
    url: parsedUrl.toString(),
    statusCode: lastStatusCode,
    contentType: '',
    html: '',
    headers: {},
    durationMs: Date.now() - startedAt,
    transientError: true,
    error: lastError ?? 'Unknown fetch failure',
    ...(headlessNotice ? { headlessNotice } : {}),
  };
}
