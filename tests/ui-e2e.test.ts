import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, type Web2McpApp } from '../src/server/app.js';
import {
  closeHeadlessBrowser,
  getHeadlessEnvironmentStatus,
} from '../src/server/discovery/fetcher.js';
import { createBlueprintStore } from '../src/server/store/blueprintStore.js';
import { discoverSite } from '../src/server/discovery/discoverSite.js';
import { NPM_PACKAGE_PUBLISHED } from '../src/shared/npmPackage.js';
import { openVisibleBrowser } from '../src/server/discovery/visibleBrowser.js';
import { requestMessage } from '../src/shared/requests.js';
import { findBranch, liveTools, TREE_LIMITS } from '../src/shared/siteTree.js';
import type { ActionRequest, ExecutionResult, SiteBlueprint, ToolSpec } from '../src/shared/types.js';
import { redesignedList, startCyclicSite, type CyclicSite } from './helpers/cyclicSite.js';
import { startLocalProxy, type LocalProxy } from './helpers/localProxy.js';
import { startOrderSite, type OrderSite } from './helpers/orderSite.js';
import { startRecordedSite, type RecordedSite } from './helpers/recordedSite.js';

interface PlaywrightLocator {
  first(): PlaywrightLocator;
  last(): PlaywrightLocator;
  nth(index: number): PlaywrightLocator;
  filter(options: { hasText?: string | RegExp }): PlaywrightLocator;
  locator(selector: string): PlaywrightLocator;
  getByRole(role: string, options?: { name?: string | RegExp; exact?: boolean }): PlaywrightLocator;
  getByText(text: string | RegExp, options?: { exact?: boolean }): PlaywrightLocator;
  getByPlaceholder(text: string | RegExp): PlaywrightLocator;
  click(options?: { timeout?: number }): Promise<void>;
  dblclick(options?: { delay?: number }): Promise<void>;
  check(options?: { timeout?: number }): Promise<void>;
  uncheck(options?: { timeout?: number }): Promise<void>;
  fill(value: string, options?: { timeout?: number }): Promise<void>;
  selectOption(value: string, options?: { timeout?: number }): Promise<string[]>;
  inputValue(options?: { timeout?: number }): Promise<string>;
  getAttribute(name: string, options?: { timeout?: number }): Promise<string | null>;
  waitFor(options?: { state?: 'visible' | 'hidden' | 'attached' | 'detached'; timeout?: number }): Promise<void>;
  textContent(options?: { timeout?: number }): Promise<string | null>;
  isVisible(): Promise<boolean>;
  isChecked(): Promise<boolean>;
  isDisabled(): Promise<boolean>;
  count(): Promise<number>;
  evaluate<T>(read: (element: Element) => T): Promise<T>;
  scrollIntoViewIfNeeded(): Promise<void>;
  boundingBox(): Promise<{ x: number; y: number; width: number; height: number } | null>;
}

interface PlaywrightFrameLocator {
  locator(selector: string): PlaywrightLocator;
}

interface PlaywrightDownload {
  suggestedFilename(): string;
  path(): Promise<string | null>;
}

interface PlaywrightRoute {
  abort(): Promise<void>;
  continue(): Promise<void>;
  fetch(): Promise<unknown>;
  fulfill(options: { response?: unknown; status?: number; json?: unknown }): Promise<void>;
}

interface PlaywrightPage {
  addInitScript(script: string): Promise<void>;
  on(event: 'console', listener: (msg: { type(): string; text(): string }) => void): void;
  on(event: 'pageerror', listener: (err: Error) => void): void;
  on(event: 'request', listener: (request: { url(): string }) => void): void;
  on(
    event: 'response',
    listener: (response: { status(): number; url(): string; text(): Promise<string> }) => void,
  ): void;
  goto(url: string, options?: { waitUntil?: string; timeout?: number }): Promise<unknown>;
  reload(options?: { waitUntil?: string; timeout?: number }): Promise<unknown>;
  locator(selector: string): PlaywrightLocator;
  frameLocator(selector: string): PlaywrightFrameLocator;
  getByRole(role: string, options?: { name?: string | RegExp; exact?: boolean }): PlaywrightLocator;
  getByText(text: string | RegExp, options?: { exact?: boolean }): PlaywrightLocator;
  getByPlaceholder(text: string | RegExp): PlaywrightLocator;
  getByLabel(text: string | RegExp): PlaywrightLocator;
  keyboard: {
    press(key: string): Promise<void>;
  };
  clock: {
    install(): Promise<void>;
    runFor(ms: number): Promise<void>;
  };
  mouse: {
    move(x: number, y: number): Promise<void>;
    click(x: number, y: number): Promise<void>;
    down(options: { clickCount: number }): Promise<void>;
    up(options: { clickCount: number }): Promise<void>;
  };
  waitForResponse(matches: (response: { url(): string }) => boolean): Promise<{ text(): Promise<string> }>;
  waitForEvent(event: 'download', options?: { timeout?: number }): Promise<PlaywrightDownload>;
  waitForTimeout(timeout: number): Promise<void>;
  setViewportSize(size: { width: number; height: number }): Promise<void>;
  route(url: string, handler: (route: PlaywrightRoute) => Promise<void>): Promise<void>;
  evaluate<T>(fn: () => T): Promise<Awaited<T>>;
  screenshot(options: { path: string; fullPage?: boolean }): Promise<Buffer>;
  close(): Promise<void>;
}

interface PlaywrightContext {
  newPage(): Promise<PlaywrightPage>;
  close(): Promise<void>;
}

interface PlaywrightBrowser {
  newContext(options?: { viewport?: { width: number; height: number }; acceptDownloads?: boolean }): Promise<PlaywrightContext>;
  close(): Promise<void>;
}

interface PlaywrightModule {
  chromium: {
    launch(options: Record<string, unknown>): Promise<PlaywrightBrowser>;
  };
}

async function saveShot(page: PlaywrightPage, name: string, fullPage = false): Promise<void> {
  const dir = process.env.WEB2MCP_E2E_SCREENSHOT_DIR;
  if (!dir) return;
  await fsp.mkdir(dir, { recursive: true });
  await page.screenshot({ path: path.join(dir, name), fullPage });
}

function branchesFound({ tree }: SiteBlueprint): string {
  const count = tree!.filter(({ parentId, state }) => parentId && state !== 'skipped').length;
  return `${count} ${count === 1 ? 'branch' : 'branches'} found.`;
}

async function assertNoHorizontalOverflow(page: PlaywrightPage, label: string): Promise<void> {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
    bodyScrollWidth: document.body.scrollWidth,
  }));
  expect(
    metrics.scrollWidth,
    `Horizontal overflow on ${label}: scrollWidth=${metrics.scrollWidth} > innerWidth=${metrics.innerWidth}`,
  ).toBeLessThanOrEqual(metrics.innerWidth);
  expect(
    metrics.bodyScrollWidth,
    `Body horizontal overflow on ${label}: bodyScrollWidth=${metrics.bodyScrollWidth} > innerWidth=${metrics.innerWidth}`,
  ).toBeLessThanOrEqual(metrics.innerWidth);
}

interface RecordedPage extends PlaywrightPage {
  evaluate<T>(run: () => T): Promise<Awaited<T>>;
  evaluate<T, A>(run: (argument: A) => T, argument: A): Promise<Awaited<T>>;
}

const openHidden: typeof openVisibleBrowser = (options) => openVisibleBrowser({ ...options, headless: true });
let openWindow = openHidden;

describe('Studio Web UI Real Playwright + Edge E2E & Mobile 390x844 Audit', () => {
  let tmpDir: string;
  let webApp: Web2McpApp;
  let server: http.Server;
  let baseUrl = '';
  let authTmpDir: string;
  let authApp: Web2McpApp;
  let authServer: http.Server;
  let authBaseUrl = '';
  let webhookServer: http.Server;
  let webhookUrl = '';
  const uiAuthToken = 'ui-e2e-unlock-token-v2';
  let browser: PlaywrightBrowser | null = null;

  beforeAll(async () => {
    const distIndex = path.resolve(process.cwd(), 'dist', 'web', 'index.html');
    expect(fs.existsSync(distIndex), 'dist/web/index.html must be built before UI E2E tests').toBe(true);

    const env = getHeadlessEnvironmentStatus();
    expect(env.ready).toBe(true);

    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'web2mcp-ui-e2e-'));
    const store = createBlueprintStore(tmpDir);
    webApp = createApp({
      store,
      allowLocalhost: true,
      webhookAllowLocalhost: true,
      startWatchdog: false,
      apiToken: '',
      openBrowser: (options) => openWindow(options),
    });
    server = http.createServer(webApp.app);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          baseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });

    webhookServer = http.createServer((_req, res) => {
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => {
      webhookServer.listen(0, '127.0.0.1', () => {
        const addr = webhookServer.address();
        if (addr && typeof addr === 'object') {
          webhookUrl = `http://127.0.0.1:${addr.port}/ui-hook`;
        }
        resolve();
      });
    });

    authTmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'web2mcp-ui-auth-e2e-'));
    const authStore = createBlueprintStore(authTmpDir);
    authApp = createApp({
      store: authStore,
      allowLocalhost: true,
      startWatchdog: false,
      apiToken: uiAuthToken,
    });
    authServer = http.createServer(authApp.app);
    await new Promise<void>((resolve) => {
      authServer.listen(0, '127.0.0.1', () => {
        const addr = authServer.address();
        if (addr && typeof addr === 'object') {
          authBaseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });

    const moduleName = 'playwright-core';
    const pw = (await import(moduleName)) as PlaywrightModule;
    browser = await pw.chromium.launch({
      headless: true,
      executablePath: env.browserPath,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
    });
  }, 30000);

  afterAll(async () => {
    if (browser) {
      await browser.close().catch(() => undefined);
      browser = null;
    }
    await webApp.close();
    await authApp.close();
    await closeHeadlessBrowser();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await new Promise<void>((resolve) => authServer.close(() => resolve()));
    await new Promise<void>((resolve) => webhookServer.close(() => resolve()));
    await fsp.rm(tmpDir, { recursive: true, force: true });
    await fsp.rm(authTmpDir, { recursive: true, force: true });
  }, 20000);

  it('completes full V2 desktop interactive workflow with zero console/page errors and verifies true 390x844 mobile layout across every view', async () => {
    expect(browser).not.toBeNull();

    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    let expectingIntentional502 = false;

    const desktopCtx = await browser!.newContext({
      viewport: { width: 1440, height: 900 },
      acceptDownloads: true,
    });
    const page = await desktopCtx.newPage();
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const text = msg.text();
        if (expectingIntentional502 && text.includes('status of 502')) {
          return;
        }
        consoleErrors.push(`[desktop console.error] ${text}`);
      }
    });
    page.on('pageerror', (err) => {
      pageErrors.push(`[desktop pageerror] ${err.message}`);
    });

    try {
      await page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });

      await page.locator('header').getByRole('button', { name: 'Discover Site' }).waitFor({ state: 'visible', timeout: 15000 });
      await page.locator('header').getByRole('button', { name: 'Discover Site' }).click();
      await page.getByText('Discover Website').waitFor({ state: 'visible', timeout: 10000 });
      await page.getByText(/Ready/i).first().waitFor({ state: 'visible', timeout: 10000 });

      await page.getByRole('button', { name: /Drift Lab Shop/i }).click();
      await page.locator('header').getByText(/\/lab-shop/i).waitFor({ state: 'visible', timeout: 20000 });
      const found = branchesFound((await webApp.store.getSite('lab-shop'))!);
      await page.getByRole('status').getByText(new RegExp(` ${found}`)).waitFor({ state: 'visible', timeout: 5000 });

      await page.locator('[data-tool-name="list_products"]').click();
      await page.locator('#param-maxPages').waitFor({ state: 'visible', timeout: 10000 });
      await page.locator('#param-maxPages').fill('2');
      await page.getByRole('button', { name: 'Refresh', exact: true }).click();

      await page.getByText('16 items').waitFor({ state: 'visible', timeout: 15000 });
      await page.getByText('2 pages fetched').waitFor({ state: 'visible', timeout: 10000 });

      await page.getByRole('button', { name: 'OpenAPI', exact: true }).click();
      await page.getByText('"openapi": "3.1.0"').waitFor({ state: 'visible', timeout: 10000 });

      await page.getByRole('button', { name: 'Antigravity', exact: true }).click();
      await page.getByText('/mcp/lab-shop').first().waitFor({ state: 'visible', timeout: 10000 });
      await page.getByText(NPM_PACKAGE_PUBLISHED ? /Instant CLI:.*npx -y unlatch mcp/ : /Instant CLI:.*index\.js.* mcp /).first().waitFor({ state: 'visible', timeout: 10000 });

      await page.evaluate(() => {
        document.querySelector('main')?.scrollTo(0, 0);
      });
      await saveShot(page, 'ui-desktop-playground.png');

      await page.locator('header nav').getByRole('button', { name: /Drift Lab/i }).click();
      await page.getByRole('button', { name: /Shop Catalog/i }).waitFor({ state: 'visible', timeout: 10000 });
      await page.getByRole('button', { name: /Jobs Board/i }).waitFor({ state: 'visible', timeout: 10000 });
      await page.getByRole('button', { name: /JS-Rendered SPA/i }).waitFor({ state: 'visible', timeout: 10000 });

      await page.getByRole('button', { name: /Hashed Classes/i }).click();
      await page.getByText('(shop @ v2)').waitFor({ state: 'visible', timeout: 10000 });

      expectingIntentional502 = true;
      await page.getByRole('button', { name: 'Test Without Healing' }).click();
      await page.getByText('Without Self-Healing').waitFor({ state: 'visible', timeout: 15000 });
      expectingIntentional502 = false;

      await page.getByRole('button', { name: /Invoke & Watch Self-Heal/i }).click();
      await page.getByText('Auto-Healed Successfully').waitFor({ state: 'visible', timeout: 15000 });

      await page.locator('header nav').getByRole('button', { name: /Self-Heal Log/i }).click();
      await page.getByRole('heading', { name: 'Self-Heal Log' }).waitFor({ state: 'visible', timeout: 10000 });
      await page.getByText('Canary Verified').first().waitFor({ state: 'visible', timeout: 10000 });
      await page.getByText(/Selector Diffs \(/).first().waitFor({ state: 'visible', timeout: 10000 });
      await saveShot(page, 'ui-desktop-heal-timeline.png');

      await page.getByRole('button', { name: 'Rollback', exact: true }).first().click();
      await page.getByRole('button', { name: 'Rollback Blueprint', exact: true }).click();
      await page.getByText(/Active blueprint is now v3/i).waitFor({ state: 'visible', timeout: 10000 });

      await page.locator('header').getByRole('button', { name: 'Discover Site' }).click();
      await page.getByText('Discover Website').waitFor({ state: 'visible', timeout: 10000 });
      await page.getByRole('button', { name: /JS-Rendered SPA/i }).click();
      await page.locator('header').getByText(/\/lab-spa/i).waitFor({ state: 'visible', timeout: 25000 });

      await page.locator('[data-tool-name="fetch_catalog_api"]').click();
      await page.getByText('Direct JSON API').first().waitFor({ state: 'visible', timeout: 10000 });
      await page.getByRole('button', { name: 'Refresh', exact: true }).click();
      await page.getByText('10 items').first().waitFor({ state: 'visible', timeout: 15000 });
      await saveShot(page, 'ui-v2-desktop-playground-json-api.png');

      await page.locator('header nav').getByRole('button', { name: /Blueprint/i }).click();
      await page.getByRole('heading', { name: 'Drift Lab SPA' }).waitFor({ state: 'visible', timeout: 10000 });
      await page.getByText('Headless JS').first().waitFor({ state: 'visible', timeout: 10000 });
      await page.getByText('Session Vault').first().waitFor({ state: 'visible', timeout: 10000 });
      await page.getByText('No Saved Session').first().waitFor({ state: 'visible', timeout: 10000 });
      await page.getByText(/web2mcp login/).first().waitFor({ state: 'visible', timeout: 10000 });
      await page.getByText('Captured XHR / JSON APIs').waitFor({ state: 'visible', timeout: 10000 });
      await page.getByText(/\/lab\/spa\/api\/catalog/).first().waitFor({ state: 'visible', timeout: 10000 });
      await page.getByText('Direct HTTP Verified').first().waitFor({ state: 'visible', timeout: 10000 });
      await page.getByText('Direct JSON API').first().waitFor({ state: 'visible', timeout: 10000 });

      const promotedBtn = page.getByRole('button', { name: 'Promoted', exact: true });
      await promotedBtn.waitFor({ state: 'visible', timeout: 10000 });
      expect(await promotedBtn.isDisabled()).toBe(true);
      await saveShot(page, 'ui-v2-desktop-blueprint-apis.png');

      await page.getByLabel('Delete tool fetch_catalog_api').click();
      await page.getByRole('button', { name: 'Delete Tool', exact: true }).click();
      const promoteBtn = page.getByRole('button', { name: /Promote to Direct API Tool/i });
      await promoteBtn.waitFor({ state: 'visible', timeout: 10000 });
      await promoteBtn.click();
      await page.getByRole('button', { name: 'Promoted', exact: true }).waitFor({ state: 'visible', timeout: 15000 });
      await page.getByText('Direct JSON API').first().waitFor({ state: 'visible', timeout: 10000 });

      await page.getByRole('button', { name: 'Add Custom Tool' }).click();
      await page.getByPlaceholder('list_featured_items').fill('get_spa_heading');
      await page.getByPlaceholder('field_name (e.g. title)').fill('heading');
      await page.getByPlaceholder('CSS selector (e.g. h2)').fill('h1');
      await page.getByRole('button', { name: 'Save Custom Tool' }).click();
      await page.getByText('get_spa_heading').first().waitFor({ state: 'visible', timeout: 10000 });

      const spaSiteResp = (await (await fetch(`${baseUrl}/api/sites`)).json()) as {
        sites: Array<{ slug: string; url: string }>;
      };
      const spaSlug = spaSiteResp.sites.find((s) => s.url.includes('/lab/spa'))?.slug;
      expect(spaSlug).toBeTruthy();

      const seedField = {
        name: 'title',
        description: 'Title',
        strategy: 'json_api',
        selector: 'title',
        jsonPath: 'title',
        fallbackSelectors: [],
        valueType: 'text',
        required: true,
        fingerprint: {
          valueType: 'text',
          lengthMin: 3,
          lengthMax: 80,
          lengthAvg: 24,
          semanticTokens: ['title'],
          preferredTags: ['h2'],
          attributeHints: [],
          structuralDepth: 2,
          sampleValues: ['ArcPulse'],
        },
      };

      const v3SeedTools = [
        {
          id: 'tool_ui_gql',
          name: 'query_gadgets_graphql',
          description: 'GraphQL catalog query',
          kind: 'collection',
          method: 'POST',
          urlTemplate: `${baseUrl}/lab/spa/graphql`,
          sourceMode: 'json_api',
          isGraphql: true,
          itemsJsonPath: 'data.gadgets.edges',
          params: [],
          fields: [seedField],
        },
        {
          id: 'tool_ui_post',
          name: 'search_gadgets_post',
          description: 'POST JSON API query',
          kind: 'collection',
          method: 'POST',
          urlTemplate: `${baseUrl}/lab/spa/api/catalog`,
          sourceMode: 'json_api',
          itemsJsonPath: 'items',
          params: [],
          fields: [seedField],
        },
        {
          id: 'tool_ui_action',
          name: 'click_featured_action',
          description: 'Interactive action macro',
          kind: 'action',
          method: 'GET',
          urlTemplate: `${baseUrl}/lab/spa`,
          sourceMode: 'html',
          actionSteps: [{ type: 'click', selector: 'button[data-action="load-featured"]' }],
          params: [],
          fields: [{ ...seedField, strategy: 'css', selector: '.gadget-title' }],
        },
      ];

      for (const seedTool of v3SeedTools) {
        const res = await fetch(`${baseUrl}/api/sites/${spaSlug}/tools`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(seedTool),
        });
        expect(res.status).toBe(201);
      }

      await page.reload({ waitUntil: 'domcontentloaded', timeout: 20000 });
      await page.getByLabel('Select site').waitFor({ state: 'visible', timeout: 15000 });
      await page.getByLabel('Select site').click();
      await page.getByRole('menu', { name: 'Registered sites' }).getByText(`/${spaSlug}`).first().waitFor({ state: 'visible', timeout: 15000 });
      await page.getByRole('menu', { name: 'Registered sites' }).getByText(`/${spaSlug}`).first().click();
      await page.locator('header nav').getByRole('button', { name: /Blueprint/i }).click();
      await page.getByText('GraphQL').first().waitFor({ state: 'visible', timeout: 10000 });
      await page.getByText('POST API').first().waitFor({ state: 'visible', timeout: 10000 });
      await page.getByText('Action Macro').first().waitFor({ state: 'visible', timeout: 10000 });

      await page.locator('header nav').getByRole('button', { name: /Drift Lab/i }).click();
      await page.getByRole('button', { name: /JS-Rendered SPA/i }).click();
      await page.getByText('(spa @ v1)').waitFor({ state: 'visible', timeout: 10000 });
      await page.getByRole('button', { name: /Invoke & Watch Self-Heal/i }).click();
      await page.getByText('Healthy Extraction').waitFor({ state: 'visible', timeout: 20000 });

      await page.locator('header nav').getByRole('button', { name: /Settings/i }).click();
      await page.getByText('Headless Browser Engine').waitFor({ state: 'visible', timeout: 10000 });
      await page.getByText(/Playwright \+ .+ Ready/i).waitFor({ state: 'visible', timeout: 10000 });
      await page.getByText('Security & Access').waitFor({ state: 'visible', timeout: 10000 });
      await page.getByText('Localhost Only').waitFor({ state: 'visible', timeout: 10000 });
      await page.getByText('Open on Loopback').waitFor({ state: 'visible', timeout: 10000 });

      const providerSelect = page.locator('form select').first();
      await providerSelect.selectOption('openrouter');
      const modelInput = page.getByPlaceholder('deepseek/deepseek-v4.1-flash-1214');
      await modelInput.waitFor({ state: 'visible', timeout: 10000 });
      expect(await modelInput.inputValue()).toBe('deepseek/deepseek-v4.1-flash-1214');
      const baseUrlInput = page.getByPlaceholder('https://openrouter.ai/api/v1');
      await baseUrlInput.waitFor({ state: 'visible', timeout: 10000 });
      expect(await baseUrlInput.inputValue()).toBe('https://openrouter.ai/api/v1');

      const deepseekChip = page.getByRole('button', {
        name: 'deepseek/deepseek-v4.1-flash-1214',
        exact: true,
      });
      const kimiChip = page.getByRole('button', {
        name: 'moonshotai/kimi-k3.2-flash',
        exact: true,
      });
      const providerOnlyInput = page.getByPlaceholder('together/spot');
      const allowFallbacksCheckbox = page.getByLabel(/Allow Fallbacks/i);
      const reasoningCheckbox = page.getByLabel(/Reasoning Mode/i);

      await deepseekChip.waitFor({ state: 'visible', timeout: 10000 });
      await kimiChip.waitFor({ state: 'visible', timeout: 10000 });
      await providerOnlyInput.waitFor({ state: 'visible', timeout: 10000 });
      await allowFallbacksCheckbox.waitFor({ state: 'visible', timeout: 10000 });
      await reasoningCheckbox.waitFor({ state: 'visible', timeout: 10000 });

      expect(await providerOnlyInput.inputValue()).toBe('together/spot');
      expect(await allowFallbacksCheckbox.isChecked()).toBe(false);
      expect(await reasoningCheckbox.isChecked()).toBe(true);

      await kimiChip.click();
      expect(await modelInput.inputValue()).toBe('moonshotai/kimi-k3.2-flash');
      expect(await providerOnlyInput.inputValue()).toBe('');
      expect(await allowFallbacksCheckbox.isChecked()).toBe(true);

      await deepseekChip.click();
      expect(await modelInput.inputValue()).toBe('deepseek/deepseek-v4.1-flash-1214');
      expect(await providerOnlyInput.inputValue()).toBe('together/spot');
      expect(await allowFallbacksCheckbox.isChecked()).toBe(false);
      expect(await reasoningCheckbox.isChecked()).toBe(true);
      await saveShot(page, 'ui-v2-desktop-settings-openrouter-security.png');

      const respectRobots = page.getByRole('checkbox', { name: 'Respect robots.txt' });
      expect(await respectRobots.isChecked()).toBe(false);
      expect(await page.getByText(/Health checks and pages you open yourself are not affected/).isVisible()).toBe(true);
      expect(await page.getByText(/over 1,000 rules or 500 KB\), agents stay off the whole site/).isVisible()).toBe(true);
      await respectRobots.check();
      await page.getByRole('button', { name: /Save Settings/i }).click();
      await page.waitForTimeout(300);
      const savedOr = (await (await fetch(`${baseUrl}/api/settings`)).json()) as {
        respectRobots?: boolean;
        llm: { provider: string; baseUrl?: string };
      };
      expect(savedOr.llm.provider).toBe('openrouter');
      expect(savedOr.respectRobots).toBe(true);
      expect(savedOr.llm.baseUrl).toBe('https://openrouter.ai/api/v1');

      await providerSelect.selectOption('openai');
      const openaiBaseUrlInput = page.locator('form input[type="text"]').nth(1);
      expect(await openaiBaseUrlInput.inputValue()).toBe('');
      await page.getByRole('button', { name: /Save Settings/i }).click();
      await page.waitForTimeout(300);
      const savedOpenai = (await (await fetch(`${baseUrl}/api/settings`)).json()) as {
        llm: { provider: string; baseUrl?: string };
      };
      expect(savedOpenai.llm.provider).toBe('openai');
      expect(savedOpenai.llm.baseUrl).toBeUndefined();

      await respectRobots.uncheck();
      await providerSelect.selectOption('none');
      await page.getByRole('button', { name: /Save Settings/i }).click();
      await page.waitForTimeout(200);

      await page.getByText('Drift Alert Webhooks').waitFor({ state: 'visible', timeout: 10000 });
      const webhookUrlInput = page.getByPlaceholder('https://hooks.example.com/web2mcp');
      await webhookUrlInput.fill(webhookUrl);
      const webhookSecretInput = page.getByPlaceholder(/Optional HMAC secret/i);
      await webhookSecretInput.fill('ui-e2e-webhook-secret');
      await page.getByLabel(/On Auto-Heal/i).waitFor({ state: 'visible', timeout: 10000 });
      await page.getByLabel(/On Failure/i).waitFor({ state: 'visible', timeout: 10000 });
      await page.getByLabel(/On Auth Expired/i).waitFor({ state: 'visible', timeout: 10000 });
      await page.getByRole('button', { name: /Save Settings/i }).click();
      await page.waitForTimeout(300);

      await page.getByRole('button', { name: /Send Test Ping/i }).click();
      await page.getByText('Test ping delivered').waitFor({ state: 'visible', timeout: 10000 });
      await page.getByText('HTTP 200').first().waitFor({ state: 'visible', timeout: 10000 });

      webApp.setLabVersion('shop', 'v1');
      await page.getByLabel('Select site').click();
      await page.getByRole('menu', { name: 'Registered sites' }).getByText('/lab-shop').first().click();
      await page.locator('header nav').getByRole('button', { name: /Blueprint/i }).click();
      await page.getByRole('heading', { name: 'Drift Lab Shop' }).waitFor({ state: 'visible', timeout: 10000 });

      await page.getByRole('button', { name: /Visual Field Picker/i }).click();
      await page.getByText('Visual Field Picker — Drift Lab Shop').waitFor({ state: 'visible', timeout: 10000 });
      const pickerIframe = page.locator('iframe[title="Visual Field Picker"]');
      await pickerIframe.waitFor({ state: 'visible', timeout: 15000 });
      expect(await pickerIframe.getAttribute('sandbox')).toBe('allow-scripts');

      const pickerFrame = page.frameLocator('iframe[title="Visual Field Picker"]');
      await pickerFrame.locator('.product-link').first().waitFor({ state: 'visible', timeout: 15000 });
      await pickerFrame.locator('.product-link').first().click();
      await page.waitForTimeout(150);
      const childSelector = await page.locator('#picker-field-selector').inputValue();
      expect(childSelector.length).toBeGreaterThan(0);

      const parentBtn = page.getByRole('button', { name: 'Parent', exact: true });
      await parentBtn.waitFor({ state: 'visible', timeout: 5000 });
      expect(await parentBtn.isDisabled()).toBe(false);
      await parentBtn.click();
      await page.waitForTimeout(150);
      const expandedSelector = await page.locator('#picker-field-selector').inputValue();
      expect(expandedSelector).not.toBe(childSelector);

      const undoBtn = page.getByRole('button', { name: /^Undo/ });
      expect(await undoBtn.isDisabled()).toBe(false);
      await undoBtn.click();
      await page.waitForTimeout(150);
      const revertedSelector = await page.locator('#picker-field-selector').inputValue();
      expect(revertedSelector).toBe(childSelector);

      await pickerFrame.locator('.product-stock').first().click();

      await page.getByText('Live Sample Preview').waitFor({ state: 'visible', timeout: 10000 });
      await page.getByText(/10 matches/i).first().waitFor({ state: 'visible', timeout: 10000 });
      const populatedSelector = await page.locator('#picker-field-selector').inputValue();
      expect(populatedSelector.length).toBeGreaterThan(0);

      await page.locator('#picker-field-name').fill('picked_stock_status');
      await page.getByRole('button', { name: /^Add Field$/ }).click();
      await page.getByText('picked_stock_status').first().waitFor({ state: 'visible', timeout: 10000 });
      await page.getByRole('button', { name: /Save Tool to Blueprint/i }).click();
      await page.getByText('Visual Field Picker — Drift Lab Shop').waitFor({ state: 'hidden', timeout: 15000 });
      await page.getByText('picked_stock_status').first().waitFor({ state: 'visible', timeout: 10000 });

      await page.getByRole('button', { name: /Export Standalone MCP/i }).click();
      await page.getByText('Export Standalone MCP Server').waitFor({ state: 'visible', timeout: 10000 });
      for (const tabName of ['server.mjs', 'Dockerfile', 'blueprint.json', '.env.example', 'README.md']) {
        await page.getByRole('button', { name: tabName, exact: true }).waitFor({ state: 'visible', timeout: 10000 });
      }
      await page.getByRole('button', { name: 'Dockerfile', exact: true }).click();
      await page.getByText('FROM node:22-alpine').first().waitFor({ state: 'visible', timeout: 10000 });
      await page.getByRole('button', { name: 'blueprint.json', exact: true }).click();
      await page.getByText('"slug": "lab-shop"').first().waitFor({ state: 'visible', timeout: 10000 });

      const downloadPromise = page.waitForEvent('download', { timeout: 10000 });
      await page.getByRole('button', { name: 'Download .zip', exact: true }).click();
      const zipDownload = await downloadPromise;
      expect(zipDownload.suggestedFilename()).toMatch(/\.zip$/);

      await page.getByRole('button', { name: 'Close modal' }).click();
      await page.getByText('Export Standalone MCP Server').waitFor({ state: 'hidden', timeout: 10000 });

      const codeModeSwitch = page.getByRole('switch', { name: 'Toggle MCP Code Mode' });
      await codeModeSwitch.waitFor({ state: 'visible', timeout: 10000 });
      await codeModeSwitch.click();
      await page.getByText('MCP Code Mode enabled').first().waitFor({ state: 'visible', timeout: 10000 });

      await page.keyboard.press('Control+k');
      const paletteDialog = page.getByRole('dialog', { name: 'Command Palette' });
      await paletteDialog.waitFor({ state: 'visible', timeout: 10000 });
      const paletteInput = page.getByPlaceholder('Search sites, tools, or actions…');
      await paletteInput.fill('Drift Lab Shop');
      await paletteDialog.getByText('Open Playground for /lab-shop').first().waitFor({ state: 'visible', timeout: 5000 });
      await page.keyboard.press('Escape');
      await paletteDialog.waitFor({ state: 'hidden', timeout: 5000 });

      await page.keyboard.press('Control+k');
      await paletteDialog.waitFor({ state: 'visible', timeout: 5000 });
      await paletteInput.fill('list_products');
      await page.keyboard.press('Enter');
      await paletteDialog.waitFor({ state: 'hidden', timeout: 5000 });
      await page.getByRole('heading', { name: 'list_products' }).waitFor({ state: 'visible', timeout: 10000 });

      await page.getByRole('button', { name: /Code Mode/i }).first().click();
      const codeEditor = page.locator('#codemode-script-editor');
      await codeEditor.waitFor({ state: 'visible', timeout: 10000 });
      await codeEditor.fill(
        `const res = await site.list_products({ limit: 4 });\nconsole.log('sliced', res.itemCount);\nreturn { count: res.itemCount, topTwo: res.data.slice(0, 2).map((p) => p.title) };`,
      );
      await page.getByRole('button', { name: 'Run Code', exact: true }).click();
      await page.getByText('Tool Calls Timeline').waitFor({ state: 'visible', timeout: 15000 });
      await page.getByText('1 tool call').waitFor({ state: 'visible', timeout: 10000 });
      await page.getByText('"topTwo"').first().waitFor({ state: 'visible', timeout: 10000 });
    } finally {
      await desktopCtx.close();
    }

    webApp.setLabVersion('shop', 'v1');
    webApp.setLabVersion('spa', 'v1');

    const mobileCtx = await browser!.newContext({ viewport: { width: 390, height: 844 } });
    const mobilePage = await mobileCtx.newPage();
    mobilePage.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(`[mobile console.error] ${msg.text()}`);
      }
    });
    mobilePage.on('pageerror', (err) => {
      pageErrors.push(`[mobile pageerror] ${err.message}`);
    });

    async function openMobileNavAndClick(tabRegex: RegExp): Promise<void> {
      await mobilePage.getByLabel('Open navigation').click();
      await mobilePage.locator('aside nav').getByRole('button', { name: tabRegex }).click();
      await mobilePage.waitForTimeout(250);
    }

    try {
      await mobilePage.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
      await mobilePage.getByRole('button', { name: 'Refresh', exact: true }).waitFor({ state: 'visible', timeout: 15000 });
      await mobilePage.getByRole('button', { name: 'Refresh', exact: true }).click();
      await mobilePage.getByText('Success').waitFor({ state: 'visible', timeout: 15000 });
      await mobilePage.waitForTimeout(200);
      await assertNoHorizontalOverflow(mobilePage, 'mobile 390x844 Playground');

      await mobilePage.getByRole('button', { name: /Code Mode/i }).first().click();
      await mobilePage.locator('#codemode-script-editor').waitFor({ state: 'visible', timeout: 10000 });
      await mobilePage.waitForTimeout(150);
      await assertNoHorizontalOverflow(mobilePage, 'mobile 390x844 Playground Code Mode');

      await mobilePage.keyboard.press('Control+k');
      const mobilePalette = mobilePage.getByRole('dialog', { name: 'Command Palette' });
      await mobilePalette.waitFor({ state: 'visible', timeout: 5000 });
      await mobilePage.waitForTimeout(100);
      await assertNoHorizontalOverflow(mobilePage, 'mobile 390x844 CommandPalette');
      await mobilePage.keyboard.press('Escape');
      await mobilePalette.waitFor({ state: 'hidden', timeout: 5000 });

      await mobilePage.getByLabel('Open navigation').click();
      await mobilePage.locator('aside').last().getByText('/lab-spa').click();
      await mobilePage.getByLabel('Open navigation').click();
      await mobilePage.locator('aside nav').getByRole('button', { name: /Blueprint/i }).click();
      await mobilePage.waitForTimeout(250);
      await mobilePage.getByRole('heading', { name: 'Drift Lab SPA' }).waitFor({ state: 'visible', timeout: 10000 });
      await mobilePage.getByText('Session Vault').first().waitFor({ state: 'visible', timeout: 10000 });
      await mobilePage.getByText('Captured XHR / JSON APIs').waitFor({ state: 'visible', timeout: 10000 });
      await assertNoHorizontalOverflow(mobilePage, 'mobile 390x844 Blueprint');
      await saveShot(mobilePage, 'ui-v2-mobile-390-blueprint.png');

      await mobilePage.getByRole('button', { name: /Export Standalone MCP/i }).click();
      await mobilePage.getByText('Export Standalone MCP Server').waitFor({ state: 'visible', timeout: 10000 });
      await mobilePage.getByRole('button', { name: 'server.mjs', exact: true }).waitFor({ state: 'visible', timeout: 10000 });
      await mobilePage.waitForTimeout(150);
      await assertNoHorizontalOverflow(mobilePage, 'mobile 390x844 ExportPackageModal');
      await mobilePage.getByRole('button', { name: 'Close modal' }).click();
      await mobilePage.getByText('Export Standalone MCP Server').waitFor({ state: 'hidden', timeout: 10000 });

      await mobilePage.getByRole('button', { name: /Visual Field Picker/i }).click();
      await mobilePage.getByText(/Visual Field Picker —/).waitFor({ state: 'visible', timeout: 10000 });
      await mobilePage.locator('iframe[title="Visual Field Picker"]').waitFor({ state: 'visible', timeout: 15000 });
      await mobilePage.waitForTimeout(150);
      await assertNoHorizontalOverflow(mobilePage, 'mobile 390x844 VisualFieldPickerModal');
      await mobilePage.getByRole('button', { name: 'Close modal' }).click();
      await mobilePage.getByText(/Visual Field Picker —/).waitFor({ state: 'hidden', timeout: 10000 });

      await openMobileNavAndClick(/Self-Heal Log/i);
      await mobilePage.getByRole('heading', { name: 'Self-Heal Log' }).waitFor({ state: 'visible', timeout: 10000 });
      await assertNoHorizontalOverflow(mobilePage, 'mobile 390x844 Self-Heal Log');

      await openMobileNavAndClick(/Drift Lab/i);
      await mobilePage.getByRole('button', { name: /JS-Rendered SPA/i }).waitFor({ state: 'visible', timeout: 10000 });
      await assertNoHorizontalOverflow(mobilePage, 'mobile 390x844 Drift Lab');

      await openMobileNavAndClick(/Settings/i);
      await mobilePage.getByText('Security & Access').waitFor({ state: 'visible', timeout: 10000 });
      await mobilePage.getByText('Headless Browser Engine').waitFor({ state: 'visible', timeout: 10000 });
      await mobilePage.getByText('Drift Alert Webhooks').waitFor({ state: 'visible', timeout: 10000 });
      await mobilePage.locator('form select').first().selectOption('openrouter');
      await mobilePage.getByRole('button', { name: 'deepseek/deepseek-v4.1-flash-1214', exact: true }).waitFor({ state: 'visible', timeout: 10000 });
      await mobilePage.getByRole('button', { name: 'moonshotai/kimi-k3.2-flash', exact: true }).waitFor({ state: 'visible', timeout: 10000 });
      await mobilePage.getByPlaceholder('together/spot').waitFor({ state: 'visible', timeout: 10000 });
      await mobilePage.getByLabel(/Allow Fallbacks/i).waitFor({ state: 'visible', timeout: 10000 });
      await mobilePage.getByLabel(/Reasoning Mode/i).waitFor({ state: 'visible', timeout: 10000 });
      await mobilePage.waitForTimeout(150);
      await assertNoHorizontalOverflow(mobilePage, 'mobile 390x844 Settings OpenRouter');
      await saveShot(mobilePage, 'ui-openrouter-mobile-390-settings.png');

      await mobilePage.getByLabel('Open navigation').click();
      await mobilePage.locator('aside').getByRole('button', { name: 'Discover Site' }).click();
      await mobilePage.getByText('Discover Website').waitFor({ state: 'visible', timeout: 10000 });
      await mobilePage.waitForTimeout(200);
      await assertNoHorizontalOverflow(mobilePage, 'mobile 390x844 DiscoverModal');
    } finally {
      await mobileCtx.close();
    }

    expect(consoleErrors, `Unexpected browser console errors:\n${consoleErrors.join('\n')}`).toEqual([]);
    expect(pageErrors, `Unexpected uncaught page errors:\n${pageErrors.join('\n')}`).toEqual([]);
  }, 120000);

  it('supports Heal Policy propose/approve workflow, before/after sample diffing, cacheTtlSeconds + Bypass Cache, and mobile 390x844 overflow checks', async () => {
    expect(browser).not.toBeNull();

    webApp.setLabVersion('shop', 'v1');
    const discoverRes = await fetch(`${baseUrl}/api/sites/discover`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        url: `${baseUrl}/lab/shop`,
        slug: 'trust-shop',
        name: 'Trust Lab Shop',
        allowLocalhost: true,
      }),
    });
    expect(discoverRes.status).toBe(201);

    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    let expectingIntentional502 = false;

    const desktopCtx = await browser!.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await desktopCtx.newPage();
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const text = msg.text();
        if (expectingIntentional502 && text.includes('status of 502')) {
          return;
        }
        consoleErrors.push(`[trust desktop console.error] ${text}`);
      }
    });
    page.on('pageerror', (err) => {
      pageErrors.push(`[trust desktop pageerror] ${err.message}`);
    });

    try {
      await page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
      await page.getByLabel('Select site').waitFor({ state: 'visible', timeout: 15000 });
      await page.getByLabel('Select site').click();
      await page.getByRole('menu', { name: 'Registered sites' }).getByText('/trust-shop').first().waitFor({ state: 'visible', timeout: 15000 });
      await page.getByRole('menu', { name: 'Registered sites' }).getByText('/trust-shop').first().click();

      await page.locator('header nav').getByRole('button', { name: /Blueprint/i }).click();
      await page.getByRole('heading', { name: 'Trust Lab Shop' }).waitFor({ state: 'visible', timeout: 10000 });

      const policyGroup = page.getByRole('group', { name: 'Heal Policy' });
      await policyGroup.waitFor({ state: 'visible', timeout: 10000 });
      await policyGroup.getByRole('button', { name: 'Propose Only', exact: true }).click();
      await page.getByText('Propose Only', { exact: true }).first().waitFor({ state: 'visible', timeout: 10000 });

      const cacheInput = page.getByLabel('Cache TTL in seconds for list_products');
      await cacheInput.waitFor({ state: 'visible', timeout: 10000 });
      await cacheInput.fill('60');
      await page.getByRole('button', { name: 'Save TTL', exact: true }).first().click();
      await page.getByText('Cache 60s', { exact: true }).first().waitFor({ state: 'visible', timeout: 10000 });

      await page.locator('header nav').getByRole('button', { name: /Playground/i }).click();
      await page.locator('[data-tool-name="list_products"]').waitFor({ state: 'visible', timeout: 10000 });
      await page.locator('[data-tool-name="list_products"]').click();

      const bypassCheckbox = page.getByLabel(/Bypass Cache/i);
      await bypassCheckbox.waitFor({ state: 'visible', timeout: 10000 });
      expect(await bypassCheckbox.isChecked()).toBe(false);

      await page.getByRole('button', { name: 'Refresh', exact: true }).click();
      await page.getByText('10 items').first().waitFor({ state: 'visible', timeout: 15000 });
      await page.waitForTimeout(150);
      expect(await page.getByText(/Cached \(\d+ms old\)/).count()).toBe(0);

      await page.getByRole('button', { name: 'Refresh', exact: true }).click();
      await page.getByText(/Cached \(\d+ms old\)/).first().waitFor({ state: 'visible', timeout: 10000 });

      await bypassCheckbox.check();
      await page.getByRole('button', { name: 'Refresh', exact: true }).click();
      await page.getByText('10 items').first().waitFor({ state: 'visible', timeout: 15000 });
      await page.waitForTimeout(150);
      expect(await page.getByText(/Cached \(\d+ms old\)/).count()).toBe(0);

      webApp.setLabVersion('shop', 'v2');

      expectingIntentional502 = true;
      await page.getByRole('button', { name: 'Refresh', exact: true }).click();
      await page.getByText(/Heal Proposed — Review & Approve/).waitFor({ state: 'visible', timeout: 15000 });
      expectingIntentional502 = false;

      await page.getByRole('button', { name: /Review Proposal/i }).click();
      await page.getByRole('heading', { name: 'Self-Heal Log' }).waitFor({ state: 'visible', timeout: 10000 });

      const pendingSection = page.locator('section[aria-label="Pending Heal Proposals"]');
      await pendingSection.waitFor({ state: 'visible', timeout: 10000 });
      await pendingSection.getByText('Before vs. After Sample Data').first().waitFor({ state: 'visible', timeout: 10000 });

      const mobileCtx = await browser!.newContext({ viewport: { width: 390, height: 844 } });
      const mobilePage = await mobileCtx.newPage();
      mobilePage.on('console', (msg) => {
        if (msg.type() === 'error') {
          const text = msg.text();
          if (text.includes('status of 502')) {
            return;
          }
          consoleErrors.push(`[trust mobile console.error] ${text}`);
        }
      });
      mobilePage.on('pageerror', (err) => {
        pageErrors.push(`[trust mobile pageerror] ${err.message}`);
      });
      try {
        await mobilePage.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
        await mobilePage.getByLabel('Open navigation').waitFor({ state: 'visible', timeout: 15000 });
        await mobilePage.getByLabel('Open navigation').click();
        await mobilePage.locator('aside').last().getByText('/trust-shop').first().click();

        await mobilePage.getByLabel('Open navigation').click();
        await mobilePage.locator('aside nav').getByRole('button', { name: /Blueprint/i }).click();
        await mobilePage.getByRole('heading', { name: 'Trust Lab Shop' }).waitFor({ state: 'visible', timeout: 10000 });
        await mobilePage.waitForTimeout(150);
        await assertNoHorizontalOverflow(mobilePage, 'mobile 390x844 Blueprint Heal Policy & Cache');

        await mobilePage.getByLabel('Open navigation').click();
        await mobilePage.locator('aside nav').getByRole('button', { name: /Self-Heal Log/i }).click();
        await mobilePage.locator('section[aria-label="Pending Heal Proposals"]').waitFor({ state: 'visible', timeout: 10000 });
        await mobilePage.waitForTimeout(150);
        await assertNoHorizontalOverflow(mobilePage, 'mobile 390x844 Pending Heal Proposals & Samples');
      } finally {
        await mobileCtx.close();
      }

      await pendingSection.getByRole('button', { name: /Approve & Apply/i }).first().click();
      await pendingSection.waitFor({ state: 'hidden', timeout: 15000 });

      const siteAfterApprove = (await (await fetch(`${baseUrl}/api/sites/trust-shop`)).json()) as {
        site: { version: number; status: string };
      };
      expect(siteAfterApprove.site.version).toBe(4);
      expect(siteAfterApprove.site.status).toBe('healed');

      await page.locator('header nav').getByRole('button', { name: /Playground/i }).click();
      await page.locator('[data-tool-name="list_products"]').waitFor({ state: 'visible', timeout: 10000 });
      await page.getByRole('button', { name: 'Refresh', exact: true }).click();
      await page.getByText('Success').first().waitFor({ state: 'visible', timeout: 15000 });
      await page.getByText('10 items').first().waitFor({ state: 'visible', timeout: 10000 });
    } finally {
      webApp.setLabVersion('shop', 'v1');
      await desktopCtx.close();
    }

    expect(consoleErrors, `Unexpected trust console errors:\n${consoleErrors.join('\n')}`).toEqual([]);
    expect(pageErrors, `Unexpected trust page errors:\n${pageErrors.join('\n')}`).toEqual([]);
  }, 120000);

  it('enforces Unlock Studio modal when apiToken is enabled, rejects invalid token cleanly, unlocks with valid token, and locks via Settings', async () => {
    expect(browser).not.toBeNull();

    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    let expectingIntentional401 = false;

    const ctx = await browser!.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const text = msg.text();
        if (expectingIntentional401 && text.includes('status of 401')) {
          return;
        }
        consoleErrors.push(`[auth console.error] ${text}`);
      }
    });
    page.on('pageerror', (err) => {
      pageErrors.push(`[auth pageerror] ${err.message}`);
    });

    try {
      await page.goto(authBaseUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });

      const dialog = page.getByRole('dialog');
      await dialog.waitFor({ state: 'visible', timeout: 10000 });
      await dialog.getByText('Unlock Studio').first().waitFor({ state: 'visible', timeout: 10000 });

      expectingIntentional401 = true;
      await page.locator('#unlock-token-input').fill('wrong-token-value');
      await dialog.getByRole('button', { name: 'Unlock Studio' }).click();
      await page.getByRole('alert').waitFor({ state: 'visible', timeout: 10000 });
      expect(await page.getByRole('alert').textContent()).toContain('Invalid API token');
      await saveShot(page, 'ui-v2-desktop-unlock-modal.png');
      expectingIntentional401 = false;

      await page.locator('#unlock-token-input').fill(uiAuthToken);
      await dialog.getByRole('button', { name: 'Unlock Studio' }).click();
      await dialog.waitFor({ state: 'hidden', timeout: 10000 });

      await page.locator('header nav').getByRole('button', { name: /Settings/i }).click();
      await page.getByText('Security & Access').waitFor({ state: 'visible', timeout: 10000 });
      await page.getByText('Bearer Token Active').waitFor({ state: 'visible', timeout: 10000 });

      const lockBtn = page.getByRole('button', { name: /Lock \/ Clear Token/i });
      await lockBtn.waitFor({ state: 'visible', timeout: 10000 });
      await lockBtn.click();

      await page.getByRole('dialog').waitFor({ state: 'visible', timeout: 10000 });
    } finally {
      await ctx.close();
    }

    expect(consoleErrors, `Unexpected auth console errors:\n${consoleErrors.join('\n')}`).toEqual([]);
    expect(pageErrors, `Unexpected auth page errors:\n${pageErrors.join('\n')}`).toEqual([]);
  }, 60000);

  describe('Map tab', () => {
    let web: CyclicSite;
    let home: SiteBlueprint;
    let ctx: PlaywrightContext;
    let page: PlaywrightPage;
    let errors: string[];
    let brokenAnswers: Promise<string>[];

    beforeAll(async () => {
      web = await startCyclicSite();
      home = await discoverSite({ url: `${web.baseUrl}/`, allowLocalhost: true, useHeadless: false });
    });

    afterAll(() => web.close());

    beforeEach(() => {
      web.requests.clear();
      web.overrides.clear();
      errors = [];
      brokenAnswers = [];
    });

    afterEach(async () => {
      const answers = await Promise.all(brokenAnswers);
      await ctx.close();
      expect([...errors, ...answers]).toEqual([]);
    });

    const visible = (locator: PlaywrightLocator) => locator.waitFor({ state: 'visible', timeout: 15000 });
    const hidden = (locator: PlaywrightLocator) => locator.waitFor({ state: 'hidden', timeout: 15000 });
    const load = async (slug: string) => (await webApp.store.getSite(slug))!;
    const addSite = (slug: string, change: Partial<SiteBlueprint> = {}) =>
      webApp.store.saveSite({ ...home, id: crypto.randomUUID(), slug, name: `Site ${slug}`, useHeadless: false, ...change });

    async function growLive(slug: string, pattern: string): Promise<void> {
      const { branch } = await webApp.grower.grow(slug, pattern, 'user');
      await webApp.grower.approve(slug, branch.id);
    }

    async function selectSite(slug: string): Promise<void> {
      await page.getByLabel('Select site').click();
      await page.getByRole('menu', { name: 'Registered sites' }).getByText(`/${slug} ·`).click();
    }

    async function openSite(slug: string, viewport = { width: 1440, height: 900 }): Promise<void> {
      ctx = await browser!.newContext({ viewport });
      page = await ctx.newPage();
      page.on('console', (message) => {
        if (message.type() === 'error') errors.push(message.text());
      });
      page.on('pageerror', (error) => errors.push(error.message));
      page.on('response', (response) => {
        if (response.status() < 500) return;
        brokenAnswers.push(response.text().then((body) => `${response.status()} ${response.url()} ${body}`));
      });
      await page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
      await selectSite(slug);
    }

    const openTab = (name: string) => page.locator('header nav').getByRole('button', { name, exact: true }).click();
    const openMap = async (slug: string) => {
      await openSite(slug);
      await openTab('Map');
    };
    const row = (pattern: string) => page.locator(`[data-branch="${pattern}"]`);
    const details = () => page.getByRole('region', { name: 'Branch details' });
    const action = (name: string) => details().getByRole('button', { name, exact: true });

    it('grows and approves a branch', async () => {
      await addSite('map-grow');
      await openMap('map-grow');
      await visible(page.getByText(`Explored 0 of ${TREE_LIMITS.explored}`));
      await row('/cat/{slug}').click();
      await action('Grow').click();
      await visible(details().getByText('Item number 11', { exact: true }));
      await visible(details().getByText('list_cat', { exact: true }));
      await visible(row('/cat/{slug}').getByText('1 tool to review'));
      expect(liveTools(await load('map-grow')).map(({ name }) => name)).not.toContain('list_cat');

      await action('Approve').click();
      await visible(row('/cat/{slug}').getByText('Live · list_cat'));
      await visible(page.getByText(`Explored 1 of ${TREE_LIMITS.explored}`));
      await openTab('Playground');
      await visible(page.getByRole('heading', { name: '/cat/{slug}', exact: true }));
      await page.locator('[data-tool-name="list_cat"]').click();
      await expect.poll(() => page.locator('#param-slug').inputValue()).toBe('a');
      await page.locator('#param-slug').fill('b');
      await page.getByRole('button', { name: 'Refresh', exact: true }).click();
      await visible(page.getByText('Item number 17', { exact: true }).first());
    }, 60000);

    it('fills in the inputs of a tool before anyone can type', async () => {
      await addSite('map-inputs');
      await growLive('map-inputs', '/cat/{slug}');
      await openSite('map-inputs');
      await visible(page.locator('[data-tool-name="list_cat"]'));
      const shown = await page.evaluate(async () => {
        document.querySelector<HTMLElement>('[data-tool-name="list_cat"]')!.click();
        await Promise.resolve();
        return document.querySelector<HTMLInputElement>('#param-slug')?.value;
      });
      expect(shown).toBe('a');
    }, 60000);

    it('grows a branch at the deepest level', async () => {
      const deepest = home.tree!.map((branch) =>
        branch.pattern === '/cat/{slug}' ? { ...branch, depth: TREE_LIMITS.depth } : branch,
      );
      await addSite('map-deep', { tree: deepest });
      await openMap('map-deep');
      await row('/docs').click();
      await visible(action('Grow'));
      expect(await details().getByText(/not added to the map/).count()).toBe(0);
      await row('/cat/{slug}').click();
      await visible(details().getByText(/not added to the map/));
      await action('Grow').click();
      await visible(row('/cat/{slug}').getByText('1 tool to review'));
      expect((await load('map-deep')).tree).toHaveLength(deepest.length);
    }, 60000);

    it('shows loops instead of following them', async () => {
      await addSite('map-loops');
      await growLive('map-loops', '/item/{slug}');
      await openMap('map-loops');
      await row('/copy').click();
      await action('Grow').click();
      await visible(row('/copy').getByText('Same as Home'));
      expect(await action('Grow').count()).toBe(0);

      const skipped = page.getByRole('list', { name: 'Skipped' });
      await visible(skipped.getByText('/logout'));
      await skipped.getByText('/logout').click();
      await visible(details().getByText(/performs an action/));
      expect(await action('Grow').count()).toBe(0);
      expect(web.requests.has('/logout')).toBe(false);
    }, 60000);

    it('offers Map this site for a site saved without a tree', async () => {
      await addSite('map-old', { tree: undefined });
      await openSite('map-old');
      await page.keyboard.press('Control+k');
      await page.getByPlaceholder('Search sites, tools, or actions…').fill('map');
      await page.keyboard.press('Enter');
      await page.getByRole('button', { name: 'Map this site' }).click();
      await visible(row('/cat/{slug}'));
      await visible(page.getByRole('status').getByText(branchesFound(home), { exact: true }));
      expect((await load('map-old')).tools).toEqual(home.tools);
    }, 60000);

    it('says why a site cannot be mapped', async () => {
      await addSite('map-gone', { tree: undefined, url: `${web.baseUrl}/gone` });
      await openMap('map-gone');
      await page.getByRole('button', { name: 'Map this site' }).click();
      await visible(page.getByRole('alert').getByText(/could not be mapped/));
      expect(errors.splice(0)).toEqual([expect.stringContaining('409')]);
      await visible(page.getByRole('button', { name: 'Map this site' }));
    }, 60000);

    it('fits 390x844', async () => {
      await addSite('map-mobile');
      await webApp.grower.grow('map-mobile', '/cat/{slug}', 'user');
      await webApp.store.mutateSite(
        'map-mobile',
        (site) => ({
          ...site,
          tree: site.tree!.map((branch) =>
            branch.pattern === '/docs' ? { ...branch, pattern: `/${'long'.repeat(40)}/{slug}` } : branch,
          ),
        }),
        {},
      );
      await openSite('map-mobile', { width: 390, height: 844 });
      await page.getByLabel('Open navigation').click();
      await page.locator('aside nav').getByRole('button', { name: 'Map', exact: true }).click();
      await visible(row('/cat/{slug}'));
      expect(await details().count()).toBe(0);
      await assertNoHorizontalOverflow(page, 'mobile 390x844 Map');
      await row('/cat/{slug}').click();
      await visible(action('Approve'));
      await assertNoHorizontalOverflow(page, 'mobile 390x844 Map details');
      await row('/cat/{slug}').click();
      await hidden(details());
    }, 60000);

    it('removes a branch after naming what goes with it', async () => {
      web.overrides.set('/copy', { html: redesignedList('Copy', [701, 702, 703, 704, 705, 706]) });
      await addSite('map-remove');
      await growLive('map-remove', '/item/{slug}');
      await growLive('map-remove', '/copy');
      expect(liveTools(await load('map-remove'))).toHaveLength(home.tools.length + 2);
      await openMap('map-remove');
      await visible(row('/copy'));
      expect(await action('Remove').count()).toBe(0);
      await row('/item/{slug}').click();
      await action('Remove').click();
      const dialog = page.getByRole('dialog', { name: 'Remove /item/{slug}?' });
      await visible(dialog.getByText(/2 tools/));
      await dialog.getByRole('button', { name: 'Cancel' }).click();
      await hidden(dialog);
      expect(liveTools(await load('map-remove'))).toHaveLength(home.tools.length + 2);

      await action('Remove').click();
      await dialog.getByRole('button', { name: 'Remove' }).click();
      await visible(row('/item/{slug}').getByText('Not explored'));
      await hidden(row('/copy'));
      expect((await load('map-remove')).tools).toEqual(home.tools);
    }, 60000);

    it('discards a proposal at once', async () => {
      await addSite('map-discard');
      await webApp.grower.grow('map-discard', '/cat/{slug}', 'user');
      await openMap('map-discard');
      await row('/cat/{slug}').click();
      await action('Discard').click();
      await visible(row('/cat/{slug}').getByText('Not explored'));
      await visible(action('Grow'));
    }, 60000);

    it('says that approving does not switch a branch on', async () => {
      await addSite('map-pending-off');
      const { branch } = await webApp.grower.grow('map-pending-off', '/cat/{slug}', 'user');
      await webApp.grower.setEnabled('map-pending-off', branch.id, false);
      await openMap('map-pending-off');
      await row('/cat/{slug}').click();
      await visible(details().getByText(/cannot call its tools, even after you approve them/));
      expect(await details().getByText(/can call the tools once/).count()).toBe(0);
    }, 60000);

    it('switches a branch off for agents but not in the Playground', async () => {
      await addSite('map-off');
      await growLive('map-off', '/cat/{slug}');
      await openMap('map-off');
      const offered = async () =>
        Object.keys((await (await fetch(`${baseUrl}/api/sites/map-off/openapi.json`)).json()).paths).join();
      expect(await offered()).toContain('list_cat');
      await row('/cat/{slug}').click();
      await details().getByRole('switch', { name: 'Available to agents' }).click();
      await visible(row('/cat/{slug}').getByText('Off', { exact: true }));
      expect(await offered()).not.toContain('list_cat');
      expect(liveTools(await load('map-off')).map(({ name }) => name)).not.toContain('list_cat');

      await action('list_cat').click();
      await visible(page.getByRole('heading', { name: 'list_cat', exact: true }));
      await visible(page.getByText('Item number 11', { exact: true }).first());
    }, 60000);

    it('saves the agent growth choice', async () => {
      await addSite('map-policy', { headers: { 'X-Api-Key': 'made-up' } });
      await openMap('map-policy');
      const choice = page.getByLabel('Agent growth');
      expect(await choice.inputValue()).toBe('propose');
      expect(await page.getByText(/still need your approval/).count()).toBe(0);
      await choice.selectOption('auto');
      await visible(page.getByText('This site has a saved login or key, so proposals still need your approval.'));
      expect((await load('map-policy')).agentGrowth).toBe('auto');
      await choice.selectOption('off');
      await visible(page.getByText('Agents cannot explore pages.'));
      expect((await load('map-policy')).agentGrowth).toBe('off');
    }, 60000);

    it('keeps the last growth choice when two are made quickly', async () => {
      await addSite('map-quick');
      await openMap('map-quick');
      await page.route('**/api/sites/map-quick', async (route) => {
        const response = await route.fetch();
        await page.waitForTimeout(500);
        await route.fulfill({ response });
      });
      const choice = page.getByLabel('Agent growth');
      await choice.selectOption('auto');
      await choice.selectOption('off');
      expect(await choice.inputValue()).toBe('off');
      await visible(page.getByText('Agents cannot explore pages.'));
      expect(await choice.inputValue()).toBe('off');
      expect((await load('map-quick')).agentGrowth).toBe('off');
    }, 60000);

    it('shows the stored growth setting after a failed save', async () => {
      await addSite('map-half');
      await openMap('map-half');
      let saves = 0;
      await page.route('**/api/sites/map-half', async (route) => {
        saves += 1;
        if (saves > 1) return route.fulfill({ status: 409, json: { error: 'Made-up failure' } });
        const response = await route.fetch();
        await page.waitForTimeout(500);
        await route.fulfill({ response });
      });
      const choice = page.getByLabel('Agent growth');
      await choice.selectOption('auto');
      await choice.selectOption('off');
      await visible(page.getByRole('alert').getByText('Made-up failure'));
      expect(errors.splice(0)).toEqual([expect.stringContaining('409')]);
      expect(await choice.inputValue()).toBe('auto');
      expect((await load('map-half')).agentGrowth).toBe('auto');
    }, 60000);

    it('keeps the tool chosen in the Playground over one opened earlier', async () => {
      await addSite('map-chosen');
      await growLive('map-chosen', '/cat/{slug}');
      await openMap('map-chosen');
      await row('/cat/{slug}').click();
      await action('list_cat').click();
      const other = home.tools[0].name;
      await visible(page.getByRole('heading', { name: 'list_cat', exact: true }));
      await page.locator(`[data-tool-name="${other}"]`).click();
      await visible(page.getByRole('heading', { name: other, exact: true }));
      await openTab('Map');
      await openTab('Playground');
      await visible(page.locator('[data-tool-name="list_cat"]'));
      await page.waitForTimeout(300);
      expect(await page.getByRole('heading', { name: other, exact: true }).count()).toBe(1);
    }, 60000);

    const publishFiles = (longPath = '/api/toys') => {
      const reply = (body: unknown) => ({ type: 'application/json', html: JSON.stringify(body) });
      const answer = { responses: { 200: { content: { 'application/json': { schema: { type: 'array' } } } } } };
      const petId = { name: 'petId', in: 'path', required: true, schema: { type: 'integer' } };
      const sort = { name: 'sort', in: 'query', description: 'How to order the toys', schema: { type: 'string' } };
      const pages = [1, 2, 3, 4, 5, 6].map((at) => `<loc>${web.baseUrl}/product/x${at}</loc>`);
      web.overrides.set('/robots.txt', { html: 'User-agent: *\nDisallow: /cat/\nDisallow: /api/toys', type: 'text/plain' });
      web.overrides.set('/sitemap.xml', { html: pages.join(''), type: 'text/xml' });
      web.overrides.set(longPath, reply([{ name: 'Ball' }, { name: 'Rope' }]));
      web.overrides.set('/api/pets/2', reply({ id: 2, name: 'Tom the cat' }));
      web.overrides.set(
        '/openapi.json',
        reply({
          openapi: '3.0.0',
          paths: {
            [longPath]: { get: { summary: 'All toys', parameters: [sort], ...answer }, post: answer },
            '/api/pets/{petId}': { get: { summary: 'One pet', parameters: [petId], responses: { 200: {} } } },
          },
        }),
      );
    };
    const focusedLabel = () => page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? '');
    const suggestion = (address: string) => page.locator(`[data-api="GET ${web.baseUrl}${address}"]`);
    const checkFiles = async () => {
      await page.getByRole('button', { name: 'Check published files' }).click();
      await visible(page.getByText('robots.txt · sitemap 6 pages · /openapi.json').first());
    };

    it('suggests published APIs', async () => {
      publishFiles();
      await addSite('map-apis');
      await openMap('map-apis');
      expect(await page.getByRole('region', { name: 'Suggested APIs' }).count()).toBe(0);
      await checkFiles();
      await visible(row('/product/{slug}'));
      await visible(page.getByText('Suggested APIs (2)'));
      await visible(page.getByText('1 more is not used: it changes data or needs something we cannot send'));
      const toys = suggestion('/api/toys');
      expect(await toys.getByText('How to order the toys').isVisible()).toBe(false);
      await toys.getByText('Parameters (1)').click();
      await visible(toys.getByText('How to order the toys'));
      await visible(suggestion('/api/toys').getByText('The site asks robots not to use this address'));

      const pet = suggestion('/api/pets/{pet_id}');
      await visible(pet.getByText('Published', { exact: true }));
      await visible(pet.getByText('One pet'));
      await pet.locator('input').fill('2');
      await pet.getByRole('button', { name: 'Add as tool' }).click();
      await visible(pet.getByText('get_pets_api', { exact: true }));
      expect(await pet.evaluate((element) => element === document.activeElement)).toBe(true);
      await pet.getByRole('button', { name: 'Open' }).click();
      await visible(page.getByRole('heading', { name: 'get_pets_api', exact: true }));
      await visible(page.getByText('Tom the cat', { exact: true }).first());
      expect(await page.getByLabel('Pick item from collection').count()).toBe(0);
      expect(await page.getByRole('button', { name: 'Load items' }).count()).toBe(0);
      await page.locator('header nav').getByRole('button', { name: /^Blueprint/ }).click();
      await visible(page.getByText('get_pets_api', { exact: true }).first());
      expect(await page.getByText('Captured XHR / JSON APIs').count()).toBe(0);
    }, 60000);

    it('moves the focus to the first of the other suggestions', async () => {
      publishFiles();
      const answer = { responses: { 200: {} } };
      const paths = Array.from({ length: 42 }, (_, at) => [`/api/list${at}`, { get: answer }]);
      web.overrides.set('/openapi.json', {
        type: 'application/json',
        html: JSON.stringify({ openapi: '3.0.0', paths: Object.fromEntries(paths) }),
      });
      await addSite('map-many-apis');
      await openMap('map-many-apis');
      await checkFiles();
      await visible(
        page.getByText('2 more are not shown: we keep 40, and skip those that change data or need something we cannot send'),
      );
      await page.getByRole('button', { name: 'Show all' }).click();
      expect(await suggestion('/api/list10').evaluate((element) => element === document.activeElement)).toBe(true);
    }, 60000);

    it('explains a failed test', async () => {
      publishFiles();
      await addSite('map-api-fails');
      await openMap('map-api-fails');
      await checkFiles();
      const pet = suggestion('/api/pets/{pet_id}');
      await pet.getByRole('button', { name: 'Add as tool' }).click();
      await visible(pet.getByRole('alert').getByText(/Give an example value for: pet_id/));
      await pet.locator('input').fill('9');
      await pet.getByRole('button', { name: 'Add as tool' }).click();
      await visible(pet.getByRole('alert').getByText(/404/));
      expect(await pet.locator('input').inputValue()).toBe('9');
      expect(errors.splice(0)).toEqual([expect.stringContaining('422'), expect.stringContaining('422')]);
    }, 60000);

    it('marks pages robots should avoid', async () => {
      publishFiles();
      await addSite('map-robots');
      await openMap('map-robots');
      await visible(row('/cat/{slug}').getByText('Not explored'));
      await checkFiles();
      await visible(row('/cat/{slug}').getByText('Robots asked to stay out'));
      await visible(row('/docs').getByText('Not explored'));
      await row('/cat/{slug}').click();
      await visible(details().getByText(/asks robots to stay out/));
      await action('Grow').click();
      await visible(row('/cat/{slug}').getByText('1 tool to review'));
      expect(await details().getByText(/asks robots to stay out/).count()).toBe(0);
      const rules = Array.from({ length: 1_001 }, (_, at) => `Disallow: /x${at}`);
      web.overrides.set('/robots.txt', { html: ['User-agent: *', ...rules].join('\n'), type: 'text/plain' });
      await page.getByRole('button', { name: 'Check published files' }).click();
      await visible(page.getByText('robots.txt (too long, read in part) · sitemap 6 pages').first());
    }, 60000);

    it('fits 390x844 with a long API address', async () => {
      const long = `/api/${'x'.repeat(115)}`;
      publishFiles(long);
      await addSite('map-api-mobile');
      await webApp.grower.readPublished('map-api-mobile');
      await openSite('map-api-mobile', { width: 390, height: 844 });
      await page.getByLabel('Open navigation').click();
      await page.locator('aside nav').getByRole('button', { name: 'Map', exact: true }).click();
      await visible(suggestion(long));
      await assertNoHorizontalOverflow(page, 'mobile 390x844 Suggested APIs');
      await suggestion('/api/pets/{pet_id}').getByRole('button', { name: 'Add as tool' }).click();
      await visible(suggestion('/api/pets/{pet_id}').getByRole('alert'));
      await assertNoHorizontalOverflow(page, 'mobile 390x844 Suggested APIs with an error');
      expect(errors.splice(0)).toHaveLength(1);
    }, 60000);

    describe('scripts', () => {
      const addressOf = ({ hostname, port }: URL) => `http://${hostname}:${port}/cdn.js`;
      const publishScript = (source: string, ...tags: string[]) => {
        const files = ['/app.js', ...tags].map((file) => `<script src="${file}"></script>`).join('');
        web.overrides.set('/', { html: `<html><head>${files}</head><body>Shop</body></html>` });
        web.overrides.set('/app.js', { html: source, type: 'text/javascript' });
      };
      const addShop = (slug: string) => addSite(slug, { name: 'Lamp shop', tools: [], tree: home.tree!.slice(0, 2) });
      const press = (name: string) => page.getByRole('button', { name, exact: true }).click();
      const toast = (text: string) => page.getByRole('status').getByText(text, { exact: true });
      const SCRIPT = 'fetch(`/api/products/${id}`); load("/api/reviews"); http.post("/api/orders")';

      it('searches scripts and adds an API', async () => {
        publishScript(SCRIPT, '/missing.js');
        web.overrides.set('/api/products/1', { html: '{"id":1,"name":"Blue lamp"}', type: 'application/json' });
        web.overrides.set('/api/reviews', { status: 405 });
        await addShop('map-scripts');
        await openMap('map-scripts');
        await press('Search scripts');
        await visible(toast('2 APIs found in 1 script'));
        await visible(page.getByText('Published files not checked yet · 1 script, 1 not read', { exact: true }));
        await visible(page.getByText('Suggested APIs (2)'));
        await visible(page.getByText('1 more is not used: it changes data or needs something we cannot send'));

        const product = suggestion('/api/products/{id}');
        await visible(product.getByText('Found in scripts', { exact: true }));
        await visible(product.getByText('Fields are chosen when you add it, because a script does not show the answer'));
        await visible(product.getByText('After adding, agents can see this address and the value you enter', { exact: true }));
        expect(await product.locator('input').inputValue()).toBe('');
        expect(await product.getByText(/does not show clearly/).count()).toBe(0);

        const review = suggestion('/api/reviews');
        await visible(review.getByText('The script does not show clearly how this is called. It will be tried as a read (GET).'));
        await review.getByRole('button', { name: 'Add as tool' }).click();
        await visible(review.getByRole('alert').getByText(/HTTP 405.*so it was tried as a read/));
        expect(errors.splice(0)).toEqual([expect.stringContaining('422')]);

        await product.locator('input').fill('1');
        await product.getByRole('button', { name: 'Add as tool' }).click();
        await visible(product.getByText('get_products_api', { exact: true }));
        expect(await product.getByRole('button', { name: 'Dismiss' }).count()).toBe(0);
        expect(await product.evaluate((element) => element === document.activeElement)).toBe(true);
        await press('Search scripts');
        await visible(toast('1 API found in 1 script'));
        expect(await page.evaluate(() => document.activeElement?.textContent)).toBe('Search scripts');
        await product.getByRole('button', { name: 'Open' }).click();
        await visible(page.getByRole('heading', { name: 'get_products_api', exact: true }));
        await visible(page.getByText('Blue lamp', { exact: true }).first());
      }, 60000);

      it('says when nothing new was found and why a search failed', async () => {
        publishScript('go()');
        await addShop('map-scripts-none');
        await openMap('map-scripts-none');
        await press('Search scripts');
        await visible(toast('No new API addresses in 1 script'));
        web.overrides.set('/app.js', { status: 404 });
        await press('Search scripts');
        await visible(page.getByRole('alert').getByText('None of the scripts could be read'));
        expect(errors.splice(0)).toEqual([expect.stringContaining('409')]);
      }, 60000);

      it('dismisses and restores', async () => {
        publishScript(`${SCRIPT}; fetch("/api/brands")`, 'https://cdn.lamp-shop.example/vendor.js', 'https://cdn.lamp-shop.example/app.js');
        const { slug } = await addShop('map-dismiss');
        const recorded = { url: `${web.baseUrl}/api/seen`, method: 'GET', statusCode: 200, contentType: 'application/json', source: 'recorded' as const };
        const twin = { ...recorded, url: `${web.baseUrl}/api/reviews?sort=new` };
        const suggestions = vi.spyOn(webApp.recorder, 'suggestions').mockReturnValue([recorded, twin]);
        try {
          await openMap(slug);
          await press('Search scripts');
          await visible(page.getByText('Suggested APIs (4)'));
          expect(await suggestion('/api/reviews').count()).toBe(0);
          expect(await suggestion('/api/seen').getByRole('button', { name: 'Dismiss' }).count()).toBe(0);
          await visible(suggestion('/api/seen').getByRole('button', { name: 'Remove this suggestion' }));
          await visible(suggestion('/api/seen').getByText('Kept until web2mcp restarts', { exact: true }));
          await visible(suggestion('/api/seen').getByText('After adding, agents can see this address', { exact: true }));
          expect(await page.getByText(/Kept until web2mcp restarts/).count()).toBe(2);
          const product = suggestion('/api/products/{id}');
          expect(await product.getByRole('button', { name: 'Remove this suggestion' }).count()).toBe(0);
          await product.getByRole('button', { name: 'Dismiss' }).click();
          await hidden(product);
          await visible(page.getByText('Suggested APIs (3)'));
          expect(await suggestion('/api/seen').evaluate((element) => element === document.activeElement)).toBe(true);

          await press('Search scripts');
          await visible(toast('2 APIs found in 1 script'));
          await page.reload({ waitUntil: 'domcontentloaded' });
          await selectSite(slug);
          await openTab('Map');
          await page.getByText('Dismissed (1)', { exact: true }).click();
          await visible(page.getByText('GET /api/products/{id}', { exact: true }));
          expect(await product.count()).toBe(0);
          await visible(page.getByText('2 files on cdn.lamp-shop.example were not read', { exact: true }));
          await visible(page.getByRole('button', { name: 'Read them too', exact: true }));
          await page.getByRole('button', { name: 'Restore', exact: true }).evaluate((element) => element.scrollIntoView());
          await saveShot(page, 'feature-3-desktop.png');
          await press('Restore');
          await visible(product);
          await hidden(page.getByText('Dismissed (1)', { exact: true }));
          expect(await focusedLabel()).toBe('Suggested APIs');
          await openTab('Self-Heal Log');
          await visible(page.getByText('Active', { exact: true }));
        } finally {
          suggestions.mockRestore();
        }
      }, 60000);

      it('offers files on another host', async () => {
        const cdns = await Promise.all([startCyclicSite(), startCyclicSite()]);
        try {
          const files = cdns.map(({ baseUrl: address }) => addressOf(new URL(address)));
          const hosts = files.map((file) => new URL(file).host);
          cdns.forEach(({ overrides }, at) =>
            overrides.set('/cdn.js', { html: `fetch("/api/${['partner', 'other'][at]}")`, type: 'text/javascript' }),
          );
          const unreadable = ['cdn_old.lamp-shop.example', '[2001:db8::1]'];
          publishScript('fetch("/api/own")', ...files, ...unreadable.map((host) => `https://${host}/a.js`));
          await addShop('map-cdn');
          await openMap('map-cdn');
          await press('Search scripts');
          const line = (at: number) => page.getByRole('listitem').filter({ hasText: `1 file on ${hosts[at]} was not read` });
          await visible(line(0));
          await visible(line(1));
          expect(cdns.map((cdn) => cdn.total())).toEqual([0, 0]);
          for (const host of unreadable) {
            const shown = page.getByRole('listitem').filter({ hasText: `1 file on ${host} was not read` });
            await visible(shown);
            expect(await shown.getByRole('button').count()).toBe(0);
          }
          await line(0).getByRole('button', { name: 'Read it too' }).click();
          await visible(suggestion('/api/partner'));
          await hidden(line(0));
          expect(await page.evaluate(() => document.activeElement?.textContent)).toBe('Search scripts');
          expect(await suggestion('/api/other').count()).toBe(0);
          await line(1).getByRole('button', { name: 'Read it too' }).click();
          await visible(suggestion('/api/other'));
          expect(await suggestion('/api/partner').count()).toBe(1);
          await press('Search scripts');
          await visible(line(0));
        } finally {
          await Promise.all(cdns.map((cdn) => cdn.close()));
        }
      }, 60000);

      it('fits 390x844', async () => {
        const long = `/api/${'x-'.repeat(49)}x`;
        publishScript(`fetch("${long}"); fetch("${long}/more"); ${SCRIPT}`, 'https://assets.a-rather-long-name-for-a-host.example/app.js');
        await addShop('map-scripts-mobile');
        await webApp.grower.searchScripts('map-scripts-mobile');
        const api = { apiUrl: `${web.baseUrl}${long}/more`, method: 'GET', dismissed: true };
        await fetch(`${baseUrl}/api/sites/map-scripts-mobile/apis`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(api),
        });
        await openSite('map-scripts-mobile', { width: 390, height: 844 });
        await page.getByLabel('Open navigation').click();
        await page.locator('aside nav').getByRole('button', { name: 'Map', exact: true }).click();
        await visible(suggestion(long));
        await page.getByText('Dismissed (1)', { exact: true }).click();
        await visible(page.getByRole('button', { name: 'Restore', exact: true }));
        await assertNoHorizontalOverflow(page, 'mobile 390x844 scripts');
        await saveShot(page, 'feature-3-mobile.png');
      }, 60000);
    });

    describe('recording', () => {
      let shop: RecordedSite;
      let partner: RecordedSite;
      let slug: string;
      let shown: RecordedPage;

      beforeAll(async () => {
        [shop, partner] = await Promise.all([startRecordedSite(), startRecordedSite()]);
      });

      beforeEach(() => {
        openWindow = async (options) => {
          const opened = await openHidden(options);
          shown = opened.page as unknown as RecordedPage;
          return opened;
        };
      });

      afterEach(() => webApp.recorder.forget(slug));

      afterAll(() => Promise.all([shop.close(), partner.close()]));

      const panel = () => page.getByRole('region', { name: 'Recording' });
      const press = (name: string) => page.getByRole('button', { name, exact: true }).click();
      const found = (address: string, method = 'GET') =>
        page.locator(`[data-api="${method} ${shop.url}${address}"]`);
      const visit = (address: string, body?: object) =>
        shown.evaluate(
          async ({ address, body }) => {
            await (await fetch(address, body && { method: 'POST', body: JSON.stringify(body) })).text();
          },
          { address, body },
        );
      const addShop = (name: string) => {
        slug = name;
        return addSite(name, { name: 'Lamp shop', url: `${shop.url}/`, origin: shop.url, tools: [] });
      };
      const record = async () => {
        await press('Record');
        await visible(panel().getByText('Use the site in the window that opened. Nothing you do there is repeated.'));
        expect(await focused()).toBe('Stop');
        await visible(shown.locator('li').first());
      };
      const signIn = async () => {
        await shown.goto(`${shop.url}/login`);
        await shown.locator('input').fill('made-up');
        await shown.locator('button').click();
        await visible(shown.locator('li').first());
      };
      const focused = () =>
        page.evaluate(() => {
          const { activeElement: element } = document;
          return element?.getAttribute('aria-label') ?? element?.getAttribute('data-api') ?? element?.textContent ?? '';
        });
      const reopen = async () => {
        await page.reload({ waitUntil: 'domcontentloaded' });
        await selectSite(slug);
        await openTab('Map');
        await visible(page.getByRole('button', { name: 'Record', exact: true }));
      };

      it('records and adds an API', async () => {
        await addShop('map-record');
        await openMap(slug);
        await record();
        for (const address of ['/api/items/1', '/api/items/2']) await visit(address);
        await visit('/api/orders', { note: 'made-up' });
        await visible(panel().getByText(/^Recording \d\d:\d\d · 4 calls · 2 APIs · stops by itself at /));
        await saveShot(page, 'feature-2-recording.png');
        await visit(`${partner.url}/api/items`);
        await signIn();
        await press('Stop');
        await visible(panel().getByText('Recording finished: 2 new', { exact: true }));
        await panel().getByText('Not used (1)').click();
        await saveShot(page, 'feature-2-desktop.png');
        await visible(panel().getByText('POST /api/orders'));
        await visible(panel().getByText('may change data'));

        await panel().getByRole('button', { name: '2 new', exact: true }).click();
        expect(await focused()).toBe('Suggested APIs');
        const item = found('/api/items/{id}');
        await visible(item.getByText('Recorded', { exact: true }));
        await visible(item.getByText('After adding, agents can see this address and the value you enter', { exact: true }));
        await item.getByText('Fields (3)', { exact: true }).click();
        await visible(item.getByText('id, name, price', { exact: true }));
        await visible(found('/api/items').getByText('Fields (3), found in items', { exact: true }));
        await visible(item.getByText('Kept until web2mcp restarts', { exact: true }));
        expect((await webApp.store.getSite(slug))!.capturedApis).toBeUndefined();
        await item.getByRole('button', { name: 'Add as tool' }).click();
        await item.getByRole('button', { name: 'Open' }).click();
        await visible(page.getByText(/^(Lamp|Desk)$/).first());
      }, 60000);

      it('notices a closed window', async () => {
        await addShop('map-closed');
        await openMap(slug);
        await record();
        await shown.close();
        await panel().getByText('Recording finished: 1 new', { exact: true }).waitFor({ state: 'visible', timeout: 5000 });
        await visible(found('/api/items'));
        await visible(page.getByRole('button', { name: 'Record', exact: true }));
      }, 60000);

      it('asks about the login', async () => {
        const { id } = await addShop('map-login');
        await openMap(slug);
        await record();
        await signIn();
        await press('Stop');
        await visible(panel().getByText("Save this window's login for 127.0.0.1?", { exact: true }));
        await openTab('Playground');
        await openTab('Map');
        await visible(panel().getByRole('button', { name: 'Save login' }));
        await press('Save login');
        await hidden(panel().getByText(/Save this window's login/));
        expect(await focused()).toMatch(/^Recording finished/);
        expect((await webApp.sessionVault.getSessionStatus(id)).hasSession).toBe(true);
        await reopen();
        await visible(panel().getByText(/^Recording finished/));
        expect(await panel().getByText(/Save this window's login/).count()).toBe(0);

        const { cookies } = (await webApp.sessionVault.loadSession(id))!;
        await webApp.sessionVault.saveSession(id, {
          cookies: cookies.map((cookie) => ({ ...cookie, value: 'older' })),
          origins: [],
        });
        await record();
        await visible(panel().getByText('The window opens signed in with the saved login.'));
        await signIn();
        await press('Stop');
        await visible(panel().getByText('It replaces the one saved now.'));
        await webApp.recorder.answerLogin(slug, false);
        await hidden(panel().getByText(/Save this window's login/));
      }, 60000);

      it('shows why it cannot record', async () => {
        openWindow = () => Promise.reject(new Error('The made-up browser is missing'));
        await addShop('map-no-window');
        await openMap(slug);
        await press('Record');
        await visible(page.getByRole('alert').getByText('The made-up browser is missing'));
        expect(errors.splice(0)).toEqual([expect.stringContaining('409')]);
        openWindow = openHidden;
        await press('Record');
        await visible(panel().getByText(/^Recording \d/));
        expect(await page.getByRole('alert').count()).toBe(0);
      }, 60000);

      it('records again with another host', async () => {
        await addShop('map-hosts');
        await openMap(slug);
        await record();
        await visit(`${partner.url}/api/items`);
        await press('Stop');
        await visible(panel().getByText(`${new URL(partner.url).host} (1)`));
        await press('Record again with this host');
        await visible(panel().getByText(/^Recording \d/));
        await visible(shown.locator('li').first());
        await visit(`${partner.url}/api/items`);
        await press('Stop');
        await visible(panel().getByText('Recording finished: 1 new, 1 already known'));
        await visible(page.getByText(`on ${new URL(partner.url).host}`));
      }, 60000);

      it('says when nothing was found', async () => {
        await addShop('map-nothing');
        await webApp.store.mutateSite(slug, (site) => ({ ...site, url: `${shop.url}/login` }), {});
        await openMap(slug);
        await press('Record');
        await visible(panel().getByText(/^Recording \d/));
        await press('Stop');
        await visible(
          panel().getByText('No usable APIs seen. The site may build its pages on the server; use Grow instead.'),
        );
      }, 60000);

      it('removes a suggestion', async () => {
        await addShop('map-remove-api');
        await openMap(slug);
        await record();
        const query = (name: string) => ({ query: `query ${name}($text: String) { items(text: $text) { id name } }` });
        for (const name of ['FindLamps', 'FindDesks']) await visit('/graphql', { ...query(name), variables: { text: 'Lamp' } });
        await visible(panel().getByText(/ · 3 APIs · /));
        await press('Stop');
        const lamps = found('/graphql', 'POST').filter({ hasText: 'FindLamps' });
        const desks = found('/graphql', 'POST').filter({ hasText: 'FindDesks' });
        await visible(lamps.getByText('POST /graphql · FindLamps'));
        await lamps.getByText('Show query').click();
        await visible(lamps.getByText('query FindLamps($text: String) { items(text: $text) { id name } }'));
        await lamps.locator('input').fill('Lamp');
        await lamps.getByRole('button', { name: 'Add as tool' }).click();
        await visible(lamps.getByRole('button', { name: 'Open' }));
        expect(await desks.getByRole('button', { name: 'Open' }).count()).toBe(0);
        await desks.getByRole('button', { name: 'Remove this suggestion' }).click();
        await hidden(desks);
        expect(await focused()).toBe(`POST ${shop.url}/graphql`);
        await press('Dismiss');
        await hidden(panel());
        expect(await focused()).toBe('Record');
        await visible(lamps);
        await reopen();
        await visible(lamps);
        expect(await panel().count()).toBe(0);
        expect(await desks.count()).toBe(0);
        const items = found('/api/items');
        const [api] = webApp.recorder.suggestions(slug).filter(({ method }) => method === 'GET');
        webApp.recorder.removeSuggestion(slug, api);
        await items.getByRole('button', { name: 'Add as tool' }).click();
        await visible(page.getByRole('status').getByText('This suggestion no longer exists'));
        await hidden(items);
        expect(errors.splice(0)).toEqual([expect.stringContaining('404')]);
        for (const row of [lamps]) await row.getByRole('button', { name: 'Remove this suggestion' }).click();
        await visible(page.getByRole('region', { name: 'Suggested APIs' }).getByText('Nothing left to add'));
        expect(await focused()).toBe('Suggested APIs');
      }, 60000);

      it('fits 390x844', async () => {
        await addShop('map-record-mobile');
        await openSite(slug, { width: 390, height: 844 });
        await page.getByLabel('Open navigation').click();
        await page.locator('aside nav').getByRole('button', { name: 'Map', exact: true }).click();
        await record();
        await visit(`/api/orders/${'x-'.repeat(60)}`, {});
        await visit(`${partner.url}/api/items`);
        await signIn();
        await assertNoHorizontalOverflow(page, 'mobile 390x844 recording');
        await press('Stop');
        await visible(panel().getByText(/^Recording finished/));
        await panel().getByText('Not used (1)').click();
        await assertNoHorizontalOverflow(page, 'mobile 390x844 recording finished');
        await saveShot(page, 'feature-2-mobile.png');
      }, 60000);
    });

    it('says that a site with a saved session still needs approval', async () => {
      const { id } = await addSite('map-session', { agentGrowth: 'auto' });
      await webApp.sessionVault.saveSession(id, { cookies: [], origins: [] });
      await openMap('map-session');
      await visible(page.getByText(/still need your approval/));
    }, 60000);

    it('shows why a branch failed and lets the user try again', async () => {
      await addSite('map-failed');
      await openMap('map-failed');
      await row('/gone').click();
      await action('Grow').click();
      await visible(action('Grow again'));
      const { error } = findBranch((await load('map-failed')).tree!, '/gone')!;
      expect(error).toBeTruthy();
      await visible(details().getByText(error!));
    }, 60000);

    it('leads from an agent proposal to the branch', async () => {
      await addSite('map-notice');
      await addSite('map-other');
      await openSite('map-other');
      await page.waitForTimeout(500);
      await webApp.grower.grow('map-notice', '/cat/{slug}', 'agent');
      const notice = page.getByRole('status').filter({ hasText: 'Site map-notice' });
      await visible(notice.getByText(/\/cat\/\{slug\}/));
      await notice.getByRole('button', { name: 'Open Map' }).click();
      await visible(details().getByRole('heading', { name: '/cat/{slug}' }));
      await visible(action('Approve'));
      await openTab('Settings');
      await openTab('Map');
      await page.waitForTimeout(300);
      expect(await details().getByRole('heading', { name: 'Home' }).count()).toBe(1);
    }, 60000);

    it('keeps the rest usable while a branch grows', async () => {
      await addSite('map-busy');
      await addSite('map-elsewhere');
      await openMap('map-busy');
      let growRequests = 0;
      page.on('request', (request) => {
        if (request.url().endsWith('/grow')) growRequests += 1;
      });
      await row('/cat/{slug}').click();
      await action('Grow').click();
      await visible(row('/cat/{slug}').getByText('Exploring…'));
      await page.keyboard.press('Enter');
      expect(await action('Exploring…').isDisabled()).toBe(true);
      await row('/docs').click();
      expect(await action('Grow').isDisabled()).toBe(false);
      await openTab('Playground');
      await openTab('Map');
      await visible(row('/cat/{slug}').getByText('Exploring…'));
      await selectSite('map-elsewhere');
      await visible(page.getByRole('status').getByText('/cat/{slug}: 1 tool to review'));
      await visible(page.getByLabel('Select site').getByText('Site map-elsewhere'));
      await visible(row('/cat/{slug}').getByText('Not explored'));
      expect(growRequests).toBe(1);
    }, 60000);

    it('keeps a newer site when an older answer arrives late', async () => {
      await addSite('map-late');
      const { id } = findBranch(home.tree!, '/docs')!;
      await openMap('map-late');
      const off = row('/docs').getByText('Off', { exact: true });
      await page.route('**/tree/*/grow', async (route) => {
        const response = await route.fetch();
        await webApp.grower.setEnabled('map-late', id, false);
        await visible(off);
        await route.fulfill({ response });
      });
      await row('/gone').click();
      await action('Grow').click();
      await visible(page.getByRole('status').getByText('/gone: Failed'));
      expect(await off.isVisible()).toBe(true);
      await visible(action('Grow again'));
    }, 60000);

    it('explains limits and shows page content as text', async () => {
      const explored = Array.from({ length: TREE_LIMITS.explored }, (_, index) => ({
        ...home.tree![1],
        id: `fake_${index}`,
        pattern: `/fake/${index}`,
        state: 'live' as const,
        exploredAt: new Date().toISOString(),
        sampleItems: [{ title: '<b>Bold</b>', link: 'javascript:alert(1)', page: 'https://example.com/a' }],
      }));
      const tools = Array.from({ length: 31 }, (_, index) => ({ ...home.tools[0], id: `t${index}`, name: `tool_${index}` }));
      await addSite('map-limits', { tree: [...home.tree!, ...explored], tools });
      await openMap('map-limits');
      await visible(page.getByText(`Explored ${TREE_LIMITS.explored} of ${TREE_LIMITS.explored}`));
      await row('/cat/{slug}').click();
      await visible(details().getByText(new RegExp(`${TREE_LIMITS.explored} explored branches`)));
      expect(await action('Grow').count()).toBe(0);

      await row('/fake/0').click();
      await visible(details().getByText('<b>Bold</b>'));
      await visible(details().getByText('javascript:alert(1)'));
      expect(await details().locator('a[href^="javascript"]').count()).toBe(0);
      expect(await details().locator('a[href="https://example.com/a"]').getAttribute('rel')).toBe('noreferrer');

      await page.getByRole('button', { name: 'Turn on Code Mode' }).click();
      await hidden(page.getByRole('button', { name: 'Turn on Code Mode' }));
      expect((await load('map-limits')).mcpCodeMode).toBe(true);
    }, 60000);
  });
});

describe('Proxies in Studio', () => {
  let dir: string;
  let studio: Web2McpApp;
  let server: http.Server;
  let baseUrl: string;
  let browser: PlaywrightBrowser;
  let context: PlaywrightContext;
  let page: PlaywrightPage;
  let proxies: LocalProxy[];
  let slug: string;

  beforeAll(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'web2mcp-ui-proxies-'));
    server = http.createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    studio = createApp({ store: createBlueprintStore(dir), baseUrl, allowLocalhost: true, apiToken: '' });
    server.on('request', studio.app);
    const found = await discoverSite({ url: `${baseUrl}/lab/shop`, allowLocalhost: true, useHeadless: false });
    ({ slug } = await studio.store.saveSite({ ...found, name: 'Lamp shop', allowLocalhost: true }));
    const moduleName = 'playwright-core';
    const { chromium } = (await import(moduleName)) as PlaywrightModule;
    browser = await chromium.launch({ headless: true, executablePath: getHeadlessEnvironmentStatus().browserPath });
  }, 60000);

  afterAll(async () => {
    await browser?.close();
    await studio?.close();
    server?.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  beforeEach(async () => {
    proxies = await Promise.all([1, 2, 3].map(() => startLocalProxy({ login: 'demo-user:demo' })));
    await studio.store.updateProxies(() => ({ enabled: false, direct: [], list: [] }));
    await open(1440, 900);
  });

  afterEach(async () => {
    await context.close();
    await Promise.all(proxies.map((proxy) => proxy.close()));
  });

  const visible = (locator: PlaywrightLocator) => locator.waitFor({ state: 'visible', timeout: 15000 });
  const panel = () => page.getByRole('region', { name: 'Proxies' });
  const press = (name: string) => panel().getByRole('button', { name, exact: true }).click();
  const list = () => panel().getByRole('textbox', { name: 'Add proxies, one per line' });
  const switchBox = () => panel().getByRole('checkbox', { name: 'Send website visits through these proxies' });
  const row = (at: number) => page.locator(`[data-proxy="${labelOf(at)}"]`);
  const labelOf = (at: number) => `${at + 1} · 127.0.0.1:${proxies[at].port}`;
  const tab = (name: string) => page.locator('header nav').getByRole('button', { name, exact: true }).click();

  async function open(width: number, height: number): Promise<void> {
    await context?.close();
    context = await browser.newContext({ viewport: { width, height } });
    page = await context.newPage();
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  }

  async function addAll(): Promise<void> {
    await list().fill(proxies.map(({ url }) => url).join('\n'));
    await press('Add');
    await visible(row(2).getByText('Not used yet'));
    await switchBox().check();
  }

  async function run(): Promise<string> {
    const answer = page.waitForResponse((response) => response.url().endsWith('/invoke'));
    await page.getByRole('button', { name: /^(Run|Refresh)/ }).first().click();
    const { exits } = JSON.parse(await (await answer).text()) as ExecutionResult;
    const { proxy } = exits!.at(-1)!;
    await visible(page.getByText(proxy).first());
    return proxy;
  }

  it('shows rotation and failover', async () => {
    await tab('Settings');
    await addAll();
    await tab('Playground');
    const used = [await run(), await run(), await run()];
    expect(new Set(used)).toEqual(new Set([0, 1, 2].map(labelOf)));
    const next = [0, 1, 2].findIndex((at) => labelOf(at) === used[0]);
    await proxies[next].stop();
    expect(await run()).toBe(used[1]);
    await visible(page.getByText(`${used[0]} refused the connection → ${used[1]}`));
    await saveShot(page, 'feature-4-playground.png');

    await tab('Settings');
    await visible(row(next).getByText('Paused', { exact: true }));
    await visible(row(next).getByText(/next try in \d+ s · Connection refused/));
    await panel().evaluate((element) => element.scrollIntoView({ block: 'center' }));
    await saveShot(page, 'feature-4-settings.png');
    await proxies[next].start();
    await panel().getByRole('textbox', { name: 'Test address' }).fill(`${baseUrl}/lab/shop`);
    await press('Test all');
    await visible(panel().getByText(/^1: works, .* · 2: works, .* · 3: works, /));
    await visible(row(next).getByText('Ready', { exact: true }));
  }, 90000);

  it('says when none works', async () => {
    await tab('Settings');
    await addAll();
    await tab('Playground');
    const before = (await studio.store.getSite(slug))!.version;
    await Promise.all(proxies.map((proxy) => proxy.stop()));
    await page.getByRole('button', { name: /^(Run|Refresh)/ }).first().click();
    await visible(page.getByText(/No proxy works right now \(3 paused\)\. Next try in \d+ s\./).first());
    expect((await studio.store.getSite(slug))!.version).toBe(before);
  }, 60000);

  it('keeps a wrong list in the box', async () => {
    await tab('Settings');
    const text = `${proxies[0].url}\nsocks5://u:made-up@h:1`;
    await list().fill(text);
    await press('Add');
    await visible(panel().getByText('Nothing was added. Line 2: SOCKS is not supported.'));
    expect(await list().inputValue()).toBe(text);
    expect(await switchBox().isDisabled()).toBe(true);
    expect((await studio.store.getSettings()).proxies!.list).toEqual([]);
  }, 60000);

  it('keeps the keyboard focus', async () => {
    await tab('Settings');
    const use = (control: PlaywrightLocator) =>
      control.evaluate((element) => {
        (element as HTMLElement).focus();
        (element as HTMLElement).click();
      });
    const isFocused = (control: PlaywrightLocator) =>
      vi.waitFor(async () => {
        expect(await panel().locator('.animate-spin').count()).toBe(0);
        expect(await control.evaluate((element) => element === document.activeElement)).toBe(true);
      });
    const remove = (at: number) => row(at).getByRole('button', { name: /^Remove/ });
    await list().fill(proxies.map(({ url }) => url).join('\n'));
    await use(panel().getByRole('button', { name: 'Add', exact: true }));
    await visible(row(2));
    await isFocused(list());
    await use(switchBox());
    await vi.waitFor(async () => expect((await studio.store.getSettings()).proxies!.enabled).toBe(true));
    await isFocused(switchBox());
    await use(switchBox());
    await vi.waitFor(async () => expect((await studio.store.getSettings()).proxies!.enabled).toBe(false));
    await panel().getByRole('textbox', { name: 'Test address' }).fill(`${baseUrl}/lab/shop`);
    const testAll = panel().getByRole('button', { name: 'Test all', exact: true });
    await use(testAll);
    await visible(panel().getByText(/^1: works, /));
    await isFocused(testAll);
    const last = page.locator('[data-proxy]').first().getByRole('button', { name: /^Remove/ });
    await use(remove(0));
    await vi.waitFor(async () => expect(await page.locator('[data-proxy]').count()).toBe(2));
    await isFocused(last);
    await use(page.locator('[data-proxy]').nth(1).getByRole('button', { name: /^Remove/ }));
    await vi.waitFor(async () => expect(await page.locator('[data-proxy]').count()).toBe(1));
    await isFocused(last);
    await use(last);
    await vi.waitFor(async () => expect(await page.locator('[data-proxy]').count()).toBe(0));
    await isFocused(list());
  }, 60000);

  it('shows the whole name of a site with a long slug', async () => {
    const site = (await studio.store.getSite(slug))!;
    const long = { ...site, id: 'long', slug: `a-${'long-'.repeat(12)}slug`, name: 'Lamp shop north' };
    await studio.store.saveSite(long);
    try {
      for (const [width, height] of [[1440, 900], [390, 844]]) {
        await open(width, height);
        const name = page.getByRole('button', { name: 'Select site' }).getByText('Lamp shop north', { exact: true });
        await visible(name);
        expect(await name.evaluate(({ scrollWidth, clientWidth }) => scrollWidth <= clientWidth)).toBe(true);
        await assertNoHorizontalOverflow(page, `site switcher ${width}x${height}`);
      }
    } finally {
      await studio.store.deleteSite(long.id);
    }
  }, 60000);

  it('keeps typed hosts while it refreshes', async () => {
    await tab('Settings');
    const hosts = panel().getByRole('textbox', { name: 'Connect directly to these hosts' });
    await hosts.fill('Intranet.example');
    await page.waitForTimeout(3500);
    expect(await hosts.inputValue()).toBe('Intranet.example');
    await press('Save');
    await vi.waitFor(async () => expect(await hosts.inputValue()).toBe('intranet.example'));
    expect((await studio.store.getSettings()).proxies!.direct).toEqual(['intranet.example']);
  }, 60000);

  it('fits 390x844', async () => {
    await tab('Settings');
    await addAll();
    await proxies[1].stop();
    await panel().getByRole('textbox', { name: 'Test address' }).fill(`${baseUrl}/lab/shop`);
    await press('Test all');
    await visible(row(1).getByText('Paused', { exact: true }));
    await open(390, 844);
    await page.getByLabel('Open navigation').click();
    await page.locator('aside nav').getByRole('button', { name: 'Settings', exact: true }).click();
    await visible(row(1));
    await panel().evaluate((element) => element.scrollIntoView({ block: 'start' }));
    await assertNoHorizontalOverflow(page, 'proxies 390x844');
    await saveShot(page, 'feature-4-mobile.png');
    await list().fill(`${'a'.repeat(52)}.example:8000`);
    await press('Add');
    await visible(panel().getByText(`4 · ${'a'.repeat(52)}.example:8000`));
    await assertNoHorizontalOverflow(page, 'proxies 390x844 with a long host');
  }, 60000);
});

describe('Requests in Studio', () => {
  let dir: string;
  let shop: OrderSite;
  let studio: Web2McpApp;
  let server: http.Server;
  let baseUrl: string;
  let browser: PlaywrightBrowser;
  let contexts: PlaywrightContext[];
  let page: PlaywrightPage;
  const onRequestWaiting = vi.fn();

  beforeAll(async () => {
    const moduleName = 'playwright-core';
    const { chromium } = (await import(moduleName)) as PlaywrightModule;
    browser = await chromium.launch({ headless: true, executablePath: getHeadlessEnvironmentStatus().browserPath });
  }, 60000);
  afterAll(() => browser?.close(), 60000);

  beforeEach(async () => {
    onRequestWaiting.mockReset();
    contexts = [];
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'web2mcp-ui-requests-'));
    shop = await startOrderSite();
    studio = createApp({ store: createBlueprintStore(dir), apiToken: '', onRequestWaiting });
    server = http.createServer(studio.app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    await saveTools([shop.tool]);
    page = await open(1440, 900);
  }, 60000);

  afterEach(async () => {
    await Promise.all(contexts.map((context) => context.close()));
    await studio.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await shop.close();
    await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }, 60000);

  const saveTools = (tools: ToolSpec[]) =>
    studio.store.saveSite({
      id: 'site_shop',
      slug: 'shop',
      name: 'Lamp shop',
      url: shop.url,
      origin: shop.url,
      description: '',
      status: 'healthy',
      version: 1,
      allowLocalhost: true,
      tools,
      createdAt: '2026-12-31T00:00:00.000Z',
      updatedAt: '2026-12-31T00:00:00.000Z',
    });
  const visible = (locator: PlaywrightLocator) => locator.waitFor({ state: 'visible', timeout: 15000 });
  const hidden = (locator: PlaywrightLocator) => locator.waitFor({ state: 'hidden', timeout: 15000 });
  const button = (name: string, on: PlaywrightPage | PlaywrightLocator = page) =>
    on.getByRole('button', { name, exact: true });
  const tab = (name: RegExp) => page.locator('header nav').getByRole('button', { name }).click();
  const card = (id: string) => page.getByRole('article', { name: `Request ${id}` });
  const middle = async (locator: PlaywrightLocator) => {
    const { x, y, width, height } = (await locator.boundingBox())!;
    return { x: x + width / 2, y: y + height / 2 };
  };

  async function open(width: number, height: number): Promise<PlaywrightPage> {
    const context = await browser.newContext({ viewport: { width, height } });
    contexts.push(context);
    const opened = await context.newPage();
    await opened.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    return opened;
  }

  async function ask(note: string): Promise<ActionRequest> {
    const response = await fetch(`${baseUrl}/api/v1/shop/place_order`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ note }),
    });
    return ((await response.json()) as { request: ActionRequest }).request;
  }

  it('refuses a new tool under a taken name, at the name field', async () => {
    const before = (await studio.store.getSite('shop'))!.tools;
    const taken = 'Another tool is already named "place_order".';
    await tab(/Blueprint/);

    await button('Add Custom Tool').click();
    await page.getByPlaceholder('list_featured_items').fill('Place Order');
    await page.getByPlaceholder('field_name (e.g. title)').fill('heading');
    await page.getByPlaceholder('CSS selector (e.g. h2)').fill('h1');
    await button('Save Custom Tool').click();
    const formError = page.locator('#custom-tool-name-error');
    await visible(formError);
    expect(await formError.textContent()).toBe(taken);
    await page.getByPlaceholder('list_featured_items').fill('place_order_2');
    await hidden(formError);
    await button('Cancel').click();

    await button('Visual Field Picker').click();
    await page.getByLabel('Target tool').selectOption('__new__');
    await page.getByLabel('New tool name').fill('place_order');
    await page.locator('#picker-field-name').fill('heading');
    await page.locator('#picker-field-selector').fill('h1');
    await button('Add Field').click();
    await button('Save Tool to Blueprint').click();
    const pickerError = page.locator('#picker-tool-name-error');
    await visible(pickerError);
    expect(await pickerError.textContent()).toBe(taken);
    expect((await studio.store.getSite('shop'))!.tools).toEqual(before);
  }, 60000);

  it('opens the requests when the desktop app asks for them', async () => {
    await page.addInitScript(
      'window.web2mcpDesktop = { onOpenRequests: (listener) => { window.openRequests = listener; } };',
    );
    await page.reload();
    await vi.waitFor(
      () => page.evaluate(() => (window as unknown as { openRequests(): void }).openRequests()),
      15000,
    );
    await visible(page.getByRole('heading', { name: 'Requests' }));
  }, 60000);

  it('asks before it sends what was typed', async () => {
    const listTool: ToolSpec = {
      ...shop.tool,
      id: 'list',
      name: 'list_orders',
      kind: 'collection',
      effect: 'changes',
      actionSteps: undefined,
    };
    await saveTools([listTool, shop.tool]);
    const calls: string[] = [];
    page.on('request', (request) => calls.push(request.url()));
    const count = (end: string) => calls.filter((url) => url.endsWith(end)).length;
    await page.reload();
    for (const name of ['list_orders', 'place_order']) {
      await page.locator(`[data-tool-name="${name}"]`).click();
      await page.locator('#param-note').fill('Ada');
      await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 500)));
    }
    expect(count('/invoke')).toBe(0);

    const question = page.getByRole('dialog', { name: 'Send this?' });
    await button('Refresh').click();
    await visible(question.getByText('Fill note with "Ada"'));
    expect(await page.evaluate(() => document.activeElement!.textContent)).toContain('Fill note with "Ada"');
    await button("Don't send", question).click();
    await hidden(question);
    await vi.waitFor(async () =>
      expect(await button('Refresh').evaluate((element) => element === document.activeElement)).toBe(true),
    );

    await button('Refresh').click();
    await button('Send', question).dblclick();
    await visible(page.getByRole('dialog').getByText(/Thank you, Ada/));
    expect(shop.orders).toEqual([{ note: 'Ada' }]);
    expect(count('/send')).toBe(1);
  }, 60000);

  it('shows what waits from anywhere until it is answered', async () => {
    const note = `<b>Ada</b>${' '.repeat(300)}${'x'.repeat(3000)}END`;
    await tab(/Blueprint/);
    await visible(page.getByLabel('What it does: place_order'));
    await ask(note);
    await visible(page.locator('header nav').getByRole('button', { name: 'Requests 1 waiting' }));

    const phone = await open(390, 844);
    await phone.getByRole('button', { name: 'Open navigation, 1 waiting' }).click();
    await phone.locator('aside nav').getByRole('button', { name: 'Requests 1 waiting' }).click();
    const value = phone.getByRole('article').locator('dd').nth(1);
    await visible(value);
    expect(await value.textContent()).toBe(note);
    expect(
      await value.evaluate(
        ({ scrollWidth, clientWidth, scrollHeight, clientHeight }) =>
          scrollWidth <= clientWidth && scrollHeight <= clientHeight,
      ),
    ).toBe(true);
    await assertNoHorizontalOverflow(phone, 'requests 390x844');

    await page.getByRole('status').getByRole('button', { name: 'Open' }).click();
    await visible(page.getByRole('article').getByText(/asked by REST/));
    await button("Don't send", phone).click();
    await visible(page.getByRole('article').getByText('The answer was no. Nothing was sent.'));
    expect(await button('Send').count()).toBe(0);
    expect(shop.orders).toEqual([]);

    await page.reload();
    await tab(/Requests/);
    const log = page.getByRole('region', { name: 'Log' });
    await visible(log.getByText(/Declined answered in Studio/));
    await button('Clear log').click();
    await hidden(log);
    expect(await studio.requests.list()).toEqual([]);
  }, 60000);

  it('sends only the request that was double clicked', async () => {
    await tab(/Requests/);
    await ask('Ada');
    const second = card((await ask('x'.repeat(725))).id);
    await visible(card((await ask('x'.repeat(9000))).id));
    const send = button('Send', second);
    await send.evaluate((element) => element.scrollIntoView());
    const top = () => second.evaluate((element) => element.getBoundingClientRect().top);
    const topBefore = await top();
    await send.dblclick({ delay: 30 });
    const topAfter = await top();
    await visible(second.getByText('Accepted.', { exact: true }));
    expect((await studio.requests.list()).map(({ state }) => state)).toEqual(['waiting', 'accepted', 'waiting']);
    expect(topAfter).toBe(topBefore);
  }, 60000);

  it('sends nothing when Open is double clicked', async () => {
    await page.setViewportSize({ width: 1600, height: 725 });
    await tab(/Requests/);
    const send = button('Send', card((await ask('Ada')).id));
    await visible(send);
    const sendY = (await middle(send)).y;
    await tab(/Settings/);
    await ask('Bob');
    const openToast = button('Open');
    await visible(openToast);
    await page.setViewportSize({ width: 1600, height: Math.round(725 + sendY - (await middle(openToast)).y) });
    const { x, y } = await middle(openToast);
    await page.mouse.click(x, y);
    await visible(send);
    await page.waitForTimeout(100);
    const box = (await send.boundingBox())!;
    expect(x > box.x && x < box.x + box.width && y > box.y && y < box.y + box.height).toBe(true);
    await page.mouse.down({ clickCount: 2 });
    await page.mouse.up({ clickCount: 2 });
    await page.waitForTimeout(500);
    expect((await studio.requests.list()).map(({ state }) => state)).toEqual(['waiting', 'waiting']);
  }, 60000);

  it('sends nothing when Clear log is double clicked', async () => {
    await tab(/Requests/);
    await page.setViewportSize({ width: 1024, height: 768 });
    const declined = card((await ask('Ada')).id);
    await ask('Bob');
    await visible(card((await ask('Cid')).id));
    await button("Don't send", declined).click();
    await visible(declined.getByText('Declined.', { exact: true }));
    const clear = button('Clear log');
    await clear.scrollIntoViewIfNeeded();
    const { x, y, width, height } = (await clear.boundingBox())!;
    await page.mouse.click(x + width / 2, y + height / 2);
    await hidden(clear);
    await page.mouse.click(x + width / 2, y + height / 2);
    await page.waitForTimeout(500);
    expect((await studio.requests.list()).map(({ state }) => state)).toEqual(['waiting', 'waiting']);
  }, 60000);

  it('keeps every Send in place when an earlier result arrives', async () => {
    await saveTools([{ ...shop.tool, urlTemplate: `${shop.url}/order?answer=never` }]);
    await tab(/Requests/);
    const first = card((await ask('A'.repeat(2000))).id);
    await ask('Bob');
    const third = card((await ask('Cid')).id);
    await visible(third);
    await button('Send', first).click();
    await vi.waitFor(() => expect(shop.orders).toHaveLength(1), 30000);
    const aimed = button('Send', third);
    await aimed.scrollIntoViewIfNeeded();
    const { x, y, width, height } = (await aimed.boundingBox())!;
    shop.release();
    await visible(first.getByText('Accepted.', { exact: true }));
    await page.mouse.click(x + width / 2, y + height / 2);
    await vi.waitFor(() => expect(shop.orders).toHaveLength(2), 30000);
    shop.release();
    expect(shop.orders[1].note).toBe('Cid');
    await first.getByText('What the site said', { exact: true }).click();
    await visible(first.getByText(/Thank you, AAA/));
  }, 90000);

  it('keeps every Send in place when an earlier request was interrupted', async () => {
    await tab(/Requests/);
    const { id } = await ask('Ada');
    const send = button('Send', card((await ask('Bob')).id));
    await visible(send);
    const before = await middle(send);
    const claim = { answer: 'send', at: '2026-12-31T00:00:00.000Z' };
    await fsp.writeFile(path.join(dir, 'requests', id, 'claim.json'), JSON.stringify(claim));
    await visible(page.getByRole('region', { name: 'Log' }).getByText('Unclear'));
    expect(await middle(send)).toEqual(before);
    await visible(card(id).getByText('Unclear.', { exact: true }));
    await button('Clear log').click();
    await hidden(card(id));
  }, 60000);

  it('keeps the notices while the mouse is on one', async () => {
    await vi.waitFor(() => expect(studio.eventBus.getClientCount()).toBe(1), 15000);
    await page.clock.install();
    await ask('Ada');
    await ask('Bob');
    const close = button('Dismiss notification');
    await visible(close.nth(1));
    const { x, y } = await middle(close.nth(1));
    await page.mouse.move(x, y);
    await page.clock.runFor(20000);
    expect(await close.count()).toBe(2);
    await page.mouse.click(x, y);
    await hidden(close.nth(1));
    await page.clock.runFor(20000);
    expect(await close.count()).toBe(1);
    await page.mouse.move(0, 0);
    await page.clock.runFor(20000);
    await hidden(close);
  }, 60000);

  it('drops the notice once the request is seen or answered', async () => {
    await vi.waitFor(() => expect(studio.eventBus.getClientCount()).toBe(1), 15000);
    const notice = button('Open');
    const { id } = await ask('Ada');
    await visible(notice);
    const { x, y } = await middle(notice);
    await page.mouse.move(x, y);
    await studio.requests.answer(id, 'decline', 'ai_app');
    await hidden(notice);

    await ask('Bob');
    await visible(notice);
    await tab(/Requests/);
    const seen = card((await ask('Cid')).id);
    await visible(seen);
    await tab(/Settings/);
    await hidden(seen);
    expect(await notice.count()).toBe(0);
  }, 60000);

  it('says that an answer is folded, and announces the note', async () => {
    const [fill, click] = shop.tool.actionSteps!;
    await saveTools([{ ...shop.tool, actionSteps: [fill, { ...click, selector: '#send' }] }]);
    await tab(/Requests/);
    const request = await ask('Ada');
    const asked = card(request.id);
    await button('Send', asked).click();
    const folded = asked.locator('summary');
    await visible(folded);
    expect(await folded.textContent()).toBe(
      'What the site said · Used "#place-order" because "#send" was gone.',
    );
    const status = (await asked.getByRole('status').textContent())!;
    expect(status).toContain(requestMessage({ ...request, state: 'accepted' }));
    expect(status).toContain('Used "#place-order" because "#send" was gone.');
  }, 60000);

  it('asks even if the list of requests cannot be loaded', async () => {
    await visible(page.locator('#param-note'));
    await page.route('**/api/requests', (route) => route.abort());
    await page.locator('#param-note').fill('Ada');
    await button('Refresh').click();
    await visible(page.getByRole('dialog', { name: 'Send this?' }).getByText('Fill note with "Ada"'));
  }, 60000);

  it('tells an answer that came too late from one that got lost', async () => {
    await tab(/Requests/);
    const late = await ask('Ada');
    await page.route(`**/${late.id}/send`, async (route) => {
      await studio.requests.answer(late.id, 'decline', 'ai_app');
      await route.continue();
    });
    await button('Send', card(late.id)).click();
    await visible(card(late.id).getByText('Declined.', { exact: true }));

    const lost = await ask('Bob');
    await visible(card(lost.id));
    expect(await page.getByRole('article').nth(1).getAttribute('aria-label')).toBe(`Request ${lost.id}`);
    expect(await button('Open').count()).toBe(0);
    let isOffline = true;
    await page.route(`**/${lost.id}/send`, (route) => (isOffline ? route.abort() : route.continue()));
    await button('Send', card(lost.id)).click();
    await visible(card(lost.id).getByText(/may not have arrived/));
    isOffline = false;
    await button('Send', card(lost.id)).click();
    await visible(card(lost.id).getByText('Accepted.', { exact: true }));
    expect(shop.orders).toEqual([{ note: 'Bob' }]);
    const log = page.getByRole('region', { name: 'Log' });
    await visible(log.getByText(/Declined answered in the AI app/));
    await visible(log.getByText(/Accepted answered in Studio/));
  }, 60000);

  it('catches up after the connection was lost', async () => {
    await visible(page.locator('#param-note'));
    await vi.waitFor(() => expect(studio.eventBus.getClientCount()).toBe(1), 15000);
    let reconnect = () => {};
    const isBack = new Promise<void>((resolve) => (reconnect = resolve));
    const onReconnecting = vi.fn();
    await page.route('**/api/events', async (route) => {
      onReconnecting();
      await isBack;
      await route.continue();
    });
    server.closeAllConnections();
    await vi.waitFor(() => expect(onReconnecting).toHaveBeenCalled(), 15000);
    await ask('Ada');
    await vi.waitFor(() => expect(onRequestWaiting).toHaveBeenCalled(), 15000);
    reconnect();
    await visible(page.locator('header nav').getByRole('button', { name: 'Requests 1 waiting' }));
  }, 60000);

  it('lets a tool run without asking only after a warning', async () => {
    await tab(/Blueprint/);
    const effect = page.getByLabel('What it does: place_order');
    const badge = page.getByText('Changes', { exact: true });
    await visible(badge);
    await saveTools([{ ...shop.tool, description: 'Edited elsewhere' }]);
    const savedTool = async () => (await studio.store.getSite('shop'))!.tools[0];
    const editedElsewhere = await savedTool();

    await effect.selectOption('reads');
    const warning = page.getByRole('dialog', { name: 'Run without asking?' });
    await visible(
      warning.getByText('web2mcp will run "place_order" without asking you, including in scheduled checks.'),
    );
    await button('Cancel', warning).click();
    expect(await effect.inputValue()).toBe('changes');
    expect(await savedTool()).toEqual(editedElsewhere);

    await effect.selectOption('reads');
    await button('Set to Reads', warning).click();
    await hidden(badge);
    expect(await savedTool()).toEqual({ ...editedElsewhere, effect: 'reads' });

    await effect.selectOption('changes');
    await visible(badge);
  }, 60000);

  it('keeps the choice to answer in the AI app', async () => {
    const box = page.getByRole('checkbox', { name: /^Also let me answer in my AI app/ });
    await tab(/Settings/);
    await visible(box);
    expect(await box.isChecked()).toBe(false);
    await box.check();
    await button('Save Settings').click();
    await visible(page.getByText('Settings saved'));
    await page.reload();
    await tab(/Settings/);
    await vi.waitFor(async () => expect(await box.isChecked()).toBe(true), 15000);
  }, 60000);
});
