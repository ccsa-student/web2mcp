import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  discoverSiteRequestSchema,
  executeToolRequestSchema,
  siteBlueprintSchema,
} from '../src/shared/schemas.js';
import type { LlmProviderConfig } from '../src/shared/types.js';
import { executeTool } from '../src/server/healing/healingEngine.js';
import { createApp, type Web2McpApp } from '../src/server/app.js';
import { discoverSite, type DiscoverSiteOptions } from '../src/server/discovery/discoverSite.js';
import { createBlueprintStore } from '../src/server/store/blueprintStore.js';

function createOpenAiMockFetch(
  responseContent: string,
  onRequest?: (body: Record<string, unknown>) => void,
): typeof fetch {
  return (async (_input: string | URL | Request, init?: RequestInit) => {
    if (onRequest && typeof init?.body === 'string') {
      onRequest(JSON.parse(init.body) as Record<string, unknown>);
    }
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: responseContent,
            },
          },
        ],
      }),
      {
        status: 200,
        headers: { 'content-type': 'application/json' },
      },
    );
  }) as typeof fetch;
}

const ENABLED_LLM: LlmProviderConfig = {
  provider: 'openrouter',
  enabled: true,
  apiKey: 'test-openrouter-key',
  model: 'deepseek/deepseek-v4.1-flash-1214',
};

describe('LLM-assisted discovery and API wiring', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'web2mcp-llm-discovery-'));
  let webApp: Web2McpApp;
  let server: http.Server;
  let baseUrl = '';

  const divSoupHtml = `<!doctype html>
<html>
  <head><title>Unsemantic Catalog</title></head>
  <body>
    <main>
      <div class="box-a">
        <div class="x-row" data-k="1">
          <div class="x1">Alpine Pack 40L</div>
          <div class="x2">$189.00</div>
          <div class="x3">Backcountry Gear</div>
        </div>
        <div class="x-row" data-k="2">
          <div class="x1">Summit Tent 2P</div>
          <div class="x2">$349.50</div>
          <div class="x3">Shelter Systems</div>
        </div>
      </div>
    </main>
  </body>
</html>`;

  const genericFieldsHtml = `<!doctype html>
<html>
  <head><title>Research Directory</title></head>
  <body>
    <main>
      <div class="grid">
        <div class="entry">
          <span class="s1">Dr. Ada Lovelace</span>
          <span class="s2">Analytical Engines</span>
          <span class="s3">London</span>
        </div>
        <div class="entry">
          <span class="s1">Dr. Alan Turing</span>
          <span class="s2">Computability Theory</span>
          <span class="s3">Manchester</span>
        </div>
        <div class="entry">
          <span class="s1">Dr. Grace Hopper</span>
          <span class="s2">Compiler Design</span>
          <span class="s3">New Haven</span>
        </div>
        <div class="entry">
          <span class="s1">Dr. Donald Knuth</span>
          <span class="s2">Algorithm Analysis</span>
          <span class="s3">Stanford</span>
        </div>
      </div>
    </main>
  </body>
</html>`;

  const semanticCatalogHtml = `<!doctype html>
<html>
  <head><title>Outdoor Gear Store</title></head>
  <body>
    <main>
      <div class="product-grid">
        <article class="product-card">
          <h2 class="product-title">Trail Jacket</h2>
          <span class="product-price">$149.00</span>
          <a class="product-link" href="/item/1">View</a>
        </article>
        <article class="product-card">
          <h2 class="product-title">Storm Boots</h2>
          <span class="product-price">$210.00</span>
          <a class="product-link" href="/item/2">View</a>
        </article>
        <article class="product-card">
          <h2 class="product-title">Camp Stove</h2>
          <span class="product-price">$75.00</span>
          <a class="product-link" href="/item/3">View</a>
        </article>
      </div>
    </main>
  </body>
</html>`;

  beforeAll(async () => {
    const store = createBlueprintStore(tmpDir);
    webApp = createApp({
      store,
      allowLocalhost: true,
      startWatchdog: false,
      hostGuardEnabled: false,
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
  });

  afterAll(async () => {
    await webApp.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('triggers automatic LLM discovery on weak unsemantic div-soup HTML and produces validated collection tools', async () => {
    let llmCalled = false;
    const htmlFetch = (async () =>
      new Response(divSoupHtml, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      })) as typeof fetch;

    const llmFetch = createOpenAiMockFetch(
      JSON.stringify({
        entityName: 'products',
        containerSelector: '.x-row',
        fields: [
          { name: 'title', selector: '.x1', valueType: 'text', required: true },
          { name: 'price', selector: '.x2', valueType: 'price', required: true },
          { name: 'brand', selector: '.x3', valueType: 'text', required: true },
        ],
      }),
      () => {
        llmCalled = true;
      },
    );

    const bp = await discoverSite({
      url: 'https://soup.example/catalog',
      fetchImpl: htmlFetch,
      lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
      llmConfig: ENABLED_LLM,
      llmFetchImpl: llmFetch,
    });

    expect(llmCalled).toBe(true);
    expect(siteBlueprintSchema.safeParse(bp).success).toBe(true);

    const listTool = bp.tools.find((t) => t.name === 'list_products');
    const searchTool = bp.tools.find((t) => t.name === 'search_products');
    expect(listTool).toBeDefined();
    expect(searchTool).toBeDefined();
    expect(listTool?.containerSelector).toBe('.x-row');
    expect(listTool?.baselineSampleCount).toBe(2);
    expect(listTool?.fields.map((f) => f.name)).toEqual(['title', 'price', 'brand']);
    expect(listTool?.fields.find((f) => f.name === 'price')?.valueType).toBe('price');
    expect(listTool?.lastVerifiedAt).toBeDefined();
  });

  it('refines generic field_* names into semantic fields when aiAssist is explicitly enabled', async () => {
    const htmlFetch = (async () =>
      new Response(genericFieldsHtml, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      })) as typeof fetch;

    const deterministicBp = await discoverSite({
      url: 'https://directory.example/researchers',
      fetchImpl: htmlFetch,
      lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
    });
    const deterministicList = deterministicBp.tools.find((t) => t.kind === 'collection');
    expect(deterministicList).toBeDefined();
    expect(deterministicList?.fields.some((f) => /^field_\d+$/.test(f.name))).toBe(true);

    let llmCalls = 0;
    const llmFetch = createOpenAiMockFetch(
      JSON.stringify({
        entityName: 'researchers',
        containerSelector: '.entry',
        fields: [
          { name: 'researcher_name', selector: '.s1', valueType: 'text', required: true },
          { name: 'specialty', selector: '.s2', valueType: 'text', required: true },
          { name: 'city', selector: '.s3', valueType: 'text', required: true },
        ],
      }),
      () => {
        llmCalls++;
      },
    );

    const refinedBp = await discoverSite({
      url: 'https://directory.example/researchers',
      fetchImpl: htmlFetch,
      lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
      llmConfig: ENABLED_LLM,
      aiAssist: true,
      llmFetchImpl: llmFetch,
    });

    expect(llmCalls).toBe(1);
    expect(siteBlueprintSchema.safeParse(refinedBp).success).toBe(true);

    const refinedList = refinedBp.tools.find((t) => t.name === 'list_researchers');
    const refinedSearch = refinedBp.tools.find((t) => t.name === 'search_researchers');
    expect(refinedList).toBeDefined();
    expect(refinedSearch).toBeDefined();
    expect(refinedList?.baselineSampleCount).toBe(4);
    expect(refinedList?.fields.map((f) => f.name)).toEqual([
      'researcher_name',
      'specialty',
      'city',
    ]);
    expect(refinedList?.fields.some((f) => /^field_\d+$/.test(f.name))).toBe(false);
  });

  it('rejects hallucinated or broken LLM CSS selectors and falls back safely to deterministic tools', async () => {
    const htmlFetch = (async () =>
      new Response(semanticCatalogHtml, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      })) as typeof fetch;

    const brokenCssFetch = createOpenAiMockFetch(
      JSON.stringify({
        entityName: 'widgets',
        containerSelector: 'div[[[invalid-selector',
        fields: [{ name: 'title', selector: '.ghost', valueType: 'text', required: true }],
      }),
    );

    const bpBroken = await discoverSite({
      url: 'https://store.example/gear',
      fetchImpl: htmlFetch,
      lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
      llmConfig: ENABLED_LLM,
      aiAssist: true,
      llmFetchImpl: brokenCssFetch,
    });

    expect(siteBlueprintSchema.safeParse(bpBroken).success).toBe(true);
    const listBroken = bpBroken.tools.find((t) => t.name === 'list_products');
    expect(listBroken).toBeDefined();
    expect(listBroken?.baselineSampleCount).toBe(3);

    const hallucinatedFetch = createOpenAiMockFetch(
      JSON.stringify({
        entityName: 'widgets',
        containerSelector: '.product-card',
        fields: [
          { name: 'title', selector: '.does-not-exist', valueType: 'text', required: true },
          { name: 'price', selector: '.also-missing', valueType: 'price', required: true },
        ],
      }),
    );

    const bpHallucinated = await discoverSite({
      url: 'https://store.example/gear',
      fetchImpl: htmlFetch,
      lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
      llmConfig: ENABLED_LLM,
      aiAssist: true,
      llmFetchImpl: hallucinatedFetch,
    });

    expect(siteBlueprintSchema.safeParse(bpHallucinated).success).toBe(true);
    const listHallucinated = bpHallucinated.tools.find((t) => t.name === 'list_products');
    expect(listHallucinated).toBeDefined();
    expect(listHallucinated?.baselineSampleCount).toBe(3);
    expect(bpHallucinated.tools.some((t) => t.name === 'list_widgets')).toBe(false);
  });

  it('validates aiAssist and dryRun in shared request schemas and forwards aiAssist + settings.llm in POST /api/sites/discover', async () => {
    expect(
      discoverSiteRequestSchema.safeParse({
        url: 'https://example.com/list',
        aiAssist: true,
      }).success,
    ).toBe(true);

    expect(
      executeToolRequestSchema.safeParse({
        params: { limit: 5 },
        dryRun: true,
      }).success,
    ).toBe(true);

    const captureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'web2mcp-discover-wire-'));
    let capturedOptions: DiscoverSiteOptions | undefined;
    const captureStore = createBlueprintStore(captureDir);
    await captureStore.updateSettings({
      llm: {
        provider: 'openrouter',
        enabled: true,
        apiKey: 'wire-test-key',
      },
    });

    const captureApp = createApp({
      store: captureStore,
      allowLocalhost: true,
      startWatchdog: false,
      hostGuardEnabled: false,
      discoverSiteFn: async (opts) => {
        capturedOptions = opts;
        return discoverSite({
          ...opts,
          fetchImpl: (async () =>
            new Response(semanticCatalogHtml, {
              status: 200,
              headers: { 'content-type': 'text/html; charset=utf-8' },
            })) as typeof fetch,
          lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
          llmFetchImpl: createOpenAiMockFetch(
            JSON.stringify({
              entityName: 'products',
              containerSelector: '.product-card',
              fields: [
                { name: 'title', selector: '.product-title', valueType: 'text', required: true },
                { name: 'price', selector: '.product-price', valueType: 'price', required: true },
              ],
            }),
          ),
        });
      },
    });

    const captureServer = http.createServer(captureApp.app);
    let captureUrl = '';
    await new Promise<void>((resolve) => {
      captureServer.listen(0, '127.0.0.1', () => {
        const addr = captureServer.address();
        if (addr && typeof addr === 'object') {
          captureUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });

    try {
      const res = await fetch(`${captureUrl}/api/sites/discover`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          url: 'https://store.example/catalog',
          aiAssist: true,
        }),
      });
      expect(res.status).toBe(201);
      expect(capturedOptions?.aiAssist).toBe(true);
      expect(capturedOptions?.llmConfig?.enabled).toBe(true);
      expect(capturedOptions?.llmConfig?.provider).toBe('openrouter');
    } finally {
      await captureApp.close();
      await new Promise<void>((resolve) => captureServer.close(() => resolve()));
      fs.rmSync(captureDir, { recursive: true, force: true });
    }
  });

  it('does not persist blueprint mutations on drift when POST /api/sites/:slug/tools/:toolName/invoke uses dryRun: true', async () => {
    webApp.setLabVersion('shop', 'v1');

    const discRes = await fetch(`${baseUrl}/api/sites/discover`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        url: `${baseUrl}/lab/shop`,
        name: 'DryRun Lab Shop',
        slug: 'dryrun-shop',
        allowLocalhost: true,
      }),
    });
    expect(discRes.status).toBe(201);
    const discBody = (await discRes.json()) as {
      site: { id: string; slug: string; version: number };
    };
    expect(discBody.site.version).toBe(1);

    webApp.setLabVersion('shop', 'v2');

    const invokeRes = await fetch(
      `${baseUrl}/api/sites/dryrun-shop/tools/list_products/invoke`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          params: { limit: 3 },
          autoHeal: true,
          dryRun: true,
        }),
      },
    );
    expect(invokeRes.status).toBe(200);
    const invokeBody = (await invokeRes.json()) as {
      ok: boolean;
      healed: boolean;
      itemCount: number;
    };
    expect(invokeBody.ok).toBe(true);
    expect(invokeBody.healed).toBe(true);
    expect(invokeBody.itemCount).toBe(3);

    const persistedSite = await webApp.store.getSite('dryrun-shop');
    expect(persistedSite?.version).toBe(1);
    const revisions = await webApp.store.listRevisions(discBody.site.id);
    expect(revisions).toHaveLength(1);
    const healEvents = await webApp.store.listHealEvents({ siteId: discBody.site.id });
    expect(healEvents).toHaveLength(0);
  });

  it('never invokes llmFetchImpl when executeTool or invoke API sets disableLlm: true', async () => {
    const brokenHtml = `<html><body><div class="completely-changed"><span>no cards here</span></div></body></html>`;
    let llmCalls = 0;
    const spyLlmFetch = (async () => {
      llmCalls++;
      throw new Error('LLM should not be called when disableLlm is true');
    }) as typeof fetch;
    const mockHtmlFetch = (async () =>
      new Response(brokenHtml, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      })) as typeof fetch;

    const blueprint = {
      id: 'site_disable_llm',
      slug: 'disable-llm-site',
      name: 'Disable LLM Site',
      url: 'https://disable-llm.example/items',
      origin: 'https://disable-llm.example',
      description: 'Test',
      status: 'healthy' as const,
      version: 1,
      tools: [
        {
          id: 'tool_1',
          name: 'list_items',
          description: 'List items',
          kind: 'collection' as const,
          method: 'GET' as const,
          urlTemplate: 'https://disable-llm.example/items',
          containerSelector: '.missing-card',
          minItems: 1,
          params: [],
          fields: [
            {
              name: 'title',
              description: 'Title',
              strategy: 'css' as const,
              selector: '.title',
              fallbackSelectors: [],
              valueType: 'text' as const,
              required: true,
              fingerprint: {
                valueType: 'text' as const,
                lengthMin: 3,
                lengthMax: 30,
                lengthAvg: 12,
                semanticTokens: ['title'],
                preferredTags: ['h2'],
                attributeHints: [],
                structuralDepth: 2,
                sampleValues: ['Alpha item'],
              },
            },
          ],
        },
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const res = await executeTool({
      blueprint,
      toolName: 'list_items',
      autoHeal: true,
      disableLlm: true,
      llmConfig: ENABLED_LLM,
      llmFetchImpl: spyLlmFetch,
      fetchOptions: {
        fetchImpl: mockHtmlFetch,
        lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
      },
    });
    expect(res.ok).toBe(false);
    expect(llmCalls).toBe(0);

    const captureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'web2mcp-disable-llm-'));
    const captureStore = createBlueprintStore(captureDir);
    let capturedDisableLlm: boolean | undefined;
    const captureApp = createApp({
      store: captureStore,
      allowLocalhost: true,
      startWatchdog: false,
      hostGuardEnabled: false,
      executeToolFn: async (site, toolName, _params, opts) => {
        capturedDisableLlm = opts?.disableLlm;
        return {
          ok: true,
          siteId: site.id,
          toolName,
          url: site.url,
          blueprintVersion: site.version,
          data: [],
          itemCount: 0,
          healed: false,
          validation: {
            valid: true,
            failureKind: 'none',
            itemCount: 0,
            requiredCoverage: 1,
            typeAccuracy: 1,
            issues: [],
          },
          durationMs: 1,
          executedAt: new Date().toISOString(),
        };
      },
    });
    const captureServer = http.createServer(captureApp.app);
    await new Promise<void>((resolve) => captureServer.listen(0, '127.0.0.1', resolve));
    const addr = captureServer.address();
    const captureBaseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
    try {
      await captureApp.store.saveSite(blueprint, { reason: 'seed', source: 'manual' });
      const invokeRes = await fetch(
        `${captureBaseUrl}/api/sites/disable-llm-site/tools/list_items/invoke`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ params: {}, disableLlm: true }),
        },
      );
      expect(invokeRes.status).toBe(200);
      expect(capturedDisableLlm).toBe(true);
    } finally {
      await captureApp.close();
      await new Promise<void>((resolve) => captureServer.close(() => resolve()));
      fs.rmSync(captureDir, { recursive: true, force: true });
    }
  });
});
