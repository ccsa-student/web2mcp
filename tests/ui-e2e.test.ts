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
  fill(value: string, options?: { timeout?: number }): Promise<void>;
  selectOption(value: string, options?: { timeout?: number }): Promise<string[]>;
  waitFor(options?: { state?: 'visible' | 'hidden' | 'attached' | 'detached'; timeout?: number }): Promise<void>;
  textContent(options?: { timeout?: number }): Promise<string | null>;
  isVisible(): Promise<boolean>;
  count(): Promise<number>;
}

interface PlaywrightPage {
  on(event: 'console', listener: (msg: { type(): string; text(): string }) => void): void;
  on(event: 'pageerror', listener: (err: Error) => void): void;
  goto(url: string, options?: { waitUntil?: string; timeout?: number }): Promise<unknown>;
  locator(selector: string): PlaywrightLocator;
  getByRole(role: string, options?: { name?: string | RegExp; exact?: boolean }): PlaywrightLocator;
  getByText(text: string | RegExp, options?: { exact?: boolean }): PlaywrightLocator;
  getByPlaceholder(text: string | RegExp): PlaywrightLocator;
  getByLabel(text: string | RegExp): PlaywrightLocator;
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
  newContext(options?: { viewport?: { width: number; height: number } }): Promise<PlaywrightContext>;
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
  let browser: PlaywrightBrowser | null = null;

  beforeAll(async () => {
    const distIndex = path.resolve(process.cwd(), 'dist', 'web', 'index.html');
    expect(fs.existsSync(distIndex), 'dist/web/index.html must be built before UI E2E tests').toBe(true);

    const env = getHeadlessEnvironmentStatus();
    expect(env.ready).toBe(true);

    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'web2mcp-ui-e2e-'));
    const store = createBlueprintStore(tmpDir);
    webApp = createApp({ store, allowLocalhost: true, startWatchdog: false });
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
    await closeHeadlessBrowser();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }, 20000);

  it('completes full desktop interactive workflow with zero console/page errors and verifies true 390x844 mobile layout across every view', async () => {
    expect(browser).not.toBeNull();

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
        consoleErrors.push(`[desktop console.error] ${text}`);
      }
    });
    page.on('pageerror', (err) => {
      pageErrors.push(`[desktop pageerror] ${err.message}`);
    });

    try {
      await page.goto(baseUrl, { waitUntil: 'networkidle', timeout: 20000 });

      await page.locator('aside').getByRole('button', { name: 'Discover Site' }).click();
      await page.getByText('Discover Website').waitFor({ state: 'visible', timeout: 10000 });
      await page.getByText(/Ready/i).first().waitFor({ state: 'visible', timeout: 10000 });

      await page.getByRole('button', { name: /Drift Lab Shop/i }).click();
      await page.getByText('Drift Lab Shop — Playground').waitFor({ state: 'visible', timeout: 20000 });
      await page.locator('aside').getByText('/lab-shop').waitFor({ state: 'visible', timeout: 10000 });

      await page.locator('#playground-tool-select').selectOption('list_products');
      await page.locator('#param-maxPages').waitFor({ state: 'visible', timeout: 10000 });
      await page.locator('#param-maxPages').fill('2');
      await page.getByRole('button', { name: 'Invoke Tool' }).click();

      await page.getByText('16 items').waitFor({ state: 'visible', timeout: 15000 });
      await page.getByText('2 pages fetched').waitFor({ state: 'visible', timeout: 10000 });

      await page.getByRole('button', { name: 'OpenAPI', exact: true }).click();
      await page.getByText('"openapi": "3.1.0"').waitFor({ state: 'visible', timeout: 10000 });

      await page.getByRole('button', { name: 'Antigravity', exact: true }).click();
      await page.getByText('/mcp/lab-shop').first().waitFor({ state: 'visible', timeout: 10000 });

      await page.evaluate(() => {
        document.querySelector('main')?.scrollTo(0, 0);
      });
      await saveShot(page, 'ui-desktop-playground.png');

      await page.locator('aside nav').getByRole('button', { name: /Drift Lab/i }).click();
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

      await page.locator('aside nav').getByRole('button', { name: /Self-Heal Log/i }).click();
      await page.getByText('Self-Heal Log & Revisions').waitFor({ state: 'visible', timeout: 10000 });
      await page.getByText(/Selector Diffs \(/).first().waitFor({ state: 'visible', timeout: 10000 });
      await saveShot(page, 'ui-desktop-heal-timeline.png');

      await page.getByRole('button', { name: 'Rollback', exact: true }).first().click();
      await page.getByRole('button', { name: 'Rollback Blueprint', exact: true }).click();
      await page.getByText(/Active blueprint is now v3/i).waitFor({ state: 'visible', timeout: 10000 });

      await page.locator('aside').getByRole('button', { name: 'Discover Site' }).click();
      await page.getByText('Discover Website').waitFor({ state: 'visible', timeout: 10000 });
      await page.getByRole('button', { name: /JS-Rendered SPA/i }).click();
      await page.getByText('Drift Lab SPA — Playground').waitFor({ state: 'visible', timeout: 25000 });

      await page.locator('aside nav').getByRole('button', { name: /Blueprint/i }).click();
      await page.getByText('Drift Lab SPA — Blueprint').waitFor({ state: 'visible', timeout: 10000 });
      await page.getByText('Headless JS').first().waitFor({ state: 'visible', timeout: 10000 });
      await page.getByText('Captured XHR / JSON APIs').waitFor({ state: 'visible', timeout: 10000 });
      await page.getByText(/\/lab\/spa\/api\/catalog/).first().waitFor({ state: 'visible', timeout: 10000 });
      await saveShot(page, 'ui-desktop-blueprint-spa.png');

      await page.getByRole('button', { name: 'Add Custom Tool' }).click();
      await page.getByPlaceholder('list_featured_items').fill('get_spa_heading');
      await page.getByPlaceholder('field_name (e.g. title)').fill('heading');
      await page.getByPlaceholder('CSS selector (e.g. h2)').fill('h1');
      await page.getByRole('button', { name: 'Save Custom Tool' }).click();
      await page.getByText('get_spa_heading').first().waitFor({ state: 'visible', timeout: 10000 });

      await page.locator('aside nav').getByRole('button', { name: /Drift Lab/i }).click();
      await page.getByRole('button', { name: /JS-Rendered SPA/i }).click();
      await page.getByText('(spa @ v1)').waitFor({ state: 'visible', timeout: 10000 });
      await page.getByRole('button', { name: /Invoke & Watch Self-Heal/i }).click();
      await page.getByText('Healthy Extraction').waitFor({ state: 'visible', timeout: 20000 });
      await saveShot(page, 'ui-desktop-drift-lab-spa.png');

      await page.locator('aside nav').getByRole('button', { name: /Settings/i }).click();
      await page.getByText('Headless Browser Engine').waitFor({ state: 'visible', timeout: 10000 });
      await page.getByText(/Playwright \+ .+ Ready/i).waitFor({ state: 'visible', timeout: 10000 });
      await saveShot(page, 'ui-desktop-settings.png');
    } finally {
      await desktopCtx.close();
    }

    webApp.setLabVersion('shop', 'v1');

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
      await mobilePage.goto(baseUrl, { waitUntil: 'networkidle', timeout: 20000 });
      await mobilePage.getByRole('button', { name: 'Invoke Tool' }).waitFor({ state: 'visible', timeout: 15000 });
      await mobilePage.getByRole('button', { name: 'Invoke Tool' }).click();
      await mobilePage.getByText('Success').waitFor({ state: 'visible', timeout: 15000 });
      await mobilePage.waitForTimeout(200);
      await assertNoHorizontalOverflow(mobilePage, 'mobile 390x844 Playground');
      await saveShot(mobilePage, 'ui-mobile-390-playground.png');

      await openMobileNavAndClick(/Blueprint/i);
      await mobilePage.getByText(/— Blueprint/).waitFor({ state: 'visible', timeout: 10000 });
      await assertNoHorizontalOverflow(mobilePage, 'mobile 390x844 Blueprint');
      await saveShot(mobilePage, 'ui-mobile-390-blueprint.png');

      await openMobileNavAndClick(/Self-Heal Log/i);
      await mobilePage.getByText('Self-Heal Log & Revisions').waitFor({ state: 'visible', timeout: 10000 });
      await assertNoHorizontalOverflow(mobilePage, 'mobile 390x844 Self-Heal Log');

      await openMobileNavAndClick(/Drift Lab/i);
      await mobilePage.getByRole('button', { name: /JS-Rendered SPA/i }).waitFor({ state: 'visible', timeout: 10000 });
      await assertNoHorizontalOverflow(mobilePage, 'mobile 390x844 Drift Lab');
      await saveShot(mobilePage, 'ui-mobile-390-drift-lab.png');

      await openMobileNavAndClick(/Settings/i);
      await mobilePage.getByText('Headless Browser Engine').waitFor({ state: 'visible', timeout: 10000 });
      await assertNoHorizontalOverflow(mobilePage, 'mobile 390x844 Settings');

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
});
