import fsp from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { Browser, Page } from 'playwright-core';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createApp, createDefaultToolExecutor, type Web2McpApp } from '../src/server/app.js';
import { discoverSite } from '../src/server/discovery/discoverSite.js';
import { getHeadlessEnvironmentStatus } from '../src/server/discovery/fetcher.js';
import { createBlueprintStore } from '../src/server/store/blueprintStore.js';

const NAMES = ['Oak Lamp', 'Pine Desk', 'Wool Rug', 'Clay Pot', 'Cork Mat', 'Iron Hook', 'Jute Bag', 'Felt Hat'];
const shop = (price: (at: number) => string) =>
  `<main><h1>Shop</h1><div class="grid">${NAMES.map(
    (name, at) => `<div class="product-card"><h3><a href="/p/${at}">${name}</a></h3>${price(at)}<p class="brand">Nord ${at % 3}</p></div>`,
  ).join('')}</div></main>`;
const everyDay = shop((at) => `<span class="price">$${20 + at}.00</span>`);
const swapped = shop((at) => `<span class="price">$${40 + at}.00</span><b class="now">$${20 + at}.00</b>`);

let studio: Web2McpApp;
let server: http.Server;
let baseUrl: string;
let browser: Browser;
let page: Page;
let html = everyDay;
let dir: string;

beforeAll(async () => {
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'web2mcp-quiet-ui-'));
  server = http.createServer((req, res) => {
    if (!req.url?.startsWith('/shop')) return studio.app(req, res);
    res.setHeader('content-type', 'text/html');
    res.end(html);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const store = createBlueprintStore(dir);
  studio = createApp({ store, baseUrl, allowLocalhost: true, apiToken: '', startWatchdog: false });
  const found = await discoverSite({ url: `${baseUrl}/shop`, name: 'Shop', allowLocalhost: true, useHeadless: false, readPublished: false });
  const site = await store.saveSite({ ...found, allowLocalhost: true });
  const run = async () => createDefaultToolExecutor(store, true)((await store.getSite(site.id))!, found.tools[0].name, {});
  await run();
  html = swapped;
  expect((await run()).warning).toContain('"price" has changed');
  const { chromium } = await import('playwright-core');
  browser = await chromium.launch({ headless: true, executablePath: getHeadlessEnvironmentStatus().browserPath });
  page = await browser.newPage({ viewport: { width: 390, height: 844 } });
}, 60000);

afterAll(async () => {
  await browser?.close();
  await studio?.close();
  server?.closeAllConnections();
  await new Promise((done) => server.close(done));
  await fsp.rm(dir, { recursive: true, force: true });
});

it('Studio names a quiet change until the user says that it is right', async () => {
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  const mark = page.getByLabel('Needs a look');
  const warning = page.getByText(/^This may be wrong: "price" has changed for 8 of 8 known items/);
  await mark.waitFor();
  await page.getByRole('button', { name: /^(Run|Refresh)/ }).first().click();
  await warning.waitFor();
  expect(await page.locator('html').evaluate((root) => root.scrollWidth <= root.clientWidth)).toBe(true);

  await page.getByRole('button', { name: 'This is right' }).click();
  await warning.waitFor({ state: 'hidden' });
  await mark.waitFor({ state: 'hidden' });
  expect((await studio.store.listSites())[0].status).toBe('healthy');
}, 60000);
