import type { PlaywrightProxy } from '../proxy/proxyPool.js';
import type { PlaywrightStorageState } from '../store/sessionVault.js';
import { detectHeadlessEnvironment, type PlaywrightRoute, type PlaywrightSocket } from './headlessBrowser.js';

export interface VisibleRequest {
  url(): string;
  method(): string;
  resourceType(): string;
  headers(): Record<string, string>;
  postDataBuffer(): Buffer | null;
  sizes(): Promise<{ responseBodySize: number }>;
  response(): Promise<{ status(): number; headers(): Record<string, string>; body(): Promise<Buffer> } | null>;
}

export interface VisiblePage {
  goto(url: string, options?: { waitUntil?: string }): Promise<unknown>;
  on(event: 'close', listener: () => void): void;
}

export interface VisibleContext {
  on(event: 'requestfinished', listener: (request: VisibleRequest) => void): void;
  on(event: 'page', listener: (page: VisiblePage) => void): void;
  on(event: 'dialog', listener: () => void): void;
  route(pattern: string, handler: (route: PlaywrightRoute) => Promise<void>): Promise<void>;
  routeWebSocket(pattern: RegExp, handler: (socket: PlaywrightSocket) => Promise<void>): Promise<void>;
  newPage(): Promise<VisiblePage>;
  pages(): VisiblePage[];
  cookies(): Promise<PlaywrightStorageState['cookies']>;
  storageState(): Promise<PlaywrightStorageState>;
  close(): Promise<void>;
}

interface Browser {
  isConnected(): boolean;
  on(event: 'disconnected', listener: () => void): void;
  newContext(options: Record<string, unknown>): Promise<VisibleContext>;
  close(): Promise<void>;
}

export interface VisibleBrowser {
  browser: Browser;
  context: VisibleContext;
  page: VisiblePage;
  close(): Promise<void>;
}

export function windowProblem(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const { playwrightAvailable, browserAvailable } = detectHeadlessEnvironment();
  if (!playwrightAvailable) return 'playwright-core is not available.';
  if (!browserAvailable) return 'No browser was found. Install Microsoft Edge, Google Chrome or Chromium.';
  if (platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY) return 'There is no display to open a window on.';
  return undefined;
}

export async function openVisibleBrowser({
  storageState,
  proxy,
  headless = false,
}: { storageState?: PlaywrightStorageState; proxy?: PlaywrightProxy; headless?: boolean } = {}): Promise<VisibleBrowser> {
  const { playwrightAvailable, browserPath } = detectHeadlessEnvironment();
  if (!playwrightAvailable) throw new Error('playwright-core is not available.');
  const moduleName = 'playwright-core';
  const { chromium } = (await import(moduleName)) as {
    chromium?: { launch(options: Record<string, unknown>): Promise<Browser> };
  };
  if (!chromium) throw new Error('playwright-core chromium launcher is unavailable.');

  const browser = await chromium.launch({
    headless,
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
    ...(browserPath ? { executablePath: browserPath } : {}),
  });
  const close = () => browser.close().catch(() => undefined);
  try {
    const context = await browser.newContext({ storageState, proxy, viewport: null, serviceWorkers: 'block' });
    context.on('dialog', () => undefined);
    return { browser, context, page: await context.newPage(), close };
  } catch (err) {
    await close();
    throw err;
  }
}
