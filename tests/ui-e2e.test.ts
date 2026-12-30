import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp, type Web2McpApp } from '../src/server/app.js';
import {
  closeHeadlessBrowser,
  getHeadlessEnvironmentStatus,
} from '../src/server/discovery/fetcher.js';
import { createBlueprintStore } from '../src/server/store/blueprintStore.js';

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
}

interface PlaywrightFrameLocator {
  locator(selector: string): PlaywrightLocator;
}

interface PlaywrightDownload {
  suggestedFilename(): string;
  path(): Promise<string | null>;
}

interface PlaywrightPage {
  on(event: 'console', listener: (msg: { type(): string; text(): string }) => void): void;
  on(event: 'pageerror', listener: (err: Error) => void): void;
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
  waitForEvent(event: 'download', options?: { timeout?: number }): Promise<PlaywrightDownload>;
  waitForTimeout(timeout: number): Promise<void>;
  evaluate<T>(fn: () => T): Promise<T>;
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
      await page.getByText(/Instant CLI:.*npx web2mcp mcp/).first().waitFor({ state: 'visible', timeout: 10000 });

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
      await page.getByText('10 items').first().waitFor({ state: 'visible', timeout: 15000 });
      await page.getByRole('button', { name: 'Refresh', exact: true }).waitFor({ state: 'visible', timeout: 10000 });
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

      await page.getByRole('button', { name: /Save Settings/i }).click();
      await page.waitForTimeout(300);
      const savedOr = (await (await fetch(`${baseUrl}/api/settings`)).json()) as {
        llm: { provider: string; baseUrl?: string };
      };
      expect(savedOr.llm.provider).toBe('openrouter');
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

      await page.getByText('10 items').first().waitFor({ state: 'visible', timeout: 15000 });
      expect(await page.getByText(/Cached \(\d+ms old\)/).count()).toBe(0);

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
});
