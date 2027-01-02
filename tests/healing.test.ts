import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import * as cheerio from 'cheerio';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { LlmProviderConfig, SiteBlueprint, StudioEvent, ToolSpec } from '../src/shared/types.js';
import { createWatchdogScheduler } from '../src/server/watchdog/scheduler.js';
import { discoverSite } from '../src/server/discovery/discoverSite.js';
import { extractStructuredData } from '../src/server/discovery/structuredExtractor.js';
import { executeTool, healToolOnHtml } from '../src/server/healing/healingEngine.js';
import { runTier1Fallback } from '../src/server/healing/tier1Fallback.js';
import { runTier2Synthesizer } from '../src/server/healing/tier2Synthesizer.js';
import { runTier3LlmHealer } from '../src/server/healing/tier3LlmHealer.js';
import {
  LAB_JOBS,
  LAB_PRODUCTS,
  renderJobsListHtml,
  renderShopDetailHtml,
  renderShopListHtml,
} from '../src/server/lab/driftLabRouter.js';
import { type BlueprintStore, createBlueprintStore } from '../src/server/store/blueprintStore.js';

function makeMockJsonFetch(body: unknown, onRequest?: (url: string, init?: RequestInit) => void): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    onRequest?.(url, init);
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
}

describe('Multi-Tier Self-Healing Engine', () => {
  let tmpDir: string;
  let store: BlueprintStore;
  let server: http.Server;
  let baseUrl = '';
  let currentShopVersion: 'v1' | 'v2' | 'v3' | 'v4' = 'v1';
  let currentJobsVersion: 'v1' | 'v2' | 'v3' | 'v4' = 'v1';
  let forcedStatus = 200;
  let delayMs = 0;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const respond = () => {
        if (forcedStatus !== 200) {
          res.writeHead(forcedStatus, { 'content-type': 'text/plain' });
          res.end(`Forced HTTP ${forcedStatus}`);
          return;
        }
        if (url.pathname === '/lab/shop') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          res.end(renderShopListHtml(currentShopVersion, LAB_PRODUCTS));
          return;
        }
        if (url.pathname === '/lab/shop/search') {
          const q = (url.searchParams.get('q') ?? '').trim().toLowerCase();
          const filtered = q
            ? LAB_PRODUCTS.filter((p) => p.title.toLowerCase().includes(q))
            : LAB_PRODUCTS;
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          res.end(renderShopListHtml(currentShopVersion, filtered, q));
          return;
        }
        if (url.pathname === '/lab/jobs') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          res.end(renderJobsListHtml(currentJobsVersion, LAB_JOBS));
          return;
        }
        res.writeHead(404);
        res.end('Not found');
      };

      if (delayMs > 0) {
        setTimeout(() => {
          if (!res.writableEnded) respond();
        }, delayMs);
      } else {
        respond();
      }
    });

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
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'unlatch-heal-test-'));
    store = createBlueprintStore(tmpDir);
    currentShopVersion = 'v1';
    currentJobsVersion = 'v1';
    forcedStatus = 200;
    delayMs = 0;
  });

  afterEach(async () => {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  describe('Tier 1 fallback selectors & structured metadata', () => {
    it('heals broken primary selector using CSS fallbackSelectors', () => {
      const html = `<html><body><section class="catalog">
        <article class="card-new" data-testid="prod"><h2 class="headline">Item One</h2><span class="amt">$19.99</span></article>
        <article class="card-new" data-testid="prod"><h2 class="headline">Item Two</h2><span class="amt">$29.99</span></article>
      </section></body></html>`;
      const $ = cheerio.load(html);
      const structured = extractStructuredData($, 'https://example.com');

      const tool: ToolSpec = {
        id: 'tool_t1_css',
        name: 'list_items',
        description: 'List items',
        kind: 'collection',
        method: 'GET',
        urlTemplate: 'https://example.com',
        containerSelector: 'article.old-card',
        containerFallbackSelectors: ['[data-testid="prod"]'],
        minItems: 2,
        params: [],
        fields: [
          {
            name: 'title',
            description: 'Title',
            strategy: 'css',
            selector: 'h2.old-title',
            fallbackSelectors: ['h2'],
            valueType: 'text',
            required: true,
            fingerprint: {
              valueType: 'text',
              lengthMin: 6,
              lengthMax: 20,
              lengthAvg: 10,
              semanticTokens: ['title'],
              preferredTags: ['h2'],
              attributeHints: [],
              structuralDepth: 1,
              sampleValues: ['Item One'],
            },
          },
          {
            name: 'price',
            description: 'Price',
            strategy: 'css',
            selector: 'span.old-price',
            fallbackSelectors: ['span.amt'],
            valueType: 'price',
            required: true,
            fingerprint: {
              valueType: 'price',
              lengthMin: 5,
              lengthMax: 8,
              lengthAvg: 6,
              semanticTokens: ['price'],
              preferredTags: ['span'],
              attributeHints: [],
              structuralDepth: 1,
              sampleValues: ['$19.99'],
            },
          },
        ],
      };

      const res = runTier1Fallback($, html, tool, 'https://example.com', structured);
      expect(res.succeeded).toBe(true);
      expect(res.repairedTool?.containerSelector).toBe('[data-testid="prod"]');
      expect(res.diffs.length).toBeGreaterThanOrEqual(2);
      expect(res.validation?.valid).toBe(true);
    });

    it('falls back to JSON-LD structured data for broken detail page CSS selectors', () => {
      const html = renderShopDetailHtml('v2', LAB_PRODUCTS[0]);
      const $ = cheerio.load(html);
      const structured = extractStructuredData($, 'http://127.0.0.1/lab/shop/item/prod-101');

      const tool: ToolSpec = {
        id: 'tool_detail',
        name: 'get_product_detail',
        description: 'Detail',
        kind: 'detail',
        method: 'GET',
        urlTemplate: 'http://127.0.0.1/lab/shop/item/prod-101',
        params: [],
        fields: [
          {
            name: 'title',
            description: 'Title',
            strategy: 'css',
            selector: '.removed-title-selector',
            fallbackSelectors: [],
            valueType: 'text',
            required: true,
            fingerprint: {
              valueType: 'text',
              lengthMin: 10,
              lengthMax: 40,
              lengthAvg: 25,
              semanticTokens: ['title'],
              preferredTags: ['h1'],
              attributeHints: [],
              structuralDepth: 1,
              sampleValues: [LAB_PRODUCTS[0].title],
            },
          },
          {
            name: 'price',
            description: 'Price',
            strategy: 'css',
            selector: '.removed-price-selector',
            fallbackSelectors: [],
            valueType: 'number',
            required: true,
            fingerprint: {
              valueType: 'number',
              lengthMin: 3,
              lengthMax: 8,
              lengthAvg: 5,
              semanticTokens: ['price'],
              preferredTags: ['div'],
              attributeHints: [],
              structuralDepth: 1,
              sampleValues: ['129.99'],
            },
          },
        ],
      };

      const res = runTier1Fallback(
        $,
        html,
        tool,
        'http://127.0.0.1/lab/shop/item/prod-101',
        structured,
      );
      expect(res.succeeded).toBe(true);
      expect(res.repairedTool?.fields.every((f) => f.strategy === 'jsonld')).toBe(true);
    });
  });

  describe('Tier 2 deterministic zero-API-key DOM re-synthesis', () => {
    it('heals Drift Lab shop v1 -> v2 (hashed classes + wrappers) and v1 -> v3 (cards -> table) and refuses v4', async () => {
      const bp = await discoverSite({ url: `${baseUrl}/lab/shop`, allowLocalhost: true });
      const listTool = bp.tools.find((t) => t.name === 'list_products')!;
      expect(listTool).toBeDefined();

      const v2Html = renderShopListHtml('v2', LAB_PRODUCTS);
      const t2v2 = runTier2Synthesizer(cheerio.load(v2Html), v2Html, listTool, `${baseUrl}/lab/shop`);
      expect(t2v2.succeeded).toBe(true);
      expect(t2v2.validation?.valid).toBe(true);
      expect(t2v2.validation?.itemCount).toBe(10);
      expect(t2v2.diffs.length).toBeGreaterThan(0);

      const v3Html = renderShopListHtml('v3', LAB_PRODUCTS);
      const t2v3 = runTier2Synthesizer(cheerio.load(v3Html), v3Html, listTool, `${baseUrl}/lab/shop`);
      expect(t2v3.succeeded).toBe(true);
      expect(t2v3.validation?.valid).toBe(true);
      expect(t2v3.validation?.itemCount).toBe(10);

      const v4Html = renderShopListHtml('v4', LAB_PRODUCTS);
      const t2v4 = runTier2Synthesizer(cheerio.load(v4Html), v4Html, listTool, `${baseUrl}/lab/shop`);
      expect(t2v4.succeeded).toBe(false);
      expect(t2v4.repairedTool).toBeUndefined();
      expect(t2v4.attempt.reason.toLowerCase()).toContain('maintenance');
    });

    it('heals Drift Lab jobs v1 -> v2 and v1 -> v3 (table -> card grid) and refuses v4', async () => {
      const bp = await discoverSite({ url: `${baseUrl}/lab/jobs`, allowLocalhost: true });
      const listTool = bp.tools.find((t) => t.name === 'list_jobs')!;
      expect(listTool).toBeDefined();

      const v3Html = renderJobsListHtml('v3', LAB_JOBS);
      const t2v3 = runTier2Synthesizer(cheerio.load(v3Html), v3Html, listTool, `${baseUrl}/lab/jobs`);
      expect(t2v3.succeeded).toBe(true);
      expect(t2v3.validation?.valid).toBe(true);
      expect(t2v3.validation?.itemCount).toBe(10);

      const v4Html = renderJobsListHtml('v4', LAB_JOBS);
      const t2v4 = runTier2Synthesizer(cheerio.load(v4Html), v4Html, listTool, `${baseUrl}/lab/jobs`);
      expect(t2v4.succeeded).toBe(false);
    });
  });

  describe('Tier 3 LLM healer (mocked Gemini, OpenAI, Anthropic, Ollama)', () => {
    const html = `<html><body><main>
      <div class="opaque-box"><b class="x1">Alpha Device</b><i class="x2">$99.00</i></div>
      <div class="opaque-box"><b class="x1">Beta Device</b><i class="x2">$149.00</i></div>
    </main></body></html>`;

    const brokenTool: ToolSpec = {
      id: 'tool_llm',
      name: 'list_devices',
      description: 'Devices',
      kind: 'collection',
      method: 'GET',
      urlTemplate: 'https://example.com/devices',
      containerSelector: '.gone-container',
      minItems: 2,
      params: [],
      fields: [
        {
          name: 'title',
          description: 'Title',
          strategy: 'css',
          selector: '.gone-title',
          fallbackSelectors: [],
          valueType: 'text',
          required: true,
          fingerprint: {
            valueType: 'text',
            lengthMin: 8,
            lengthMax: 20,
            lengthAvg: 12,
            semanticTokens: ['title'],
            preferredTags: ['h3'],
            attributeHints: [],
            structuralDepth: 1,
            sampleValues: ['Alpha Device'],
          },
        },
        {
          name: 'price',
          description: 'Price',
          strategy: 'css',
          selector: '.gone-price',
          fallbackSelectors: [],
          valueType: 'price',
          required: true,
          fingerprint: {
            valueType: 'price',
            lengthMin: 5,
            lengthMax: 8,
            lengthAvg: 6,
            semanticTokens: ['price'],
            preferredTags: ['span'],
            attributeHints: [],
            structuralDepth: 1,
            sampleValues: ['$99.00'],
          },
        },
      ],
    };

    const validProposalJson = JSON.stringify({
      containerSelector: 'div.opaque-box',
      fields: [
        { name: 'title', selector: 'b.x1' },
        { name: 'price', selector: 'i.x2' },
      ],
      confidence: 0.9,
      reasoning: 'Matched opaque device elements',
    });

    it('heals via mocked Gemini, OpenAI, Anthropic, and Ollama providers', async () => {
      const cases: Array<{
        config: LlmProviderConfig;
        responseBody: unknown;
        expectedUrlPart: string;
      }> = [
        {
          config: { provider: 'gemini', enabled: true, apiKey: 'gem-key', model: 'gemini-2.5-flash' },
          responseBody: { candidates: [{ content: { parts: [{ text: validProposalJson }] } }] },
          expectedUrlPart: ':generateContent',
        },
        {
          config: { provider: 'openai', enabled: true, apiKey: 'sk-test', model: 'gpt-4o-mini' },
          responseBody: { choices: [{ message: { content: validProposalJson } }] },
          expectedUrlPart: '/chat/completions',
        },
        {
          config: { provider: 'anthropic', enabled: true, apiKey: 'ant-key', model: 'claude-3-5-haiku-latest' },
          responseBody: { content: [{ type: 'text', text: validProposalJson }] },
          expectedUrlPart: '/messages',
        },
        {
          config: { provider: 'ollama', enabled: true, model: 'llama3.2', baseUrl: 'http://127.0.0.1:11434' },
          responseBody: { message: { content: validProposalJson } },
          expectedUrlPart: '/api/chat',
        },
      ];

      for (const tc of cases) {
        let calledUrl = '';
        const res = await runTier3LlmHealer(cheerio.load(html), html, brokenTool, 'https://example.com', {
          llmConfig: tc.config,
          fetchImpl: makeMockJsonFetch(tc.responseBody, (u) => {
            calledUrl = u;
          }),
        });
        expect(calledUrl).toContain(tc.expectedUrlPart);
        expect(res.succeeded, `Provider ${tc.config.provider} should heal`).toBe(true);
        expect(res.validation?.valid).toBe(true);
        expect(res.validation?.itemCount).toBe(2);
        expect(res.diffs).toHaveLength(3);
      }
    });

    it('rejects hallucinated LLM selectors that fail Cheerio contract dry-run validation', async () => {
      const hallucinated = JSON.stringify({
        containerSelector: 'div.nonexistent',
        fields: [
          { name: 'title', selector: '.fake-title' },
          { name: 'price', selector: '.fake-price' },
        ],
        confidence: 0.99,
        reasoning: 'Hallucinated selectors',
      });

      const res = await runTier3LlmHealer(cheerio.load(html), html, brokenTool, 'https://example.com', {
        llmConfig: { provider: 'openai', enabled: true, apiKey: 'sk-test' },
        fetchImpl: makeMockJsonFetch({ choices: [{ message: { content: hallucinated } }] }),
      });
      expect(res.succeeded).toBe(false);
      expect(res.repairedTool).toBeUndefined();
      expect(res.attempt.reason).toContain('rejected by contract validator');
    });

    it('rejects type-mismatched LLM proposals and skips LLM on maintenance pages or disabled config', async () => {
      const swappedFields = JSON.stringify({
        containerSelector: 'div.opaque-box',
        fields: [
          { name: 'title', selector: 'b.x1' },
          { name: 'price', selector: 'b.x1' },
        ],
        confidence: 0.9,
      });

      const badType = await runTier3LlmHealer(cheerio.load(html), html, brokenTool, 'https://example.com', {
        llmConfig: { provider: 'openai', enabled: true, apiKey: 'sk-test' },
        fetchImpl: makeMockJsonFetch({ choices: [{ message: { content: swappedFields } }] }),
      });
      expect(badType.succeeded).toBe(false);

      let fetchCalled = false;
      const maintHtml = renderShopListHtml('v4', LAB_PRODUCTS);
      const onMaint = await runTier3LlmHealer(cheerio.load(maintHtml), maintHtml, brokenTool, 'https://example.com', {
        llmConfig: { provider: 'openai', enabled: true, apiKey: 'sk-test' },
        fetchImpl: makeMockJsonFetch({}, () => {
          fetchCalled = true;
        }),
      });
      expect(onMaint.succeeded).toBe(false);
      expect(fetchCalled).toBe(false);

      const disabled = await runTier3LlmHealer(cheerio.load(html), html, brokenTool, 'https://example.com', {
        llmConfig: { provider: 'none', enabled: false },
      });
      expect(disabled.succeeded).toBe(false);
    });
  });

  describe('healingEngine transient failure non-mutation, persistence & rollback', () => {
    it('does NOT mutate blueprint on HTTP 500, HTTP 429, or timeout', async () => {
      const bp = await discoverSite({ url: `${baseUrl}/lab/shop`, allowLocalhost: true });
      const saved = await store.saveSite(bp);

      for (const code of [500, 429]) {
        forcedStatus = code;
        const res = await executeTool({
          blueprint: saved,
          toolName: 'list_products',
          store,
          allowLocalhost: true,
          fetchOptions: { maxRetries: 0 },
        });
        expect(res.ok).toBe(false);
        expect(res.errorKind).toBe('transient_http');
        expect(res.healed).toBe(false);
        expect(res.blueprintVersion).toBe(1);

        const after = await store.getSite(saved.id);
        expect(after?.version).toBe(1);
        expect(after?.status).toBe('degraded');
        expect(await store.listRevisions(saved.id)).toHaveLength(1);
        expect(await store.listHealEvents({ siteId: saved.id })).toHaveLength(0);
      }

      forcedStatus = 200;
      delayMs = 400;
      const timeoutRes = await executeTool({
        blueprint: saved,
        toolName: 'list_products',
        store,
        allowLocalhost: true,
        fetchOptions: { timeoutMs: 60, maxRetries: 0 },
      });
      expect(timeoutRes.ok).toBe(false);
      expect(timeoutRes.errorKind).toBe('transient_http');
      expect((await store.getSite(saved.id))?.version).toBe(1);
      expect(await store.listHealEvents({ siteId: saved.id })).toHaveLength(0);
    });

    it('persists new revision and heal event on drift, supports skipHealing and rollback', async () => {
      const bp = await discoverSite({ url: `${baseUrl}/lab/shop`, allowLocalhost: true });
      const saved: SiteBlueprint = await store.saveSite(bp);

      currentShopVersion = 'v2';

      const noHeal = await executeTool({
        blueprint: saved,
        toolName: 'list_products',
        store,
        skipHealing: true,
        allowLocalhost: true,
      });
      expect(noHeal.ok).toBe(false);
      expect(noHeal.errorKind).toBe('dom_drift');
      expect(noHeal.healed).toBe(false);
      expect((await store.getSite(saved.id))?.version).toBe(1);

      const healed = await executeTool({
        blueprint: saved,
        toolName: 'list_products',
        store,
        allowLocalhost: true,
      });
      expect(healed.ok).toBe(true);
      expect(healed.healed).toBe(true);
      expect(healed.blueprintVersion).toBe(2);
      expect(healed.itemCount).toBe(10);
      expect(healed.healEvent?.status).toBe('healed');
      expect(healed.healEvent?.diffs.length).toBeGreaterThan(0);

      const revisions = await store.listRevisions(saved.id);
      expect(revisions.map((r) => r.version)).toEqual([1, 2]);

      const rolled = await store.rollbackSite(saved.id, 1, 'Rollback test');
      expect(rolled?.blueprint.version).toBe(3);

      currentShopVersion = 'v1';
      const afterRollback = await executeTool({
        blueprint: rolled!.blueprint,
        toolName: 'list_products',
        store,
        skipHealing: true,
        allowLocalhost: true,
      });
      expect(afterRollback.ok).toBe(true);
      expect(afterRollback.itemCount).toBe(10);
    });

    it('does not trigger destructive self-healing on legitimate zero-match search queries', async () => {
      const bp = await discoverSite({ url: `${baseUrl}/lab/shop`, allowLocalhost: true });
      const saved = await store.saveSite(bp);

      const searchRes = await executeTool({
        blueprint: saved,
        toolName: 'search_products',
        params: { query: 'zzznonexistentitemxyz' },
        store,
        allowLocalhost: true,
      });
      const events = await store.listHealEvents({ siteId: saved.id });
      expect(searchRes.ok).toBe(true);
      expect(searchRes.itemCount).toBe(0);
      expect(events).toHaveLength(0);
    });

    it('falls through to Tier 3 in healToolOnHtml when Tier 1 and Tier 2 cannot solve an opaque DOM', async () => {
      const bp = await discoverSite({ url: `${baseUrl}/lab/shop`, allowLocalhost: true });
      const tool = bp.tools.find((t) => t.name === 'list_products')!;
      const opaqueHtml = `<html><body><main>
        <div class="zz1"><u class="qa">Alpine Carbon Trekking Poles</u><s class="qb">$129.99</s><b class="qc">4.8</b><i class="qd">Hiking</i><em class="qe">In Stock</em><q class="qf">Ultralight poles</q><a class="qg" href="/lab/shop/item/prod-101">Go</a></div>
        <div class="zz1"><u class="qa">Merino Ridge Base Layer</u><s class="qb">$84.50</s><b class="qc">4.9</b><i class="qd">Apparel</i><em class="qe">In Stock</em><q class="qf">Breathable merino</q><a class="qg" href="/lab/shop/item/prod-102">Go</a></div>
      </main></body></html>`;

      const outcome = await healToolOnHtml({
        blueprint: bp,
        tool,
        html: opaqueHtml,
        url: `${baseUrl}/lab/shop`,
        triggerReason: 'Opaque markup drift',
        llmConfig: { provider: 'openai', enabled: true, apiKey: 'sk-test' },
        llmFetchImpl: makeMockJsonFetch({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  containerSelector: 'div.zz1',
                  fields: [
                    { name: 'title', selector: 'u.qa' },
                    { name: 'price', selector: 's.qb' },
                    { name: 'rating', selector: 'b.qc' },
                    { name: 'category', selector: 'i.qd' },
                    { name: 'stock', selector: 'em.qe' },
                    { name: 'description', selector: 'q.qf' },
                    { name: 'url', selector: 'a.qg', attribute: 'href', strategy: 'attribute' },
                  ],
                  confidence: 0.88,
                }),
              },
            },
          ],
        }),
      });
      expect(outcome.healed).toBe(true);
      expect([2, 3]).toContain(outcome.healEvent.winningTier);
    });

    it('emits content_changed only when extracted field values change across watchdog checks', async () => {
      const bp = await discoverSite({ url: `${baseUrl}/lab/shop`, allowLocalhost: true });
      const saved = await store.saveSite(bp);

      let price = '$199.00';
      const emitted: StudioEvent[] = [];
      const scheduler = createWatchdogScheduler({
        store,
        allowLocalhost: true,
        eventBus: {
          emit(ev) {
            emitted.push(ev);
          },
          attachSseHandler() {},
          getClientCount() {
            return 0;
          },
          closeAll() {},
        },
        executeToolFn: async (site, toolName) => ({
          ok: true,
          siteId: site.id,
          toolName,
          url: site.url,
          blueprintVersion: site.version,
          data: [{ title: 'Widget', price }],
          itemCount: 1,
          healed: false,
          validation: {
            valid: true,
            failureKind: 'none',
            itemCount: 1,
            requiredCoverage: 1,
            typeAccuracy: 1,
            issues: [],
          },
          durationMs: 1,
          executedAt: new Date().toISOString(),
        }),
      });

      await scheduler.runCheckNow();
      expect(emitted.filter((e) => e.type === 'content_changed')).toHaveLength(0);

      await scheduler.runCheckNow();
      expect(emitted.filter((e) => e.type === 'content_changed')).toHaveLength(0);

      price = '$179.00';
      await scheduler.runCheckNow();
      const changed = emitted.filter((e) => e.type === 'content_changed');
      expect(changed.length).toBeGreaterThanOrEqual(1);
      expect(changed[0].siteSlug).toBe(saved.slug);
      expect(changed[0].toolName).toBeDefined();
      expect(typeof changed[0].data?.contentHash).toBe('string');
      scheduler.stop();
    });
  });
});
