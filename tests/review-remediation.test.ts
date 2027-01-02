import * as cheerio from 'cheerio';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { HealEvent, SiteBlueprint, ToolSpec } from '../src/shared/types.js';
import { createApp, type UnlatchApp } from '../src/server/app.js';
import { discoverSite } from '../src/server/discovery/discoverSite.js';
import {
  assertSafeResolvedUrl,
  assertSafeUrl,
  closeHeadlessBrowser,
  fetchPage,
  getSameOriginHeaders,
  stripHeadersForCrossOrigin,
  UnsafeUrlError,
  type DnsLookupFn,
} from '../src/server/discovery/fetcher.js';
import { fetchWithHeadlessBrowser } from '../src/server/discovery/headlessBrowser.js';
import { executeTool } from '../src/server/healing/healingEngine.js';
import { runTier2JsonHealer } from '../src/server/healing/jsonHealer.js';
import { runTier2Synthesizer } from '../src/server/healing/tier2Synthesizer.js';
import {
  createBlueprintStore,
  MAX_HEAL_EVENTS,
  type BlueprintStore,
} from '../src/server/store/blueprintStore.js';
import { createWatchdogScheduler } from '../src/server/watchdog/scheduler.js';

function listenServer(server: http.Server): Promise<{ port: number; baseUrl: string }> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr && typeof addr === 'object') {
        resolve({ port: addr.port, baseUrl: `http://127.0.0.1:${addr.port}` });
      }
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

function makePriceField(selector: string, jsonPath?: string) {
  return {
    name: 'price',
    description: 'Product price',
    strategy: (jsonPath ? 'json_api' : 'css') as 'json_api' | 'css',
    selector: jsonPath ? '' : selector,
    jsonPath,
    fallbackSelectors: [],
    valueType: 'price' as const,
    required: true,
    fingerprint: {
      valueType: 'price' as const,
      lengthMin: 5,
      lengthMax: 8,
      lengthAvg: 6.5,
      regexHint: '^\\$?\\d+(?:\\.\\d{2})?$',
      semanticTokens: ['price', 'cost', 'usd'],
      preferredTags: jsonPath ? [] : ['span'],
      attributeHints: [],
      structuralDepth: 2,
      sampleValues: ['$129.99', '$84.50', '$219.00'],
    },
  };
}

function makeTitleField(selector: string, jsonPath?: string) {
  return {
    name: 'title',
    description: 'Product title',
    strategy: (jsonPath ? 'json_api' : 'css') as 'json_api' | 'css',
    selector: jsonPath ? '' : selector,
    jsonPath,
    fallbackSelectors: [],
    valueType: 'text' as const,
    required: true,
    fingerprint: {
      valueType: 'text' as const,
      lengthMin: 12,
      lengthMax: 32,
      lengthAvg: 22,
      semanticTokens: ['title', 'name', 'product'],
      preferredTags: jsonPath ? [] : ['h3'],
      attributeHints: [],
      structuralDepth: 2,
      sampleValues: ['Alpine Trekking Poles', 'Merino Ridge Base Layer', 'Summit Sleeping Bag'],
    },
  };
}

describe('Code Review Security, Correctness & Reliability Regressions', () => {
  const serversToClose: http.Server[] = [];
  const appsToClose: UnlatchApp[] = [];
  const dirsToRemove: string[] = [];

  let authBaseUrl = '';
  let openBaseUrl = '';
  let openApp: UnlatchApp;
  const apiToken = 'review-remediation-secret-token-7712';

  beforeAll(async () => {
    const authDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'unlatch-rev-auth-'));
    dirsToRemove.push(authDir);
    const authApp = createApp({
      store: createBlueprintStore(authDir),
      allowLocalhost: true,
      startWatchdog: false,
      apiToken,
    });
    appsToClose.push(authApp);
    const authServer = http.createServer(authApp.app);
    serversToClose.push(authServer);
    authBaseUrl = (await listenServer(authServer)).baseUrl;

    const openDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'unlatch-rev-open-'));
    dirsToRemove.push(openDir);
    openApp = createApp({
      store: createBlueprintStore(openDir),
      allowLocalhost: true,
      startWatchdog: false,
      apiToken: '',
    });
    appsToClose.push(openApp);
    const openServer = http.createServer(openApp.app);
    serversToClose.push(openServer);
    openBaseUrl = (await listenServer(openServer)).baseUrl;
  });

  afterAll(async () => {
    for (const app of appsToClose) {
      await app.close();
    }
    await closeHeadlessBrowser();
    for (const srv of serversToClose) {
      await closeServer(srv);
    }
    for (const dir of dirsToRemove) {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  }, 30000);

  it('blocks mixed-case API and MCP auth token bypasses with 401', async () => {
    const paths = ['/API/settings', '/Api/sites', '/MCP/shop', '/McP/shop'];
    for (const p of paths) {
      const res = await fetch(`${authBaseUrl}${p}`);
      expect(res.status, `Expected 401 for ${p}`).toBe(401);
      const body = (await res.json()) as { error: string; authRequired: boolean };
      expect(body.error).toBe('Unauthorized');
      expect(body.authRequired).toBe(true);
    }

    const withToken = await fetch(`${authBaseUrl}/Api/sites`, {
      headers: { Authorization: `Bearer ${apiToken}` },
    });
    expect(withToken.status).toBe(200);
  });

  it('blocks GET tool invocation with 405 + Allow: POST and non-JSON POST with 415 on both /invoke and /api/v1', async () => {
    const disc = await fetch(`${openBaseUrl}/api/sites/discover`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        url: `${openBaseUrl}/lab/shop`,
        slug: 'method-guard-shop',
        allowLocalhost: true,
      }),
    });
    expect(disc.status).toBe(201);

    const getInvoke = await fetch(
      `${openBaseUrl}/api/sites/method-guard-shop/tools/list_products/invoke`,
    );
    expect(getInvoke.status).toBe(405);
    expect(getInvoke.headers.get('allow')).toBe('POST');

    const getV1 = await fetch(`${openBaseUrl}/api/v1/method-guard-shop/list_products`);
    expect(getV1.status).toBe(405);
    expect(getV1.headers.get('allow')).toBe('POST');

    const formInvoke = await fetch(
      `${openBaseUrl}/api/sites/method-guard-shop/tools/list_products/invoke`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'limit=2',
      },
    );
    expect(formInvoke.status).toBe(415);

    const formV1 = await fetch(`${openBaseUrl}/api/v1/method-guard-shop/list_products`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: '{"limit":2}',
    });
    expect(formV1.status).toBe(415);

    const jsonInvoke = await fetch(`${openBaseUrl}/api/v1/method-guard-shop/list_products`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ limit: 2 }),
    });
    expect(jsonInvoke.status).toBe(200);
  });

  it('blocks DNS-rebinding SSRF via assertSafeResolvedUrl and allows real domains starting with fc/fd/fe80', async () => {
    expect(() => assertSafeUrl('https://fda.gov')).not.toThrow();
    expect(() => assertSafeUrl('https://fcc.gov')).not.toThrow();
    expect(() => assertSafeUrl('https://fe80-portal.example.org')).not.toThrow();

    const lookupToLoopback: DnsLookupFn = async () => [{ address: '127.0.0.1', family: 4 }];
    await expect(
      assertSafeResolvedUrl('https://public.example/api', {
        allowLocalhost: false,
        lookupImpl: lookupToLoopback,
      }),
    ).rejects.toThrow(UnsafeUrlError);

    const lookupToMetadata: DnsLookupFn = async () => [
      { address: '169.254.169.254', family: 4 },
    ];
    await expect(
      assertSafeResolvedUrl('https://public.example/meta', {
        allowLocalhost: true,
        lookupImpl: lookupToMetadata,
      }),
    ).rejects.toThrow(UnsafeUrlError);

    await expect(
      fetchPage('https://public.example/meta', {
        allowLocalhost: true,
        lookupImpl: lookupToMetadata,
        maxRetries: 0,
      }),
    ).rejects.toThrow(UnsafeUrlError);

    const lookupToPublic: DnsLookupFn = async () => [{ address: '93.184.216.34', family: 4 }];
    await expect(
      assertSafeResolvedUrl('https://fda.gov/drugs', {
        allowLocalhost: false,
        lookupImpl: lookupToPublic,
      }),
    ).resolves.toBeInstanceOf(URL);
  });

  it('enforces headless Chromium security: no --no-sandbox by default, blocks 302->169.254.169.254 directly in headless mode, and strips Authorization cross-origin', async () => {
    const headlessSrc = await fsp.readFile(
      path.resolve('src/server/discovery/headlessBrowser.ts'),
      'utf8',
    );
    expect(headlessSrc).toContain("process.env.UNLATCH_HEADLESS_NO_SANDBOX === 'true'");
    expect(headlessSrc).not.toMatch(/const args\s*=\s*\[[^\]]*--no-sandbox/);

    const receivedOriginA: Array<{ path: string; auth?: string }> = [];
    const receivedOriginB: Array<{ path: string; auth?: string }> = [];

    let originBBase = '';
    const originB = http.createServer((req, res) => {
      receivedOriginB.push({
        path: req.url || '/',
        auth: req.headers.authorization,
      });
      if (req.url === '/api/data') {
        res.writeHead(200, {
          'content-type': 'application/json',
          'access-control-allow-origin': '*',
          'access-control-allow-headers': '*',
        });
        res.end(JSON.stringify({ items: [{ title: 'Cross-origin item' }] }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<html><body><main id="app"><h1>Cross Origin Target Page Content</h1></main></body></html>');
    });
    serversToClose.push(originB);
    originBBase = (await listenServer(originB)).baseUrl;

    const originA = http.createServer((req, res) => {
      receivedOriginA.push({
        path: req.url || '/',
        auth: req.headers.authorization,
      });
      if (req.url === '/redirect-meta') {
        res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
        res.end();
        return;
      }
      if (req.url === '/redirect-cross') {
        res.writeHead(302, { location: `${originBBase}/landed` });
        res.end();
        return;
      }
      if (req.url === '/subresource-page') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html><body><main id="app"></main>
<script>
fetch(${JSON.stringify(`${originBBase}/api/data`)}).then(r => r.json()).then(d => {
  const el = document.createElement('div');
  el.id = 'out';
  el.textContent = 'Loaded ' + d.items[0].title + ' successfully';
  document.getElementById('app').appendChild(el);
}).catch(err => {
  const el = document.createElement('div');
  el.id = 'err';
  el.textContent = 'FETCH_ERR: ' + String(err);
  document.getElementById('app').appendChild(el);
});
</script></body></html>`);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    serversToClose.push(originA);
    const originABase = (await listenServer(originA)).baseUrl;

    await expect(
      fetchWithHeadlessBrowser(`${originABase}/redirect-meta`, {
        allowLocalhost: true,
        timeoutMs: 10000,
      }),
    ).rejects.toThrow(UnsafeUrlError);

    const subRes = await fetchWithHeadlessBrowser(`${originABase}/subresource-page`, {
      allowLocalhost: true,
      timeoutMs: 12000,
      headers: { Authorization: 'Bearer top-secret-site-token' },
    });
    expect(
      subRes.html,
      `receivedOriginB=${JSON.stringify(receivedOriginB)} receivedOriginA=${JSON.stringify(receivedOriginA)}`,
    ).toContain('Cross-origin item');

    const redirRes = await fetchWithHeadlessBrowser(`${originABase}/redirect-cross`, {
      allowLocalhost: true,
      timeoutMs: 12000,
      headers: { Authorization: 'Bearer top-secret-site-token' },
    });
    expect(redirRes.finalUrl).toContain(`${originBBase}/landed`);
    expect(redirRes.html).toContain('Cross Origin Target Page Content');

    expect(receivedOriginA.some((r) => r.path === '/subresource-page' && r.auth === 'Bearer top-secret-site-token')).toBe(true);
    expect(receivedOriginA.some((r) => r.path === '/redirect-cross' && r.auth === 'Bearer top-secret-site-token')).toBe(true);
    expect(receivedOriginB.length).toBeGreaterThanOrEqual(2);
    for (const hit of receivedOriginB) {
      expect(hit.auth).toBeUndefined();
    }
  }, 45000);

  it('enforces body-streaming timeout and maxResponseBytes size cap in fetchPage', async () => {
    const streamServer = http.createServer((req, res) => {
      if (req.url === '/slow-stream') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.write('<html><body>start');
        const timer = setTimeout(() => {
          if (!res.writableEnded) {
            res.end('end</body></html>');
          }
        }, 1200);
        res.on('close', () => clearTimeout(timer));
        return;
      }
      if (req.url === '/large-body') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<html><body>' + 'A'.repeat(25_000) + '</body></html>');
        return;
      }
      res.writeHead(404);
      res.end();
    });
    serversToClose.push(streamServer);
    const { baseUrl } = await listenServer(streamServer);

    const slowRes = await fetchPage(`${baseUrl}/slow-stream`, {
      allowLocalhost: true,
      timeoutMs: 150,
      maxRetries: 0,
    });
    expect(slowRes.ok).toBe(false);
    expect(slowRes.transientError).toBe(true);

    const largeRes = await fetchPage(`${baseUrl}/large-body`, {
      allowLocalhost: true,
      maxResponseBytes: 4096,
      maxRetries: 0,
    });
    expect(largeRes.ok).toBe(false);
    expect(largeRes.transientError).toBe(false);
    expect(largeRes.error).toMatch(/exceeded maximum allowed size/i);
  });

  it('strips sensitive headers on cross-origin HTTP redirect, pagination, and caller-URL override', async () => {
    const sameHeaders = getSameOriginHeaders(
      'https://a.example/other',
      'https://a.example',
      { Authorization: 'Bearer secret', 'X-Custom': '1' },
    );
    expect(sameHeaders).toEqual({ Authorization: 'Bearer secret', 'X-Custom': '1' });
    expect(
      getSameOriginHeaders('https://b.example/other', 'https://a.example', {
        Authorization: 'Bearer secret',
      }),
    ).toBeUndefined();
    expect(
      stripHeadersForCrossOrigin(
        {
          Authorization: 'Bearer secret',
          Cookie: 'sid=1',
          'X-Api-Key': 'k',
          'X-Custom': 'custom',
          Accept: 'text/html',
        },
        new Set(['x-custom']),
      ),
    ).toEqual({ Accept: 'text/html' });

    const bHits: Array<{ path: string; auth?: string; cookie?: string; apiKey?: string }> = [];
    const serverB = http.createServer((req, res) => {
      bHits.push({
        path: req.url || '/',
        auth: req.headers.authorization,
        cookie: req.headers.cookie,
        apiKey: typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : undefined,
      });
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<html><body><main>
        <article class="item-card"><h3 class="item-title">Remote Alpha</h3><span class="item-price">$10.00</span></article>
        <article class="item-card"><h3 class="item-title">Remote Beta</h3><span class="item-price">$20.00</span></article>
      </main></body></html>`);
    });
    serversToClose.push(serverB);
    const serverBBase = (await listenServer(serverB)).baseUrl;

    const aHits: Array<{ path: string; auth?: string }> = [];
    const serverA = http.createServer((req, res) => {
      aHits.push({ path: req.url || '/', auth: req.headers.authorization });
      if (req.url === '/redir') {
        res.writeHead(302, { location: `${serverBBase}/from-redir` });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<html><body><main>
        <article class="item-card"><h3 class="item-title">Local One</h3><span class="item-price">$11.00</span></article>
        <article class="item-card"><h3 class="item-title">Local Two</h3><span class="item-price">$22.00</span></article>
        <a class="next-page" href="${serverBBase}/page-2">Next</a>
      </main></body></html>`);
    });
    serversToClose.push(serverA);
    const serverABase = (await listenServer(serverA)).baseUrl;

    const secretHeaders = {
      Authorization: 'Bearer origin-a-secret',
      Cookie: 'session=abc',
      'X-Api-Key': 'key-123',
    };

    const redirFetch = await fetchPage(`${serverABase}/redir`, {
      allowLocalhost: true,
      headers: secretHeaders,
      maxRetries: 0,
    });
    expect(redirFetch.ok).toBe(true);
    expect(redirFetch.url).toBe(`${serverBBase}/from-redir`);

    const bp: SiteBlueprint = {
      id: 'site_hdr_scope',
      slug: 'hdr-scope',
      name: 'Header Scope Site',
      description: 'Header scope test site',
      url: `${serverABase}/list`,
      origin: new URL(serverABase).origin,
      version: 1,
      status: 'healthy',
      useHeadless: false,
      headers: secretHeaders,
      tools: [
        {
          id: 'tool_list',
          name: 'list_items',
          description: 'List items',
          kind: 'collection',
          method: 'GET',
          urlTemplate: `${serverABase}/list`,
          containerSelector: 'article.item-card',
          paginationSelector: 'a.next-page',
          params: [
            {
              name: 'url',
              description: 'Optional URL override',
              type: 'string',
              required: false,
              in: 'url',
            },
          ],
          fields: [makeTitleField('h3.item-title'), makePriceField('span.item-price')],
          baselineSampleCount: 2,
        },
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const paginated = await executeTool({
      blueprint: bp,
      toolName: 'list_items',
      params: { maxPages: 2 },
      allowLocalhost: true,
    });
    expect(paginated.ok).toBe(true);
    expect(paginated.itemCount).toBe(4);

    const callerOverride = await executeTool({
      blueprint: bp,
      toolName: 'list_items',
      params: { url: `${serverBBase}/override` },
      allowLocalhost: true,
    });
    expect(callerOverride.ok).toBe(true);

    expect(aHits.some((h) => h.auth === 'Bearer origin-a-secret')).toBe(true);
    expect(bHits.map((h) => h.path)).toEqual(
      expect.arrayContaining(['/from-redir', '/page-2', '/override']),
    );
    for (const hit of bHits) {
      expect(hit.auth).toBeUndefined();
      expect(hit.cookie).toBeUndefined();
      expect(hit.apiKey).toBeUndefined();
    }
  });

  it('clears LLM baseUrl on explicit empty string and on provider switch', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'unlatch-rev-llm-'));
    dirsToRemove.push(dir);
    const store = createBlueprintStore(dir);

    await store.updateSettings({
      llm: {
        provider: 'openrouter',
        enabled: true,
        model: 'deepseek/deepseek-v4.1-flash-1214',
        baseUrl: 'https://openrouter.ai/api/v1',
      },
    });
    expect((await store.getSettings()).llm.baseUrl).toBe('https://openrouter.ai/api/v1');

    await store.updateSettings({
      llm: {
        provider: 'openai',
        model: 'gpt-4o-mini',
      },
    });
    expect((await store.getSettings()).llm.provider).toBe('openai');
    expect((await store.getSettings()).llm.baseUrl).toBeUndefined();

    await store.updateSettings({
      llm: {
        baseUrl: 'https://custom.proxy.example/v1',
      },
    });
    expect((await store.getSettings()).llm.baseUrl).toBe('https://custom.proxy.example/v1');

    await store.updateSettings({
      llm: {
        baseUrl: '',
      },
    });
    expect((await store.getSettings()).llm.baseUrl).toBeUndefined();
  });

  it('refuses false-positive healing when price is removed and unrelated numeric field is added (Tier 2 DOM and Tier 2 JSON)', () => {
    const domTool: ToolSpec = {
      id: 'tool_dom_fp',
      name: 'list_products',
      description: 'List products',
      kind: 'collection',
      method: 'GET',
      urlTemplate: 'https://shop.example/catalog',
      containerSelector: 'article.product-card',
      params: [],
      fields: [makeTitleField('h3.product-title'), makePriceField('span.product-price')],
      baselineSampleCount: 3,
    };

    const driftedDomHtml = `<html><body><main>
      <div class="catalog-row"><h3 class="item-title">Alpine Trekking Poles</h3><span class="weight-grams">420</span><span class="stock-count">18</span></div>
      <div class="catalog-row"><h3 class="item-title">Merino Ridge Base Layer</h3><span class="weight-grams">280</span><span class="stock-count">9</span></div>
      <div class="catalog-row"><h3 class="item-title">Summit Sleeping Bag</h3><span class="weight-grams">950</span><span class="stock-count">4</span></div>
    </main></body></html>`;

    const domRes = runTier2Synthesizer(
      cheerio.load(driftedDomHtml),
      driftedDomHtml,
      domTool,
      'https://shop.example/catalog',
    );
    expect(domRes.succeeded).toBe(false);

    const jsonTool: ToolSpec = {
      id: 'tool_json_fp',
      name: 'fetch_products_api',
      description: 'Fetch products JSON',
      kind: 'collection',
      sourceMode: 'json_api',
      method: 'GET',
      urlTemplate: 'https://shop.example/api/products',
      itemsJsonPath: 'items',
      params: [],
      fields: [makeTitleField('', 'title'), makePriceField('', 'price')],
      baselineSampleCount: 3,
    };

    const driftedJsonPayload = {
      items: [
        { title: 'Alpine Trekking Poles', weight_grams: 420, stock_count: 18 },
        { title: 'Merino Ridge Base Layer', weight_grams: 280, stock_count: 9 },
        { title: 'Summit Sleeping Bag', weight_grams: 950, stock_count: 4 },
      ],
    };

    const jsonRes = runTier2JsonHealer(
      driftedJsonPayload,
      jsonTool,
      'https://shop.example/api/products',
    );
    expect(jsonRes.succeeded).toBe(false);
  });

  it('heals caller-overridden url param ephemerally without overwriting shared blueprint in store', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'unlatch-rev-ephem-'));
    dirsToRemove.push(dir);
    const store = createBlueprintStore(dir);

    const bp = await discoverSite({
      url: `${openBaseUrl}/lab/shop`,
      slug: 'ephemeral-url-shop',
      allowLocalhost: true,
    });
    const altServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<html><body><main>
        <div class="alt-card"><h3 class="alt-title">Alpine Trekking Poles</h3><span class="alt-price">$129.99</span></div>
        <div class="alt-card"><h3 class="alt-title">Merino Ridge Base Layer</h3><span class="alt-price">$84.50</span></div>
        <div class="alt-card"><h3 class="alt-title">Summit Sleeping Bag</h3><span class="alt-price">$219.00</span></div>
      </main></body></html>`);
    });
    serversToClose.push(altServer);
    const { baseUrl: altUrl } = await listenServer(altServer);

    const customBp: SiteBlueprint = {
      ...bp,
      id: 'site_ephemeral_url',
      slug: 'ephemeral-url-shop',
      origin: new URL(openBaseUrl).origin,
      tools: [
        {
          id: 'tool_ephem_list',
          name: 'list_products',
          description: 'List products with url override',
          kind: 'collection',
          method: 'GET',
          urlTemplate: `${openBaseUrl}/lab/shop`,
          containerSelector: 'article.product-card',
          params: [
            {
              name: 'url',
              description: 'Optional target URL',
              type: 'string',
              required: false,
              in: 'url',
            },
          ],
          fields: [makeTitleField('h3.product-title'), makePriceField('span.product-price')],
          baselineSampleCount: 3,
        },
      ],
    };
    const savedCustom = await store.saveSite(customBp);

    const res = await executeTool({
      blueprint: savedCustom,
      toolName: 'list_products',
      params: { url: `${altUrl}/custom-catalog` },
      store,
      allowLocalhost: true,
    });
    expect(res.ok, res.error).toBe(true);
    expect(res.healed).toBe(true);

    const storedAfter = await store.getSite(savedCustom.id);
    expect(storedAfter?.version).toBe(1);
    expect(storedAfter?.tools.find((t) => t.name === 'list_products')?.containerSelector).toBe(
      'article.product-card',
    );
    expect(await store.listRevisions(savedCustom.id)).toHaveLength(1);
    expect(await store.listHealEvents({ siteId: savedCustom.id })).toHaveLength(0);
  });

  it('returns ok: true and itemCount: 0 for empty JSON API filtered/search response without triggering healing', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'unlatch-rev-empty-json-'));
    dirsToRemove.push(dir);
    const store = createBlueprintStore(dir);

    const apiServer = http.createServer((req, res) => {
      const parsed = new URL(req.url || '/', 'http://127.0.0.1');
      res.writeHead(200, { 'content-type': 'application/json' });
      if (
        parsed.searchParams.get('q') === 'nonexistent' ||
        parsed.searchParams.get('query') === 'nonexistent'
      ) {
        res.end(JSON.stringify({ items: [] }));
        return;
      }
      res.end(
        JSON.stringify({
          items: [
            { title: 'Gadget Alpha', price: '$99.00' },
            { title: 'Gadget Beta', price: '$149.00' },
          ],
        }),
      );
    });
    serversToClose.push(apiServer);
    const { baseUrl } = await listenServer(apiServer);

    const bp: SiteBlueprint = {
      id: 'site_empty_json',
      slug: 'empty-json',
      name: 'Empty JSON Filter Site',
      description: 'Empty JSON filter test site',
      url: baseUrl,
      origin: new URL(baseUrl).origin,
      version: 1,
      status: 'healthy',
      useHeadless: false,
      tools: [
        {
          id: 'tool_search_json',
          name: 'search_gadgets',
          description: 'Search gadgets API',
          kind: 'collection',
          sourceMode: 'json_api',
          method: 'GET',
          urlTemplate: `${baseUrl}/api/gadgets?q={{query}}`,
          itemsJsonPath: 'items',
          params: [
            {
              name: 'query',
              description: 'Search query',
              type: 'string',
              required: false,
              in: 'query',
            },
          ],
          fields: [makeTitleField('', 'title'), makePriceField('', 'price')],
          baselineSampleCount: 2,
        },
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const saved = await store.saveSite(bp);

    const res = await executeTool({
      blueprint: saved,
      toolName: 'search_gadgets',
      params: { query: 'nonexistent' },
      store,
      allowLocalhost: true,
    });
    expect(res.ok, res.error).toBe(true);
    expect(res.healed).toBe(false);
    expect(res.itemCount).toBe(0);
    expect(res.data).toEqual([]);
    expect(await store.listHealEvents({ siteId: saved.id })).toHaveLength(0);
  });

  it('preserves concurrent heals on two different tools of the same site and serializes cross-instance locks', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'unlatch-rev-concurrent-'));
    dirsToRemove.push(dir);
    const storeA = createBlueprintStore(dir);
    const storeB = createBlueprintStore(dir);

    const driftedServer = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      if (req.url === '/tool-a') {
        res.end(`<html><body><main>
          <div class="healed-a-card"><h3 class="healed-a-title">Alpine Trekking Poles</h3><span class="healed-a-price">$129.99</span></div>
          <div class="healed-a-card"><h3 class="healed-a-title">Merino Ridge Base Layer</h3><span class="healed-a-price">$84.50</span></div>
          <div class="healed-a-card"><h3 class="healed-a-title">Summit Sleeping Bag</h3><span class="healed-a-price">$219.00</span></div>
        </main></body></html>`);
        return;
      }
      res.end(`<html><body><main>
        <div class="healed-b-card"><h3 class="healed-b-title">Summit Sleeping Bag</h3><span class="healed-b-price">$219.00</span></div>
        <div class="healed-b-card"><h3 class="healed-b-title">Alpine Trekking Poles</h3><span class="healed-b-price">$129.99</span></div>
        <div class="healed-b-card"><h3 class="healed-b-title">Merino Ridge Base Layer</h3><span class="healed-b-price">$84.50</span></div>
      </main></body></html>`);
    });
    serversToClose.push(driftedServer);
    const { baseUrl } = await listenServer(driftedServer);

    const bp: SiteBlueprint = {
      id: 'site_conc_heal',
      slug: 'conc-heal',
      name: 'Concurrent Heal Site',
      description: 'Concurrent heal test site',
      url: baseUrl,
      origin: new URL(baseUrl).origin,
      version: 1,
      status: 'healthy',
      useHeadless: false,
      tools: [
        {
          id: 'tool_a',
          name: 'list_a',
          description: 'List A',
          kind: 'collection',
          method: 'GET',
          urlTemplate: `${baseUrl}/tool-a`,
          containerSelector: 'article.old-a-card',
          params: [],
          fields: [makeTitleField('h3.old-a-title'), makePriceField('span.old-a-price')],
          baselineSampleCount: 3,
        },
        {
          id: 'tool_b',
          name: 'list_b',
          description: 'List B',
          kind: 'collection',
          method: 'GET',
          urlTemplate: `${baseUrl}/tool-b`,
          containerSelector: 'article.old-b-card',
          params: [],
          fields: [makeTitleField('h3.old-b-title'), makePriceField('span.old-b-price')],
          baselineSampleCount: 3,
        },
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const saved = await storeA.saveSite(bp);

    const [resA, resB] = await Promise.all([
      executeTool({ blueprint: saved, toolName: 'list_a', store: storeA, allowLocalhost: true }),
      executeTool({ blueprint: saved, toolName: 'list_b', store: storeB, allowLocalhost: true }),
    ]);

    expect(resA.ok, resA.error).toBe(true);
    expect(resA.healed).toBe(true);
    expect(resB.ok, resB.error).toBe(true);
    expect(resB.healed).toBe(true);

    const finalSite = await storeA.getSite(saved.id);
    expect(finalSite?.version).toBe(3);
    const toolA = finalSite?.tools.find((t) => t.name === 'list_a');
    const toolB = finalSite?.tools.find((t) => t.name === 'list_b');
    expect(toolA?.containerSelector).not.toBe('article.old-a-card');
    expect(toolB?.containerSelector).not.toBe('article.old-b-card');
  });

  it('returns HTTP 500 without crashing Node when an async route encounters a storage error', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'unlatch-rev-err-'));
    dirsToRemove.push(dir);
    const realStore = createBlueprintStore(dir);
    const brokenStore: BlueprintStore = {
      ...realStore,
      listSites: async () => {
        throw new Error('Simulated disk read failure');
      },
    };
    const errApp = createApp({
      store: brokenStore,
      allowLocalhost: true,
      startWatchdog: false,
    });
    appsToClose.push(errApp);
    const errServer = http.createServer(errApp.app);
    serversToClose.push(errServer);
    const { baseUrl } = await listenServer(errServer);

    const res = await fetch(`${baseUrl}/api/sites`);
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain('Simulated disk read failure');

    const health = await fetch(`${baseUrl}/health`);
    expect(health.status).toBe(200);
  });

  it('does not mark site broken on a single transient watchdog outage and marks degraded on >=2 consecutive transient outages', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'unlatch-rev-wd-'));
    dirsToRemove.push(dir);
    const store = createBlueprintStore(dir);

    const bp: SiteBlueprint = {
      id: 'site_wd_transient',
      slug: 'wd-transient',
      name: 'Watchdog Transient Site',
      description: 'Watchdog transient test site',
      url: 'https://example.com',
      origin: 'https://example.com',
      version: 1,
      status: 'healthy',
      useHeadless: false,
      tools: [
        {
          id: 'tool_wd',
          name: 'list_items',
          description: 'List items',
          kind: 'collection',
          method: 'GET',
          urlTemplate: 'https://example.com',
          containerSelector: 'div.item',
          params: [],
          fields: [makeTitleField('h3')],
        },
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const saved = await store.saveSite(bp);

    let failCount = 0;
    const scheduler = createWatchdogScheduler({
      store,
      allowLocalhost: true,
      executeToolFn: async (site, toolName) => {
        failCount += 1;
        return {
          ok: false,
          siteId: site.id,
          toolName,
          blueprintVersion: site.version,
          url: site.url,
          healed: false,
          durationMs: 10,
          itemCount: 0,
          data: [],
          errorKind: 'transient_http',
          error: `HTTP 503 transient outage #${failCount}`,
          validation: {
            valid: false,
            failureKind: 'transient_http',
            itemCount: 0,
            requiredCoverage: 0,
            typeAccuracy: 0,
            issues: [`HTTP 503 transient outage #${failCount}`],
          },
          executedAt: new Date().toISOString(),
        };
      },
    });

    const first = await scheduler.checkSite(saved);
    expect(first.status).toBe('healthy');
    expect((await store.getSite(saved.id))?.status).toBe('healthy');

    const second = await scheduler.checkSite((await store.getSite(saved.id))!);
    expect(second.status).toBe('degraded');
    expect((await store.getSite(saved.id))?.status).toBe('degraded');
  });

  it('caps heal-events.json at MAX_HEAL_EVENTS (500)', async () => {
    expect(MAX_HEAL_EVENTS).toBe(500);
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'unlatch-rev-cap-'));
    dirsToRemove.push(dir);
    const store = createBlueprintStore(dir);

    const baseTime = Date.parse('2026-01-01T00:00:00.000Z');
    const seedEvents: HealEvent[] = [];
    for (let i = 0; i < MAX_HEAL_EVENTS + 15; i += 1) {
      seedEvents.push({
        id: `heal_cap_${i}`,
        siteId: 'site_cap',
        toolName: 'list_items',
        timestamp: new Date(baseTime + i * 1000).toISOString(),
        triggerReason: `drift ${i}`,
        status: 'healed',
        confidence: 0.9,
        fromVersion: 1,
        toVersion: 2,
        attempts: [],
        diffs: [],
        durationMs: 5,
      });
    }

    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(
      path.join(dir, 'heal-events.json'),
      JSON.stringify(seedEvents.slice(0, MAX_HEAL_EVENTS + 10)),
      'utf8',
    );

    for (let i = MAX_HEAL_EVENTS + 10; i < MAX_HEAL_EVENTS + 15; i += 1) {
      await store.appendHealEvent(seedEvents[i]);
    }

    const stored = await store.listHealEvents({ limit: 1000 });
    expect(stored).toHaveLength(MAX_HEAL_EVENTS);
    expect(stored[0].id).toBe(`heal_cap_${MAX_HEAL_EVENTS + 14}`);
    expect(stored[stored.length - 1].id).toBe('heal_cap_15');
  });

  it('respects UNLATCH_DATA_DIR on server startup when createApp() uses the default store', async () => {
    const customDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'unlatch-rev-envdir-'));
    dirsToRemove.push(customDir);
    const prevEnv = process.env.UNLATCH_DATA_DIR;
    process.env.UNLATCH_DATA_DIR = customDir;
    let envApp: UnlatchApp | undefined;
    try {
      envApp = createApp({ allowLocalhost: true, startWatchdog: false });
      appsToClose.push(envApp);
      expect(path.resolve(envApp.store.dataDir)).toBe(path.resolve(customDir));
    } finally {
      if (prevEnv === undefined) {
        delete process.env.UNLATCH_DATA_DIR;
      } else {
        process.env.UNLATCH_DATA_DIR = prevEnv;
      }
    }
  });
});
