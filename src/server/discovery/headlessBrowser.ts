import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import type { CapturedApiEndpoint, HeadlessEnvironmentStatus } from '../../shared/types.js';
import { mayRequest, openRelay, proxyForPage, type PageRelay, type PlaywrightProxy } from '../proxy/proxyPool.js';
import type { PlaywrightStorageState } from '../store/sessionVault.js';
import {
  assertSafeResolvedUrl,
  carriesLogin,
  resolveSafeUrl,
  stripHeadersForCrossOrigin,
  UnsafeUrlError,
  type DnsLookupFn,
  type UrlCheck,
} from './fetcher.js';

export const DEFAULT_EDGE_EXECUTABLE_PATH =
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

const IDLE_CLOSE_MS = 60_000;
const MAX_JSON_INSPECT_BYTES = 10_000_000;
const MAX_HTML_FRAGMENT_BYTES = 2_500_000;
const MAX_HTML_FRAGMENTS = 5;
const MAX_REQUEST_BODY_BYTES = 16 * 1024;
const DEFAULT_MAX_CAPTURE = 15;
const MAX_NAV_REDIRECT_HOPS = 5;
const NAV_START_MS = 300;
const SEND_START_MS = 3000;
const CONTEXTS_CLOSE_MS = 3000;
const SEND_QUIET_MS = 1000;
const NAV_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const SAFE_INLINE_SCHEMES = ['data:', 'blob:', 'about:'];

export const SAFE_STRUCTURAL_REQUEST_HEADERS = new Set([
  'content-type',
  'accept',
  'apollo-require-preflight',
  'x-apollo-operation-name',
  'x-apollo-operation-id',
  'graphql-preflight',
  'x-requested-with',
  'x-gql-operation-name',
]);

const SENSITIVE_BODY_KEY_RE =
  /^(?:password|passwd|pwd|secret|token|access_?token|refresh_?token|id_?token|api_?key|auth(?:orization)?|cookie|session_?id|csrf_?token|credit_?card|card_?number|cvv|cvc|ssn)$/i;

const GRAPHQL_OPERATION_NAME_RE =
  /^\s*(?:query|mutation|subscription)\s+([A-Za-z_][A-Za-z0-9_]*)/;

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

export interface PlaywrightRequest {
  url(): string;
  method(): string;
  headers(): Record<string, string>;
  postData?(): string | null;
  postDataBuffer?(): Buffer | null;
  isNavigationRequest(): boolean;
  resourceType(): string;
  frame(): { parentFrame(): unknown };
}

export interface PlaywrightApiResponse {
  url(): string;
  status(): number;
  headers(): Record<string, string>;
}

export interface PlaywrightRoute {
  request(): PlaywrightRequest;
  abort(errorCode?: string): Promise<void>;
  continue(options?: { headers?: Record<string, string> }): Promise<void>;
  fetch(options?: {
    url?: string;
    method?: string;
    postData?: Buffer;
    maxRedirects?: number;
    headers?: Record<string, string>;
    timeout?: number;
  }): Promise<PlaywrightApiResponse>;
  fulfill(options: { response: PlaywrightApiResponse }): Promise<void>;
}

export interface PlaywrightResponse {
  url(): string;
  status(): number;
  headers(): Record<string, string>;
  request(): PlaywrightRequest;
  text(): Promise<string>;
}

export interface PlaywrightElementHandle {
  scrollIntoViewIfNeeded?(options?: { timeout?: number }): Promise<void>;
}

export interface PlaywrightDialog {
  type(): string;
  message(): string;
  accept(): Promise<void>;
  dismiss(): Promise<void>;
}

export interface PlaywrightPage {
  mainFrame(): unknown;
  on(event: 'response', listener: (response: PlaywrightResponse) => void): void;
  on(event: 'requestfinished' | 'requestfailed', listener: (request: PlaywrightRequest) => void): void;
  on(event: 'dialog', listener: (dialog: PlaywrightDialog) => void): void;
  on(event: 'popup', listener: () => void): void;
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
  waitForSelector?(
    selector: string,
    options?: { timeout?: number; state?: string },
  ): Promise<PlaywrightElementHandle | null>;
  $?(selector: string): Promise<PlaywrightElementHandle | null>;
  click?(selector: string, options?: { timeout?: number }): Promise<void>;
  fill?(selector: string, value: string, options?: { timeout?: number }): Promise<void>;
  selectOption?(
    selector: string,
    values: string | { label: string },
    options?: { timeout?: number },
  ): Promise<string[]>;
  evaluate?(expression: string, arg?: unknown): Promise<unknown>;
  content(): Promise<string>;
  url(): string;
  close(): Promise<void>;
}

export interface PlaywrightSocket {
  url(): string;
  connectToServer(): unknown;
  close(): Promise<void>;
}

export interface PlaywrightContext {
  route(
    pattern: string,
    handler: (route: PlaywrightRoute) => Promise<void> | void,
  ): Promise<void>;
  routeWebSocket(pattern: RegExp, handler: (socket: PlaywrightSocket) => Promise<void>): Promise<void>;
  newPage(): Promise<PlaywrightPage>;
  close(): Promise<void>;
}

export interface PlaywrightBrowser {
  isConnected(): boolean;
  on(event: 'disconnected', listener: () => void): void;
  newContext(options?: {
    extraHTTPHeaders?: Record<string, string>;
    ignoreHTTPSErrors?: boolean;
    locale?: string;
    storageState?: PlaywrightStorageState;
    proxy?: PlaywrightProxy;
  }): Promise<PlaywrightContext>;
  contexts(): PlaywrightContext[];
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
  storageState?: PlaywrightStorageState;
  scrollPasses?: number;
  waitForSelector?: string;
  maxCapture?: number;
  lookupImpl?: DnsLookupFn;
  checkUrl?: UrlCheck;
}

export interface CapturedHtmlFragment {
  url: string;
  statusCode: number;
  contentType: string;
  html: string;
}

export interface HeadlessFetchResult {
  html: string;
  finalUrl: string;
  statusCode: number;
  capturedApis: CapturedApiEndpoint[];
  capturedHtmlFragments?: CapturedHtmlFragment[];
}

export interface PooledPageSession {
  page: PlaywrightPage;
  navigate(url: string, timeoutMs: number): Promise<PlaywrightResponse | null>;
  startAct(): void;
  settle(timeoutMs: number, mustSend?: boolean): Promise<number | undefined>;
  hasOpenedWindow(): boolean;
  getCapturedApis(): CapturedApiEndpoint[];
  getCapturedHtmlFragments(): CapturedHtmlFragment[];
  flushCaptureTasks(timeoutMs?: number): Promise<void>;
  untilBuilt(budgetMs: number, dataPatienceMs: number): Promise<void>;
  getSsrfError(): UnsafeUrlError | null;
}

interface SentRequest {
  request: PlaywrightRequest;
  openParts: Set<'page' | 'handler'>;
  status?: number;
}

export interface PooledPageOptions {
  initialUrl: URL;
  timeoutMs: number;
  headers?: Record<string, string>;
  allowLocalhost?: boolean;
  storageState?: PlaywrightStorageState;
  maxCapture?: number;
  lookupImpl?: DnsLookupFn;
  checkUrl?: UrlCheck;
  isChange?: (request: PlaywrightRequest) => boolean;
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
  const envPath = process.env.UNLATCH_BROWSER_PATH?.trim();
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
    const args = ['--disable-gpu', '--disable-dev-shm-usage'];
    if (process.env.UNLATCH_HEADLESS_NO_SANDBOX === 'true') {
      args.unshift('--no-sandbox');
    }
    const launchOptions: Record<string, unknown> = {
      headless: true,
      args,
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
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
    const deadline = Date.now() + CONTEXTS_CLOSE_MS;
    while (browser.contexts().length > 0 && Date.now() < deadline) {
      for (const context of browser.contexts()) void context.close().catch(() => undefined);
      await wait(20);
    }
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

export function isJsonContentType(contentType: string): boolean {
  const lower = contentType.toLowerCase();
  return lower.includes('application/json') || lower.includes('+json');
}

function isHtmlContentType(contentType: string): boolean {
  const lower = contentType.toLowerCase();
  return lower.includes('text/html') || lower.includes('application/xhtml+xml');
}

export function shouldIgnoreCapturedUrl(url: string): boolean {
  return ANALYTICS_OR_STATIC_PATTERNS.some((re) => re.test(url));
}

function extractObservedQueryParams(rawUrl: string): string[] | undefined {
  try {
    const parsed = new URL(rawUrl);
    const keys = Array.from(new Set(Array.from(parsed.searchParams.keys()))).filter(Boolean);
    return keys.length > 0 ? keys.slice(0, 20) : undefined;
  } catch {
    return undefined;
  }
}

export function filterSafeRequestHeaders(
  headers: Record<string, string>,
): Record<string, string> | undefined {
  const safe: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (!SAFE_STRUCTURAL_REQUEST_HEADERS.has(lower)) continue;
    if (typeof value === 'string' && value.trim().length > 0) {
      safe[lower] = value.trim();
    }
  }
  return Object.keys(safe).length > 0 ? safe : undefined;
}

function sanitizeJsonValue(value: unknown, depth: number): unknown {
  if (depth > 8) return undefined;
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 100).map((entry) => sanitizeJsonValue(entry, depth + 1));
  }
  if (isPlainObject(value)) {
    const cleaned: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_BODY_KEY_RE.test(k)) {
        continue;
      }
      const next = sanitizeJsonValue(v, depth + 1);
      if (next !== undefined) {
        cleaned[k] = next;
      }
    }
    return cleaned;
  }
  return undefined;
}

export function sanitizeAndInspectPostBody(rawBody: string): {
  requestBody?: string;
  isGraphql?: boolean;
  graphqlOperationName?: string;
  graphqlVariables?: Record<string, unknown>;
} {
  if (!rawBody || Buffer.byteLength(rawBody, 'utf8') > MAX_REQUEST_BODY_BYTES) {
    return {};
  }
  const trimmed = rawBody.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed) as unknown;
  } catch {
    return {};
  }

  const sanitized = sanitizeJsonValue(parsed, 0);
  if (sanitized === undefined) {
    return {};
  }

  const serialized = JSON.stringify(sanitized);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_REQUEST_BODY_BYTES) {
    return {};
  }

  if (isPlainObject(sanitized) && typeof sanitized.query === 'string') {
    const queryText = sanitized.query.trim();
    const looksLikeGraphql =
      queryText.length > 0 &&
      ('variables' in sanitized ||
        'operationName' in sanitized ||
        /\b(?:query|mutation|subscription)\b|\{[\s\S]+\}/.test(queryText));

    if (looksLikeGraphql) {
      let operationName =
        typeof sanitized.operationName === 'string' && sanitized.operationName.trim().length > 0
          ? sanitized.operationName.trim()
          : undefined;
      if (!operationName) {
        const opMatch = GRAPHQL_OPERATION_NAME_RE.exec(queryText);
        if (opMatch?.[1]) {
          operationName = opMatch[1];
        }
      }
      const variables = isPlainObject(sanitized.variables)
        ? (sanitized.variables as Record<string, unknown>)
        : undefined;

      return {
        requestBody: serialized,
        isGraphql: true,
        ...(operationName ? { graphqlOperationName: operationName } : {}),
        ...(variables && Object.keys(variables).length > 0 ? { graphqlVariables: variables } : {}),
      };
    }
  }

  return {
    requestBody: serialized,
  };
}

function readRequestPostText(req: PlaywrightRequest): string | undefined {
  try {
    if (typeof req.postData === 'function') {
      const text = req.postData();
      if (typeof text === 'string' && text.length > 0) {
        return text;
      }
    }
    if (typeof req.postDataBuffer === 'function') {
      const buf = req.postDataBuffer();
      if (buf && buf.length > 0 && buf.length <= MAX_REQUEST_BODY_BYTES) {
        return buf.toString('utf8');
      }
    }
  } catch {
    void 0;
  }
  return undefined;
}

function compactCapturedValue(value: unknown, maxStringLen: number, depth: number): unknown {
  if (typeof value === 'string') {
    return value.length > maxStringLen ? `${value.slice(0, maxStringLen - 3)}...` : value;
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
    return value;
  }
  if (depth >= 3) {
    if (Array.isArray(value)) return `[Array(${value.length})]`;
    if (isPlainObject(value)) return '[Object]';
    return undefined;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 8).map((entry) => compactCapturedValue(entry, maxStringLen, depth + 1));
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value).slice(0, 24)) {
      const next = compactCapturedValue(v, maxStringLen, depth + 1);
      if (next !== undefined) {
        out[k] = next;
      }
    }
    return out;
  }
  return undefined;
}

function buildCompactSampleItems(items: Record<string, unknown>[]): Record<string, unknown>[] {
  return items.slice(0, 3).map((item) => {
    const compacted = compactCapturedValue(item, 240, 0);
    return isPlainObject(compacted) ? compacted : {};
  });
}

function detectJsonItemsArray(
  parsed: unknown,
): { itemsJsonPath: string; items: Record<string, unknown>[] } | null {
  if (Array.isArray(parsed)) {
    const objects = parsed.filter(isPlainObject);
    if (objects.length > 0) {
      return { itemsJsonPath: '$', items: objects };
    }
    return null;
  }

  const preferredSet = new Set(COLLECTION_ARRAY_KEYS);
  const candidates: Array<{
    itemsJsonPath: string;
    items: Record<string, unknown>[];
    score: number;
  }> = [];
  const visited = new Set<object>();

  const walk = (node: unknown, currentPath: string, depth: number) => {
    if (depth > 5 || node === null || node === undefined || typeof node !== 'object') return;
    if (visited.has(node)) return;
    visited.add(node);

    if (Array.isArray(node)) {
      const objects = node.filter(isPlainObject);
      if (objects.length > 0 && objects.length >= Math.ceil(node.length * 0.5)) {
        const lastSeg = currentPath.split('.').slice(-1)[0]?.toLowerCase() ?? '';
        let score = objects.length >= 2 ? 100 : 20;
        if (preferredSet.has(lastSeg)) score += 45;
        score += Math.min(40, objects.length * 3);
        score += Math.min(25, Object.keys(objects[0]).length * 3);
        score -= depth * 8;
        candidates.push({ itemsJsonPath: currentPath || '$', items: objects, score });
      }
      return;
    }

    for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
      const nextPath = currentPath ? `${currentPath}.${key}` : key;
      walk(val, nextPath, depth + 1);
    }
  };

  walk(parsed, '', 0);
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0]
    ? { itemsJsonPath: candidates[0].itemsJsonPath, items: candidates[0].items }
    : null;
}

export function analyzeJsonPayload(parsed: unknown): {
  itemCountHint?: number;
  sampleKeys?: string[];
  itemsJsonPath?: string;
  sampleItems?: Record<string, unknown>[];
} {
  const detected = detectJsonItemsArray(parsed);
  if (detected) {
    const first = detected.items[0];
    return {
      itemsJsonPath: detected.itemsJsonPath,
      itemCountHint: detected.items.length,
      sampleKeys: Object.keys(first).slice(0, 12),
      sampleItems: buildCompactSampleItems(detected.items),
    };
  }

  if (Array.isArray(parsed)) {
    return {
      itemsJsonPath: '$',
      itemCountHint: parsed.length,
    };
  }

  if (isPlainObject(parsed)) {
    for (const key of COLLECTION_ARRAY_KEYS) {
      const candidate = parsed[key];
      if (Array.isArray(candidate)) {
        return {
          itemsJsonPath: key,
          itemCountHint: candidate.length,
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

function shortBodyHash(body: string): string {
  return crypto.createHash('sha256').update(body).digest('hex').slice(0, 12);
}

function frameOf(request: PlaywrightRequest): { parentFrame(): unknown } | undefined {
  try {
    return request.frame();
  } catch {
    return undefined;
  }
}

export async function withPooledPlaywrightPage<T>(
  opts: PooledPageOptions,
  runner: (session: PooledPageSession) => Promise<T>,
): Promise<T> {
  const maxCapture = Math.max(0, Math.min(opts.maxCapture ?? DEFAULT_MAX_CAPTURE, 50));
  const customHeaderKeys = new Set(
    Object.keys(opts.headers ?? {}).map((k) => k.toLowerCase()),
  );

  const safety = { allowLocalhost: opts.allowLocalhost, lookupImpl: opts.lookupImpl };
  const proxy = await proxyForPage({
    ...(await resolveSafeUrl(opts.initialUrl.href, safety)),
    hasLogin: carriesLogin(opts.headers, opts.storageState),
  });
  const assertAllowed = async (rawUrl: string, isTopLevel: boolean) => {
    const target = await resolveSafeUrl(rawUrl, safety);
    if (await mayRequest(proxy, target, isTopLevel)) return target;
    const { hostname } = target.url;
    throw new UnsafeUrlError(
      proxy
        ? `Blocked localhost address "${hostname}" on a page opened through a proxy.`
        : `This page leads to ${hostname}, which must go through a proxy.`,
    );
  };

  const browser = await getOrLaunchBrowser();
  activeContexts++;
  clearIdleTimer();

  let context: PlaywrightContext | null = null;
  let relay: PageRelay | undefined;

  try {
    relay =
      proxy &&
      (await openRelay(proxy, (host) => {
        const url = `http://${host}/`;
        return assertAllowed(new URL(url).host === opts.initialUrl.host ? opts.initialUrl.href : url, false);
      }));
    context = await browser.newContext({
      locale: 'en-US',
      ...(opts.storageState ? { storageState: opts.storageState } : {}),
      ...(relay ? { proxy: relay.proxy } : {}),
    });
    await context.routeWebSocket(/^/, (socket) =>
      assertAllowed(socket.url().replace(/^ws/i, 'http'), false).then(
        () => void socket.connectToServer(),
        () => wait(1000, undefined, { ref: false }).then(() => socket.close()),
      ),
    );
    const page = await context.newPage();

    let ssrfNavigationError: UnsafeUrlError | null = null;
    let pendingRedirectUrl: string | null = null;
    let navigation: SentRequest | undefined;
    const changes: SentRequest[] = [];
    const pages: SentRequest[] = [];
    let hasActed = false;
    let hasSent = false;
    let endedAt = 0;
    let openedWindow = false;
    const mainFrame = page.mainFrame();
    const isMain = (request: PlaywrightRequest) =>
      request.isNavigationRequest() && frameOf(request) === mainFrame;
    const isOpen = ({ openParts }: SentRequest) => openParts.size > 0;
    const end = (sent: SentRequest, part: 'page' | 'handler') => {
      if (sent.openParts.delete(part) && !isOpen(sent)) endedAt = Date.now();
    };
    const endPage = (request: PlaywrightRequest) => {
      const sent = [navigation, ...changes].find((each) => each?.request === request);
      if (sent) end(sent, 'page');
    };
    page.on('requestfinished', endPage);
    page.on('requestfailed', endPage);
    page.on('popup', () => {
      openedWindow = true;
    });

    const buildHeadersForUrl = (
      targetUrl: string,
      baseHeaders: Record<string, string>,
    ): Record<string, string> => {
      let sameOrigin = false;
      try {
        sameOrigin = new URL(targetUrl).origin === opts.initialUrl.origin;
      } catch {
        sameOrigin = false;
      }
      if (sameOrigin && opts.headers && Object.keys(opts.headers).length > 0) {
        return { ...baseHeaders, ...opts.headers };
      }
      return stripHeadersForCrossOrigin(baseHeaders, customHeaderKeys);
    };

    const routeFetchTimeoutMs = Math.max(1000, opts.timeoutMs);

    const building = new Map<PlaywrightRoute, number>();
    const lines = new Map<string, { busy: number; waiting: (() => void)[] }>();
    const takeTurn = async (host: string) => {
      const line = lines.get(host) ?? { busy: 0, waiting: [] };
      lines.set(host, line);
      if (line.busy < MAX_REQUESTS_PER_HOST) line.busy++;
      else await new Promise<void>((go) => line.waiting.push(go));
      return () => {
        const next = line.waiting.shift();
        if (next) next();
        else line.busy--;
      };
    };

    const serve = async (
      route: PlaywrightRoute,
      current: SentRequest,
      isMainNavigation: boolean,
      isTopLevel: boolean,
    ): Promise<void> => {
      const req = current.request;
      const reqUrl = req.url();
      const failure = isTopLevel ? 'aborted' : 'failed';
      try {
        if (isMainNavigation) opts.checkUrl?.(reqUrl);
        await assertAllowed(reqUrl, isTopLevel);
      } catch (err) {
        if (err instanceof UnsafeUrlError && isMainNavigation && !ssrfNavigationError) {
          ssrfNavigationError = err;
        }
        try {
          await route.abort('blockedbyclient');
        } catch {
          void 0;
        }
        return;
      }

      let hopUrl = reqUrl;
      let hopMethod = req.method();
      let hopPostData: Buffer | undefined;
      try {
        const buf = typeof req.postDataBuffer === 'function' ? req.postDataBuffer() : null;
        if (buf && buf.length > 0) {
          hopPostData = buf;
        }
      } catch {
        void 0;
      }
      let hopHeaders = buildHeadersForUrl(hopUrl, req.headers());

      try {
        for (let hop = 0; hop <= MAX_NAV_REDIRECT_HOPS; hop++) {
          await assertAllowed(hopUrl, isTopLevel);
          hopHeaders = buildHeadersForUrl(hopUrl, hopHeaders);
          const res = await route.fetch({
            url: hopUrl,
            method: hopMethod,
            ...(hopPostData ? { postData: hopPostData } : {}),
            maxRedirects: 0,
            headers: hopHeaders,
            timeout: routeFetchTimeoutMs,
          });
          const status = res.status();
          const location = res.headers().location;
          if (NAV_REDIRECT_STATUSES.has(status) && location) {
            if (hop >= MAX_NAV_REDIRECT_HOPS) {
              await route.abort(failure);
              return;
            }
            const nextUrl = new URL(location, hopUrl).toString();
            await assertAllowed(nextUrl, isTopLevel);
            if (isMainNavigation) {
              if (navigation === current && (hopMethod === 'GET' || (status !== 307 && status !== 308))) {
                current.status = status;
                pendingRedirectUrl = nextUrl;
                await route.abort('aborted');
                return;
              }
              opts.checkUrl?.(nextUrl);
            }
            hopHeaders = buildHeadersForUrl(nextUrl, hopHeaders);
            if (
              (status === 301 || status === 302 || status === 303) &&
              hopMethod !== 'GET' &&
              hopMethod !== 'HEAD'
            ) {
              hopMethod = 'GET';
              hopPostData = Buffer.alloc(0);
            }
            hopUrl = nextUrl;
            continue;
          }
          current.status = status;
          await route.fulfill({ response: res });
          return;
        }
        await route.abort(failure);
      } catch (err) {
        if (err instanceof UnsafeUrlError) {
          if (isMainNavigation && !ssrfNavigationError) {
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
          await route.abort(failure);
        } catch {
          void 0;
        }
      }
    };

    await context.route('**/*', async (route) => {
      const request = route.request();
      if (isSafeInlineUrl(request.url())) {
        await route.continue();
        return;
      }
      const type = request.resourceType();
      if (type === 'script') building.set(route, Infinity);
      if (type === 'fetch' || type === 'xhr') building.set(route, Date.now());
      const isMainNavigation = isMain(request);
      const isTopLevel = request.isNavigationRequest() && !frameOf(request)?.parentFrame();
      const isChange = hasActed && (isMainNavigation || !isTopLevel) && opts.isChange?.(request) === true;
      const current: SentRequest = { request, openParts: new Set() };
      if (isTopLevel && !isMainNavigation) openedWindow = true;
      if (isMainNavigation) {
        current.openParts.add('page');
        navigation = current;
        pendingRedirectUrl = null;
        if (hasActed && opts.isChange) pages.push(current);
      }
      if (isChange) {
        current.openParts.add('handler');
        changes.push(current);
      }
      hasSent ||= isMainNavigation || isChange;
      const giveUpTurn = await takeTurn(new URL(request.url()).host);
      await serve(route, current, isMainNavigation, isTopLevel).finally(() => {
        giveUpTurn();
        building.delete(route);
        end(current, 'handler');
      });
    });

    const capturedApis: CapturedApiEndpoint[] = [];
    const seenApiKeys = new Set<string>();
    const capturedHtmlFragments: CapturedHtmlFragment[] = [];
    const seenHtmlUrls = new Set<string>();
    const captureTasks: Promise<void>[] = [];

    page.on('response', (response) => {
      const status = response.status();
      if (status < 200 || status >= 300) return;

      const respHeaders = response.headers();
      const contentType = respHeaders['content-type'] ?? '';
      const reqUrl = response.url();
      if (!reqUrl || shouldIgnoreCapturedUrl(reqUrl)) return;

      const req = response.request();
      const method = req.method().toUpperCase();

      if (
        isHtmlContentType(contentType) &&
        method === 'GET' &&
        !req.isNavigationRequest() &&
        capturedHtmlFragments.length < MAX_HTML_FRAGMENTS &&
        !seenHtmlUrls.has(reqUrl)
      ) {
        let sameOrigin = false;
        let isDistinctUrl = false;
        try {
          const parsedRespUrl = new URL(reqUrl);
          sameOrigin = parsedRespUrl.origin === opts.initialUrl.origin;
          isDistinctUrl = parsedRespUrl.href !== opts.initialUrl.href;
        } catch {
          sameOrigin = false;
        }
        if (sameOrigin && isDistinctUrl) {
          seenHtmlUrls.add(reqUrl);
          const contentLengthHeader = respHeaders['content-length'];
          const contentLength = contentLengthHeader ? Number.parseInt(contentLengthHeader, 10) : 0;
          if (!Number.isFinite(contentLength) || contentLength <= MAX_HTML_FRAGMENT_BYTES) {
            const htmlTask = (async () => {
              try {
                const htmlText = await response.text();
                if (
                  htmlText &&
                  htmlText.length >= 200 &&
                  htmlText.length <= MAX_HTML_FRAGMENT_BYTES &&
                  capturedHtmlFragments.length < MAX_HTML_FRAGMENTS
                ) {
                  capturedHtmlFragments.push({
                    url: reqUrl,
                    statusCode: status,
                    contentType: contentType.split(';')[0].trim(),
                    html: htmlText,
                  });
                }
              } catch {
                void 0;
              }
            })();
            captureTasks.push(htmlTask);
          }
        }
        return;
      }

      if (capturedApis.length >= maxCapture) return;
      if (!isJsonContentType(contentType)) return;
      if (method !== 'GET' && method !== 'POST') return;

      let postMeta: ReturnType<typeof sanitizeAndInspectPostBody> = {};
      let safeReqHeaders: Record<string, string> | undefined;
      if (method === 'POST') {
        const rawBody = readRequestPostText(req);
        if (rawBody) {
          postMeta = sanitizeAndInspectPostBody(rawBody);
        }
        safeReqHeaders = filterSafeRequestHeaders(req.headers());
      }

      let dedupeKey = `${method} ${reqUrl}`;
      if (method === 'POST') {
        if (postMeta.isGraphql) {
          dedupeKey = `${method} ${reqUrl}#gql:${postMeta.graphqlOperationName ?? shortBodyHash(postMeta.requestBody ?? '')}`;
        } else if (postMeta.requestBody) {
          dedupeKey = `${method} ${reqUrl}#body:${shortBodyHash(postMeta.requestBody)}`;
        }
      }
      if (seenApiKeys.has(dedupeKey)) return;
      seenApiKeys.add(dedupeKey);

      const observedQueryParams = extractObservedQueryParams(reqUrl);
      const endpoint: CapturedApiEndpoint = {
        url: reqUrl,
        method,
        statusCode: status,
        contentType: contentType.split(';')[0].trim(),
        ...(observedQueryParams ? { queryParams: observedQueryParams } : {}),
        ...(postMeta.requestBody ? { requestBody: postMeta.requestBody } : {}),
        ...(safeReqHeaders ? { requestHeaders: safeReqHeaders } : {}),
        ...(postMeta.isGraphql ? { isGraphql: true } : {}),
        ...(postMeta.graphqlOperationName
          ? { graphqlOperationName: postMeta.graphqlOperationName }
          : {}),
        ...(postMeta.graphqlVariables ? { graphqlVariables: postMeta.graphqlVariables } : {}),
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
          if (meta.itemsJsonPath !== undefined) {
            endpoint.itemsJsonPath = meta.itemsJsonPath;
          }
          if (meta.itemCountHint !== undefined) {
            endpoint.itemCountHint = meta.itemCountHint;
          }
          if (meta.sampleKeys && meta.sampleKeys.length > 0) {
            endpoint.sampleKeys = meta.sampleKeys;
          }
          if (meta.sampleItems && meta.sampleItems.length > 0) {
            endpoint.sampleItems = meta.sampleItems;
          }
        } catch {
          void 0;
        }
      })();
      captureTasks.push(inspectTask);
    });

    const navigate = async (
      targetUrl: string,
      navTimeoutMs: number,
    ): Promise<PlaywrightResponse | null> => {
      let navResponse: PlaywrightResponse | null = null;
      let currentNavUrl = targetUrl;
      let navHops = 0;

      while (true) {
        pendingRedirectUrl = null;
        try {
          if (currentNavUrl.includes('#')) await page.goto('about:blank');
          navResponse = await page.goto(currentNavUrl, {
            waitUntil: 'domcontentloaded',
            timeout: navTimeoutMs,
          });
        } catch (err) {
          if (ssrfNavigationError) {
            throw ssrfNavigationError;
          }
          if (pendingRedirectUrl) {
            if (navHops >= MAX_NAV_REDIRECT_HOPS) {
              throw new Error(`Too many redirects (exceeded ${MAX_NAV_REDIRECT_HOPS} hops)`);
            }
            navHops++;
            currentNavUrl = pendingRedirectUrl;
            continue;
          }
          throw err;
        }

        if (ssrfNavigationError) {
          throw ssrfNavigationError;
        }
        if (pendingRedirectUrl) {
          if (navHops >= MAX_NAV_REDIRECT_HOPS) {
            throw new Error(`Too many redirects (exceeded ${MAX_NAV_REDIRECT_HOPS} hops)`);
          }
          navHops++;
          currentNavUrl = pendingRedirectUrl;
          continue;
        }
        break;
      }

      navigation = undefined;
      return navResponse;
    };

    const startAct = () => {
      navigation = undefined;
      pendingRedirectUrl = null;
      hasActed = true;
      hasSent = false;
    };

    const isChanging = () => changes.some(isOpen);

    const waitUntilQuiet = async (timeoutMs: number, mustSend: boolean): Promise<void> => {
      const startedAt = Date.now();
      const deadline = startedAt + timeoutMs;
      const quietMs = Math.min(mustSend ? SEND_QUIET_MS : NAV_START_MS, timeoutMs / 2);
      const isWaiting = () => {
        if ((navigation && isOpen(navigation)) || isChanging()) return true;
        if (mustSend && !hasSent) return Date.now() < startedAt + Math.min(SEND_START_MS, timeoutMs / 2);
        return Date.now() < Math.max(startedAt, endedAt) + quietMs;
      };
      while (isWaiting() && Date.now() < deadline && !pendingRedirectUrl && !ssrfNavigationError) {
        await wait(20);
      }
      if (ssrfNavigationError) throw ssrfNavigationError;
      if (mustSend && !hasSent) {
        throw new Error('unlatch did not see the website send anything after the last step.');
      }
    };

    const openAnswer = async (timeoutMs: number): Promise<SentRequest | undefined> => {
      const last = navigation;
      navigation = undefined;
      if (last && pendingRedirectUrl) {
        const answer = await navigate(pendingRedirectUrl, timeoutMs).catch((err: Error) => {
          throw err.message.startsWith('page.goto')
            ? new Error('The page with the answer did not open.')
            : err;
        });
        last.status = answer?.status();
      }
      return last;
    };

    const followAnswer = async (timeoutMs: number, mustSend: boolean): Promise<number | undefined> => {
      const deadline = Date.now() + timeoutMs;
      await waitUntilQuiet(timeoutMs, mustSend);
      const last = await openAnswer(timeoutMs);
      while (isChanging() && Date.now() < deadline) await wait(20);
      const statuses = [...changes, ...(last ? [last] : [])].map(({ status }) => status);
      if (statuses.includes(undefined)) throw new Error('The site did not answer');
      if (last) await page.waitForLoadState('domcontentloaded', { timeout: timeoutMs });
      const failed = [...pages, ...changes].find(({ status = 0 }) => status >= 400);
      return failed?.status ?? statuses.at(-1);
    };

    const settle = (timeoutMs: number, mustSend = false): Promise<number | undefined> =>
      Promise.race([
        followAnswer(timeoutMs, mustSend),
        wait(timeoutMs, undefined, { ref: false }).then(() => {
          throw new Error('The site did not answer in time');
        }),
      ]);

    const session: PooledPageSession = {
      page,
      navigate,
      startAct,
      settle,
      hasOpenedWindow: () => openedWindow,
      getCapturedApis: () => capturedApis.slice(0, maxCapture),
      getCapturedHtmlFragments: () => capturedHtmlFragments.slice(0, MAX_HTML_FRAGMENTS),
      flushCaptureTasks: async (flushTimeoutMs = 400) => {
        if (captureTasks.length > 0) {
          await Promise.race([
            Promise.allSettled(captureTasks),
            new Promise<void>((resolve) => setTimeout(resolve, flushTimeoutMs)),
          ]);
        }
      },
      untilBuilt: async (budgetMs, dataPatienceMs) => {
        const deadline = Date.now() + budgetMs;
        const isBuilding = () => [...building.values()].some((since) => Date.now() - since < dataPatienceMs);
        for (let quietSince = Date.now(); Date.now() < deadline && Date.now() - quietSince < 500; ) {
          if (isBuilding()) quietSince = Date.now();
          await wait(100);
        }
      },
      getSsrfError: () => ssrfNavigationError,
    };

    return await runner(session);
  } finally {
    if (context) {
      await context.close().catch(() => undefined);
    }
    relay?.close();
    activeContexts = Math.max(0, activeContexts - 1);
    scheduleIdleClose();
  }
}

const PLACEHOLDERS_GONE_EXPR = `[...document.querySelectorAll('[class*="skeleton" i], [class*="shimmer" i]')].filter((el) => !el.textContent.trim() && el.getClientRects().length > 0).length < 5`;

const MAX_REQUESTS_PER_HOST = 6;

const MARK_UNSHOWN_EXPR = `(() => {
  const isShown = (el) => {
    if (/^(script|style|template|noscript)$/i.test(el.tagName)) return false;
    const isVisible = el.checkVisibility({ visibilityProperty: true });
    if (/^(details|svg)$/i.test(el.tagName)) return isVisible;
    const holdsShown = [...el.children].filter(isShown).length > 0;
    if (isVisible || holdsShown) return true;
    if (el.textContent.trim() && !el.querySelector('script')) el.hidden = true;
    return false;
  };
  isShown(document.body);
})()`;

const SHADOW_ROOTS_AS_HTML_EXPR = `(() => {
  if (![...document.querySelectorAll('*')].some((el) => el.shadowRoot)) return null;
  const inert = document.implementation.createHTMLDocument('');
  const fill = (source, target) => {
    for (let i = 0; i < source.children.length; i++) fill(source.children[i], target.children[i]);
    if (!source.shadowRoot) return;
    const holder = inert.createElement('div');
    holder.setAttribute('data-shadow-root', '');
    for (const child of source.shadowRoot.children) {
      const copy = inert.importNode(child, true);
      holder.appendChild(copy);
      fill(child, copy);
    }
    target.appendChild(holder);
  };
  const root = inert.importNode(document.documentElement, true);
  fill(document.documentElement, root);
  return '<!DOCTYPE html>' + root.outerHTML;
})()`;

export async function fetchWithHeadlessBrowser(
  rawUrl: string,
  opts: HeadlessFetchOptions = {},
): Promise<HeadlessFetchResult> {
  const parsedInitial = await assertSafeResolvedUrl(rawUrl, {
    allowLocalhost: opts.allowLocalhost,
    lookupImpl: opts.lookupImpl,
  });
  const timeoutMs = opts.timeoutMs ?? 15000;
  const scrollPasses = Math.max(1, Math.min(5, Math.floor(opts.scrollPasses ?? 1)));

  return withPooledPlaywrightPage(
    {
      initialUrl: parsedInitial,
      timeoutMs,
      headers: opts.headers,
      allowLocalhost: opts.allowLocalhost,
      storageState: opts.storageState,
      maxCapture: opts.maxCapture,
      lookupImpl: opts.lookupImpl,
      checkUrl: opts.checkUrl,
    },
    async (session) => {
      const { page } = session;
      const fetchStartedAt = Date.now();
      const navResponse = await session.navigate(parsedInitial.toString(), timeoutMs);

      const hydrationBudgetMs = Math.min(3000, Math.max(800, Math.floor(timeoutMs * 0.25)));
      await page
        .waitForFunction(HYDRATION_CHECK_EXPR, undefined, { timeout: hydrationBudgetMs })
        .catch(() => undefined);

      const idleBudgetMs = Math.min(8000, Math.max(350, Math.floor(timeoutMs * 0.3)));
      const settleBudgetMs = () => timeoutMs - (Date.now() - fetchStartedAt) - 2000;
      await page
        .waitForLoadState('networkidle', { timeout: idleBudgetMs })
        .catch(() => session.untilBuilt(settleBudgetMs(), idleBudgetMs));

      if (typeof page.evaluate === 'function') {
        let prevScrollY = -1;
        for (let pass = 0; pass < scrollPasses; pass++) {
          const scrollRemainingMs = Math.max(0, timeoutMs - (Date.now() - fetchStartedAt));
          if (scrollRemainingMs < 150) break;

          const targetY = (pass + 1) * 1200;
          const currentY = await page
            .evaluate(
              `(() => {
                const maxH = (document.body && document.body.scrollHeight) || 0;
                const y = Math.min(maxH, ${targetY});
                window.scrollTo(0, y);
                return window.scrollY || y;
              })()`,
            )
            .catch(() => undefined);

          const scrollSettleMs = Math.min(250, Math.max(50, scrollRemainingMs - 50));
          await new Promise<void>((resolve) => setTimeout(resolve, scrollSettleMs));

          const postScrollIdleMs = Math.min(
            400,
            Math.max(0, timeoutMs - (Date.now() - fetchStartedAt)),
          );
          if (postScrollIdleMs >= 100) {
            await page
              .waitForLoadState('networkidle', { timeout: postScrollIdleMs })
              .catch(() => undefined);
          }

          if (typeof currentY === 'number') {
            if (pass > 0 && currentY <= prevScrollY) {
              break;
            }
            prevScrollY = currentY;
          }
        }
      }

      await page
        .waitForFunction(PLACEHOLDERS_GONE_EXPR, undefined, { timeout: Math.max(idleBudgetMs, settleBudgetMs()) })
        .catch(() => undefined);

      await session.flushCaptureTasks(400);

      const finalUrl = page.url() || parsedInitial.toString();
      await assertSafeResolvedUrl(finalUrl, {
        allowLocalhost: opts.allowLocalhost,
        lookupImpl: opts.lookupImpl,
      });

      if (opts.waitForSelector && opts.waitForSelector !== ':scope' && typeof page.waitForSelector === 'function') {
        try {
          await page.waitForSelector(opts.waitForSelector, { timeout: 10000 });
        } catch {
          void 0;
        }
      }

      await page.evaluate?.(MARK_UNSHOWN_EXPR).catch(() => undefined);
      const withShadowRoots = await page.evaluate?.(SHADOW_ROOTS_AS_HTML_EXPR).catch(() => undefined);
      const html = typeof withShadowRoots === 'string' ? withShadowRoots : await page.content();
      const statusCode = navResponse?.status() ?? 200;
      const capturedHtmlFragments = session.getCapturedHtmlFragments();

      return {
        html,
        finalUrl,
        statusCode,
        capturedApis: session.getCapturedApis(),
        ...(capturedHtmlFragments.length > 0 ? { capturedHtmlFragments } : {}),
      };
    },
  );
}
