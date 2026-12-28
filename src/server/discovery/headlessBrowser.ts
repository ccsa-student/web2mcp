import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { CapturedApiEndpoint, HeadlessEnvironmentStatus } from '../../shared/types.js';
import { assertSafeUrl, UnsafeUrlError } from './fetcher.js';

export const DEFAULT_EDGE_EXECUTABLE_PATH =
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

const IDLE_CLOSE_MS = 60_000;
const MAX_JSON_INSPECT_BYTES = 2_000_000;
const DEFAULT_MAX_CAPTURE = 15;

const SAFE_INLINE_SCHEMES = ['data:', 'blob:', 'about:'];

const ANALYTICS_OR_STATIC_PATTERNS = [
  /google-analytics\.com/i,
  /googletagmanager\.com/i,
  /doubleclick\.net/i,
  /googlesyndication\.com/i,
  /facebook\.com\/tr/i,
  /connect\.facebook\.net/i,
  /sentry\.io/i,
  /segment\.(?:io|com)/i,
  /mixpanel\.com/i,
  /hotjar\.com/i,
  /amplitude\.com/i,
  /plausible\.io/i,
  /clarity\.ms/i,
  /\/manifest\.json(?:\?|$)/i,
  /\/favicon\.ico(?:\?|$)/i,
];

const COLLECTION_ARRAY_KEYS = [
  'items',
  'data',
  'results',
  'records',
  'entries',
  'products',
  'jobs',
  'posts',
  'articles',
  'stories',
  'rows',
  'hits',
  'list',
  'nodes',
  'edges',
  'catalog',
  'listings',
];

const HYDRATION_CHECK_EXPR = `(() => {
  const mount = document.querySelector('#spa-root, #root, #app, #__next, #__nuxt');
  if (mount) {
    const txt = (mount.innerText || mount.textContent || '').replace(/\\s+/g, ' ').trim();
    return txt.length > 20 || mount.children.length > 0;
  }
  const main = document.querySelector('main');
  if (main) {
    const txt = (main.innerText || main.textContent || '').replace(/\\s+/g, ' ').trim();
    return txt.length > 20;
  }
  const body = document.body;
  if (!body) return false;
  const txt = (body.innerText || body.textContent || '').replace(/\\s+/g, ' ').trim();
  return txt.length > 20;
})()`;

interface PlaywrightRequest {
  url(): string;
  method(): string;
  isNavigationRequest(): boolean;
  frame(): unknown;
}

interface PlaywrightRoute {
  request(): PlaywrightRequest;
  abort(errorCode?: string): Promise<void>;
  continue(): Promise<void>;
}

interface PlaywrightResponse {
  url(): string;
  status(): number;
  headers(): Record<string, string>;
  request(): PlaywrightRequest;
  text(): Promise<string>;
}

interface PlaywrightPage {
  mainFrame(): unknown;
  on(event: 'response', listener: (response: PlaywrightResponse) => void): void;
  goto(
    url: string,
    options?: { waitUntil?: string; timeout?: number },
  ): Promise<PlaywrightResponse | null>;
  waitForLoadState(state: string, options?: { timeout?: number }): Promise<void>;
  waitForFunction(
    expression: string,
    arg?: unknown,
    options?: { timeout?: number },
  ): Promise<unknown>;
  content(): Promise<string>;
  url(): string;
  close(): Promise<void>;
}

interface PlaywrightContext {
  route(
    pattern: string,
    handler: (route: PlaywrightRoute) => Promise<void> | void,
  ): Promise<void>;
  newPage(): Promise<PlaywrightPage>;
  close(): Promise<void>;
}

interface PlaywrightBrowser {
  isConnected(): boolean;
  on(event: 'disconnected', listener: () => void): void;
  newContext(options?: {
    extraHTTPHeaders?: Record<string, string>;
    ignoreHTTPSErrors?: boolean;
  }): Promise<PlaywrightContext>;
  close(): Promise<void>;
}

interface PlaywrightModule {
  chromium?: {
    launch(options: Record<string, unknown>): Promise<PlaywrightBrowser>;
  };
}

export interface HeadlessFetchOptions {
  timeoutMs?: number;
  headers?: Record<string, string>;
  allowLocalhost?: boolean;
  maxCapture?: number;
}

export interface HeadlessFetchResult {
  html: string;
  finalUrl: string;
  statusCode: number;
  capturedApis: CapturedApiEndpoint[];
}

let pooledBrowser: PlaywrightBrowser | null = null;
let browserLaunchPromise: Promise<PlaywrightBrowser> | null = null;
let activeContexts = 0;
let idleTimer: ReturnType<typeof setTimeout> | null = null;

function inferBrowserName(executablePath: string): string {
  const lower = executablePath.toLowerCase();
  if (
    lower.includes('msedge') ||
    lower.includes('microsoft edge') ||
    lower.includes('microsoft-edge')
  ) {
    return 'Microsoft Edge';
  }
  if (lower.includes('chrome')) {
    return 'Google Chrome';
  }
  return 'Chromium';
}

function getCandidateBrowserPaths(): string[] {
  const candidates: string[] = [];
  const envPath = process.env.WEB2MCP_BROWSER_PATH?.trim();
  if (envPath) {
    candidates.push(envPath);
  }
  candidates.push(
    DEFAULT_EDGE_EXECUTABLE_PATH,
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  );
  if (process.env.LOCALAPPDATA) {
    candidates.push(
      path.join(process.env.LOCALAPPDATA, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    );
  }
  candidates.push(
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/microsoft-edge',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  );
  return candidates;
}

function detectBrowserBinary(): {
  browserAvailable: boolean;
  browserPath?: string;
  browserName?: string;
} {
  for (const candidate of getCandidateBrowserPaths()) {
    try {
      if (candidate && fs.existsSync(candidate)) {
        return {
          browserAvailable: true,
          browserPath: candidate,
          browserName: inferBrowserName(candidate),
        };
      }
    } catch {
      void 0;
    }
  }
  return { browserAvailable: false };
}

function detectPlaywrightPackage(): {
  playwrightAvailable: boolean;
  playwrightVersion?: string;
} {
  try {
    const req = createRequire(import.meta.url);
    const pkgPath = req.resolve('playwright-core/package.json');
    const raw = fs.readFileSync(pkgPath, 'utf8');
    const pkg = JSON.parse(raw) as { version?: string };
    return {
      playwrightAvailable: true,
      ...(typeof pkg.version === 'string' ? { playwrightVersion: pkg.version } : {}),
    };
  } catch {
    return { playwrightAvailable: false };
  }
}

export function detectHeadlessEnvironment(): HeadlessEnvironmentStatus {
  const pw = detectPlaywrightPackage();
  const browser = detectBrowserBinary();
  return {
    playwrightAvailable: pw.playwrightAvailable,
    ...(pw.playwrightVersion ? { playwrightVersion: pw.playwrightVersion } : {}),
    browserAvailable: browser.browserAvailable,
    ...(browser.browserPath ? { browserPath: browser.browserPath } : {}),
    ...(browser.browserName ? { browserName: browser.browserName } : {}),
    ready: pw.playwrightAvailable && browser.browserAvailable,
  };
}

function clearIdleTimer(): void {
  if (idleTimer !== null) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
}

function scheduleIdleClose(): void {
  clearIdleTimer();
  if (activeContexts > 0 || !pooledBrowser) {
    return;
  }
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (activeContexts === 0) {
      void closeHeadlessBrowser();
    }
  }, IDLE_CLOSE_MS);
  if (typeof idleTimer.unref === 'function') {
    idleTimer.unref();
  }
}

async function getOrLaunchBrowser(): Promise<PlaywrightBrowser> {
  clearIdleTimer();
  if (pooledBrowser && pooledBrowser.isConnected()) {
    return pooledBrowser;
  }
  if (browserLaunchPromise) {
    return browserLaunchPromise;
  }

  browserLaunchPromise = (async () => {
    const moduleName = 'playwright-core';
    const pw = (await import(moduleName)) as PlaywrightModule;
    if (!pw?.chromium) {
      throw new Error('playwright-core chromium launcher is unavailable');
    }

    const env = detectHeadlessEnvironment();
    const launchOptions: Record<string, unknown> = {
      headless: true,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
    };
    if (env.browserPath) {
      launchOptions.executablePath = env.browserPath;
    }

    const browser = await pw.chromium.launch(launchOptions);
    browser.on('disconnected', () => {
      if (pooledBrowser === browser) {
        pooledBrowser = null;
        clearIdleTimer();
      }
    });
    pooledBrowser = browser;
    return browser;
  })();

  try {
    return await browserLaunchPromise;
  } finally {
    browserLaunchPromise = null;
  }
}

export async function closeHeadlessBrowser(): Promise<void> {
  clearIdleTimer();
  if (browserLaunchPromise) {
    try {
      await browserLaunchPromise;
    } catch {
      void 0;
    }
  }
  const browser = pooledBrowser;
  pooledBrowser = null;
  if (browser) {
    try {
      await browser.close();
    } catch {
      void 0;
    }
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isJsonContentType(contentType: string): boolean {
  const lower = contentType.toLowerCase();
  return lower.includes('application/json') || lower.includes('+json');
}

function shouldIgnoreCapturedUrl(url: string): boolean {
  return ANALYTICS_OR_STATIC_PATTERNS.some((re) => re.test(url));
}

function analyzeJsonPayload(parsed: unknown): {
  itemCountHint?: number;
  sampleKeys?: string[];
} {
  if (Array.isArray(parsed)) {
    const first = parsed[0];
    return {
      itemCountHint: parsed.length,
      ...(isPlainObject(first) ? { sampleKeys: Object.keys(first).slice(0, 12) } : {}),
    };
  }

  if (isPlainObject(parsed)) {
    for (const key of COLLECTION_ARRAY_KEYS) {
      const candidate = parsed[key];
      if (Array.isArray(candidate)) {
        const first = candidate[0];
        return {
          itemCountHint: candidate.length,
          ...(isPlainObject(first) ? { sampleKeys: Object.keys(first).slice(0, 12) } : {}),
        };
      }
    }

    for (const value of Object.values(parsed)) {
      if (Array.isArray(value) && value.length > 0 && isPlainObject(value[0])) {
        return {
          itemCountHint: value.length,
          sampleKeys: Object.keys(value[0]).slice(0, 12),
        };
      }
    }

    const keys = Object.keys(parsed).slice(0, 12);
    return keys.length > 0 ? { sampleKeys: keys } : {};
  }

  return {};
}

function isSafeInlineUrl(url: string): boolean {
  const lower = url.toLowerCase();
  return SAFE_INLINE_SCHEMES.some((scheme) => lower.startsWith(scheme));
}

export async function fetchWithHeadlessBrowser(
  rawUrl: string,
  opts: HeadlessFetchOptions = {},
): Promise<HeadlessFetchResult> {
  const parsedInitial = assertSafeUrl(rawUrl, { allowLocalhost: opts.allowLocalhost });
  const timeoutMs = opts.timeoutMs ?? 15000;
  const maxCapture = Math.max(0, Math.min(opts.maxCapture ?? DEFAULT_MAX_CAPTURE, 50));

  const browser = await getOrLaunchBrowser();
  activeContexts++;
  clearIdleTimer();

  let context: PlaywrightContext | null = null;
  let page: PlaywrightPage | null = null;

  try {
    const contextOptions: { extraHTTPHeaders?: Record<string, string> } = {};
    if (opts.headers && Object.keys(opts.headers).length > 0) {
      contextOptions.extraHTTPHeaders = { ...opts.headers };
    }
    context = await browser.newContext(contextOptions);
    page = await context.newPage();

    let ssrfNavigationError: UnsafeUrlError | null = null;
    const mainFrame = page.mainFrame();

    await context.route('**/*', async (route) => {
      const req = route.request();
      const reqUrl = req.url();
      if (isSafeInlineUrl(reqUrl)) {
        await route.continue();
        return;
      }
      try {
        assertSafeUrl(reqUrl, { allowLocalhost: opts.allowLocalhost });
      } catch (err) {
        if (
          err instanceof UnsafeUrlError &&
          req.isNavigationRequest() &&
          req.frame() === mainFrame &&
          !ssrfNavigationError
        ) {
          ssrfNavigationError = err;
        }
        try {
          await route.abort('blockedbyclient');
        } catch {
          void 0;
        }
        return;
      }
      try {
        await route.continue();
      } catch {
        void 0;
      }
    });

    const capturedApis: CapturedApiEndpoint[] = [];
    const seenApiKeys = new Set<string>();
    const captureTasks: Promise<void>[] = [];

    page.on('response', (response) => {
      if (capturedApis.length >= maxCapture) return;
      const status = response.status();
      if (status < 200 || status >= 300) return;

      const respHeaders = response.headers();
      const contentType = respHeaders['content-type'] ?? '';
      if (!isJsonContentType(contentType)) return;

      const reqUrl = response.url();
      if (!reqUrl || shouldIgnoreCapturedUrl(reqUrl)) return;

      const method = response.request().method().toUpperCase();
      const dedupeKey = `${method} ${reqUrl}`;
      if (seenApiKeys.has(dedupeKey)) return;
      seenApiKeys.add(dedupeKey);

      const endpoint: CapturedApiEndpoint = {
        url: reqUrl,
        method,
        statusCode: status,
        contentType: contentType.split(';')[0].trim(),
      };
      capturedApis.push(endpoint);

      const contentLengthHeader = respHeaders['content-length'];
      const contentLength = contentLengthHeader ? Number.parseInt(contentLengthHeader, 10) : 0;
      if (Number.isFinite(contentLength) && contentLength > MAX_JSON_INSPECT_BYTES) {
        return;
      }

      const inspectTask = (async () => {
        try {
          const text = await response.text();
          if (!text || text.length > MAX_JSON_INSPECT_BYTES) return;
          const parsed: unknown = JSON.parse(text);
          const meta = analyzeJsonPayload(parsed);
          if (meta.itemCountHint !== undefined) {
            endpoint.itemCountHint = meta.itemCountHint;
          }
          if (meta.sampleKeys && meta.sampleKeys.length > 0) {
            endpoint.sampleKeys = meta.sampleKeys;
          }
        } catch {
          void 0;
        }
      })();
      captureTasks.push(inspectTask);
    });

    let navResponse: PlaywrightResponse | null = null;
    try {
      navResponse = await page.goto(parsedInitial.toString(), {
        waitUntil: 'domcontentloaded',
        timeout: timeoutMs,
      });
    } catch (err) {
      if (ssrfNavigationError) {
        throw ssrfNavigationError;
      }
      throw err;
    }

    if (ssrfNavigationError) {
      throw ssrfNavigationError;
    }

    const hydrationBudgetMs = Math.min(3000, Math.max(800, Math.floor(timeoutMs * 0.25)));
    await page
      .waitForFunction(HYDRATION_CHECK_EXPR, undefined, { timeout: hydrationBudgetMs })
      .catch(() => undefined);

    const idleBudgetMs = Math.min(1500, Math.max(350, Math.floor(timeoutMs * 0.12)));
    await page
      .waitForLoadState('networkidle', { timeout: idleBudgetMs })
      .catch(() => undefined);

    if (captureTasks.length > 0) {
      await Promise.race([
        Promise.allSettled(captureTasks),
        new Promise<void>((resolve) => setTimeout(resolve, 400)),
      ]);
    }

    const finalUrl = page.url() || parsedInitial.toString();
    assertSafeUrl(finalUrl, { allowLocalhost: opts.allowLocalhost });

    const html = await page.content();
    const statusCode = navResponse?.status() ?? 200;

    return {
      html,
      finalUrl,
      statusCode,
      capturedApis: capturedApis.slice(0, maxCapture),
    };
  } finally {
    if (page) {
      await page.close().catch(() => undefined);
    }
    if (context) {
      await context.close().catch(() => undefined);
    }
    activeContexts = Math.max(0, activeContexts - 1);
    scheduleIdleClose();
  }
}
