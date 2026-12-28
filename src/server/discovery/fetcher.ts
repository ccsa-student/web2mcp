import fs from 'node:fs';

export const DEFAULT_EDGE_EXECUTABLE_PATH =
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

export interface HeadlessAdapter {
  fetchHtml(url: string, options: { timeoutMs: number; headers?: Record<string, string> }): Promise<{
    html: string;
    finalUrl: string;
    statusCode: number;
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

function isIpv6PrivateOrLinkLocal(host: string): { isPrivate: boolean; isLoopback: boolean } {
  const clean = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (clean === '::1' || clean === '0:0:0:0:0:0:0:1') {
    return { isPrivate: false, isLoopback: true };
  }
  if (
    clean === '::' ||
    clean.startsWith('fc') ||
    clean.startsWith('fd') ||
    clean.startsWith('fe80') ||
    clean.startsWith('::ffff:127.') ||
    clean.startsWith('::ffff:169.254.') ||
    clean.startsWith('::ffff:10.') ||
    clean.startsWith('::ffff:192.168.')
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

export function getHeadlessEnvironmentStatus(): {
  edgeAvailable: boolean;
  edgePath: string;
} {
  return {
    edgeAvailable: fs.existsSync(DEFAULT_EDGE_EXECUTABLE_PATH),
    edgePath: DEFAULT_EDGE_EXECUTABLE_PATH,
  };
}

async function tryHeadlessFallback(
  url: string,
  options: FetchOptions,
): Promise<{ result?: { html: string; finalUrl: string; statusCode: number }; notice?: string }> {
  const timeoutMs = options.timeoutMs ?? 15000;
  if (options.headlessAdapter) {
    const result = await options.headlessAdapter.fetchHtml(url, {
      timeoutMs,
      headers: options.headers,
    });
    return { result };
  }

  // Attempt optional dynamic import of playwright-core without hard dependency
  try {
    const moduleName = 'playwright-core';
    const pw = (await import(moduleName)) as {
      chromium?: {
        launch: (opts: Record<string, unknown>) => Promise<{
          newPage: () => Promise<{
            setExtraHTTPHeaders: (h: Record<string, string>) => Promise<void>;
            goto: (
              u: string,
              opts: { waitUntil: string; timeout: number },
            ) => Promise<{ status: () => number } | null>;
            content: () => Promise<string>;
            url: () => string;
          }>;
          close: () => Promise<void>;
        }>;
      };
    };
    if (!pw?.chromium) {
      return {
        notice: 'Headless mode requested, but playwright-core chromium launcher was unavailable; fell back to standard HTTP fetch.',
      };
    }
    const edgeStatus = getHeadlessEnvironmentStatus();
    const browser = await pw.chromium.launch({
      headless: true,
      ...(edgeStatus.edgeAvailable ? { executablePath: edgeStatus.edgePath } : {}),
    });
    try {
      const page = await browser.newPage();
      if (options.headers && Object.keys(options.headers).length > 0) {
        await page.setExtraHTTPHeaders(options.headers);
      }
      const resp = await page.goto(url, { waitUntil: 'networkidle', timeout: timeoutMs });
      const html = await page.content();
      return {
        result: {
          html,
          finalUrl: page.url(),
          statusCode: resp?.status() ?? 200,
        },
      };
    } finally {
      await browser.close();
    }
  } catch {
    return {
      notice:
        'Headless Edge mode requested, but optional dependency "playwright-core" is not installed; fell back to fast HTTP fetch.',
    };
  }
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
        };
      }
      headlessNotice = headless.notice;
    } catch (err) {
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
      const response = await fetchFn(parsedUrl.toString(), {
        method: 'GET',
        headers: requestHeaders,
        redirect: 'follow',
        signal: controller.signal,
      });
      clearTimeout(timer);

      const finalUrl = response.url || parsedUrl.toString();
      assertSafeUrl(finalUrl, { allowLocalhost: options.allowLocalhost });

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
