import fs from 'node:fs';
import type { CapturedApiEndpoint, HeadlessEnvironmentStatus } from '../../shared/types.js';
import {
  closeHeadlessBrowser,
  DEFAULT_EDGE_EXECUTABLE_PATH,
  detectHeadlessEnvironment,
  fetchWithHeadlessBrowser,
} from './headlessBrowser.js';

export { closeHeadlessBrowser, DEFAULT_EDGE_EXECUTABLE_PATH };

const MAX_REDIRECT_HOPS = 5;
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

export interface HeadlessAdapter {
  fetchHtml(url: string, options: { timeoutMs: number; headers?: Record<string, string> }): Promise<{
    html: string;
    finalUrl: string;
    statusCode: number;
    capturedApis?: CapturedApiEndpoint[];
  }>;
}

export interface FetchOptions {
  timeoutMs?: number;
  maxRetries?: number;
  retryDelayMs?: number;
  headers?: Record<string, string>;
  allowLocalhost?: boolean;
  useHeadless?: boolean;
  headlessAdapter?: HeadlessAdapter;
  fetchImpl?: typeof fetch;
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
  '0.0.0.0',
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
  if (clean === '::1' || clean === '0:0:0:0:0:0:0:1') {
    return { isPrivate: false, isLoopback: true };
  }
  if (
    clean === '::' ||
    clean === '0:0:0:0:0:0:0:0' ||
    clean.startsWith('fc') ||
    clean.startsWith('fd') ||
    clean.startsWith('fe80') ||
    clean.startsWith('::ffff:')
  ) {
    return { isPrivate: true, isLoopback: false };
  }
  return { isPrivate: false, isLoopback: false };
}

export class UnsafeUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsafeUrlError';
  }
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

  if (ALWAYS_BLOCKED_HOSTS.has(host)) {
    throw new UnsafeUrlError(`Blocked metadata or unspecified host: "${host}"`);
  }

  const mappedIpv4 = extractIpv4FromMappedIpv6(host);
  if (mappedIpv4) {
    if (ALWAYS_BLOCKED_HOSTS.has(mappedIpv4)) {
      throw new UnsafeUrlError(`Blocked IPv4-mapped metadata host: "${host}"`);
    }
    const mappedCheck = isIpv4InPrivateOrLinkLocalRange(mappedIpv4);
    if (mappedCheck.isLinkLocal) {
      throw new UnsafeUrlError(`Blocked IPv4-mapped link-local address: "${host}"`);
    }
    if (mappedCheck.isLoopback) {
      if (!options.allowLocalhost) {
        throw new UnsafeUrlError(
          `Localhost access is blocked by default for "${host}". Enable allowLocalhost to access local targets.`,
        );
      }
      return parsed;
    }
    if (mappedCheck.isPrivate) {
      throw new UnsafeUrlError(`Blocked IPv4-mapped private network address: "${host}"`);
    }
  }

  const ipv4 = isIpv4InPrivateOrLinkLocalRange(host);
  if (ipv4.isLinkLocal) {
    throw new UnsafeUrlError(`Blocked link-local address: "${host}"`);
  }

  const ipv6 = isIpv6PrivateOrLinkLocal(host);
  const isLoopback =
    LOOPBACK_HOSTS.has(host) ||
    host.endsWith('.localhost') ||
    ipv4.isLoopback ||
    ipv6.isLoopback;

  if (isLoopback) {
    if (!options.allowLocalhost) {
      throw new UnsafeUrlError(
        `Localhost access is blocked by default for "${host}". Enable allowLocalhost to access local targets.`,
      );
    }
    return parsed;
  }

  if (ipv4.isPrivate || ipv6.isPrivate) {
    throw new UnsafeUrlError(`Blocked private network address: "${host}"`);
  }

  return parsed;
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
    });
    return { result };
  } catch (err) {
    if (err instanceof UnsafeUrlError) {
      throw err;
    }
    return {
      notice: `Headless fetch failed (${err instanceof Error ? err.message : String(err)}); fell back to fast HTTP fetch.`,
    };
  }
}

async function fetchFollowingSafeRedirects(
  initialUrl: string,
  requestHeaders: Record<string, string>,
  signal: AbortSignal,
  allowLocalhost: boolean | undefined,
  fetchFn: typeof fetch,
): Promise<{ response: Response; finalUrl: string }> {
  let currentUrl = initialUrl;

  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    assertSafeUrl(currentUrl, { allowLocalhost });
    const response = await fetchFn(currentUrl, {
      method: 'GET',
      headers: requestHeaders,
      redirect: 'manual',
      signal,
    });

    const location = response.headers.get('location');
    if (REDIRECT_STATUS_CODES.has(response.status) && location) {
      if (hop >= MAX_REDIRECT_HOPS) {
        throw new Error(`Too many redirects (exceeded ${MAX_REDIRECT_HOPS} hops)`);
      }
      const nextUrl = new URL(location, currentUrl).toString();
      assertSafeUrl(nextUrl, { allowLocalhost });
      currentUrl = nextUrl;
      continue;
    }

    const finalUrl = response.url || currentUrl;
    assertSafeUrl(finalUrl, { allowLocalhost });
    return { response, finalUrl };
  }

  throw new Error(`Too many redirects (exceeded ${MAX_REDIRECT_HOPS} hops)`);
}

export async function fetchPage(
  rawUrl: string,
  options: FetchOptions = {},
): Promise<FetchResult> {
  const startedAt = Date.now();
  const parsedUrl = assertSafeUrl(rawUrl, { allowLocalhost: options.allowLocalhost });
  const timeoutMs = options.timeoutMs ?? 12000;
  const maxRetries = options.maxRetries ?? 2;
  const retryDelayMs = options.retryDelayMs ?? 150;
  const fetchFn = options.fetchImpl ?? globalThis.fetch;

  let headlessNotice: string | undefined;
  if (options.useHeadless) {
    try {
      const headless = await tryHeadlessFallback(parsedUrl.toString(), options);
      if (headless.result) {
        assertSafeUrl(headless.result.finalUrl, { allowLocalhost: options.allowLocalhost });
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
        };
      }
      headlessNotice = headless.notice;
    } catch (err) {
      if (err instanceof UnsafeUrlError) {
        throw err;
      }
      headlessNotice = `Headless fetch failed (${err instanceof Error ? err.message : String(err)}); fell back to HTTP fetch.`;
    }
  }

  const requestHeaders: Record<string, string> = {
    'user-agent': 'web2mcp/0.1 (+https://github.com/ccsa-student/web2mcp)',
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
        requestHeaders,
        controller.signal,
        options.allowLocalhost,
        fetchFn,
      );
      clearTimeout(timer);

      const statusCode = response.status;
      lastStatusCode = statusCode;
      const contentType = response.headers.get('content-type') ?? '';
      const responseHeaders: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        responseHeaders[key.toLowerCase()] = value;
      });

      const body = await response.text();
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
      clearTimeout(timer);
      if (err instanceof UnsafeUrlError) {
        throw err;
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
