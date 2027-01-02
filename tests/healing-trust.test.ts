import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type {
  ExecutionResult,
  HealEvent,
  SiteBlueprint,
  StudioEvent,
  ToolSpec,
} from '../src/shared/types.js';
import { createApp, type UnlatchApp } from '../src/server/app.js';
import { discoverSite } from '../src/server/discovery/discoverSite.js';
import {
  compactHealSamples,
  executeTool,
  healToolOnHtml,
  healToolOnJson,
} from '../src/server/healing/healingEngine.js';
import {
  buildResponseCacheKey,
  createToolResponseCache,
  toolResponseCache,
} from '../src/server/healing/responseCache.js';
import { createMcpNotificationHub } from '../src/server/mcp/mcpServerFactory.js';
import { createBlueprintStore, type BlueprintStore } from '../src/server/store/blueprintStore.js';

interface SseClientHandle {
  events: StudioEvent[];
  rawChunks: string[];
  connected: Promise<void>;
  closed: Promise<void>;
  waitForEvent(predicate: (ev: StudioEvent) => boolean, timeoutMs?: number): Promise<StudioEvent>;
  abort(): void;
}

function connectSse(url: string, headers: Record<string, string> = {}): SseClientHandle {
  const events: StudioEvent[] = [];
  const rawChunks: string[] = [];
  const waiters: Array<{
    predicate: (ev: StudioEvent) => boolean;
    resolve: (ev: StudioEvent) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];

  let resolveConnected!: () => void;
  let rejectConnected!: (err: Error) => void;
  const connected = new Promise<void>((res, rej) => {
    resolveConnected = res;
    rejectConnected = rej;
  });

  let resolveClosed!: () => void;
  const closed = new Promise<void>((res) => {
    resolveClosed = res;
  });

  const parsedUrl = new URL(url);
  let buffer = '';
  let resolvedHandshake = false;

  const req = http.request(
    {
      hostname: parsedUrl.hostname,
      port: parsedUrl.port,
      path: `${parsedUrl.pathname}${parsedUrl.search}`,
      method: 'GET',
      headers: {
        Accept: 'text/event-stream',
        ...headers,
      },
    },
    (res) => {
      if (res.statusCode !== 200) {
        const err = new Error(`Unexpected SSE status ${res.statusCode}`);
        if (!resolvedHandshake) {
          resolvedHandshake = true;
          rejectConnected(err);
        }
        res.resume();
        res.on('end', () => resolveClosed());
        return;
      }

      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        rawChunks.push(chunk);
        buffer += chunk;
        if (!resolvedHandshake && buffer.includes(': connected')) {
          resolvedHandshake = true;
          resolveConnected();
        }
        let boundary = buffer.search(/\r?\n\r?\n/);
        while (boundary !== -1) {
          const match = buffer.slice(boundary).match(/^\r?\n\r?\n/);
          const sepLen = match ? match[0].length : 2;
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + sepLen);
          const dataLines = block
            .split(/\r?\n/)
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).replace(/^ /, ''));
          if (dataLines.length > 0) {
            try {
              const parsed = JSON.parse(dataLines.join('\n')) as StudioEvent;
              events.push(parsed);
              for (let i = waiters.length - 1; i >= 0; i--) {
                if (waiters[i].predicate(parsed)) {
                  const [w] = waiters.splice(i, 1);
                  clearTimeout(w.timer);
                  w.resolve(parsed);
                }
              }
            } catch {
              void 0;
            }
          }
          boundary = buffer.search(/\r?\n\r?\n/);
        }
      });

      res.on('end', () => {
        if (!resolvedHandshake) {
          resolvedHandshake = true;
          resolveConnected();
        }
        resolveClosed();
      });

      res.on('close', () => {
        resolveClosed();
      });
    },
  );

  req.on('error', (err) => {
    if (!resolvedHandshake) {
      resolvedHandshake = true;
      rejectConnected(err);
    }
    resolveClosed();
  });

  req.end();

  return {
    events,
    rawChunks,
    connected,
    closed,
    waitForEvent(predicate, timeoutMs = 5000) {
      const existing = events.find(predicate);
      if (existing) {
        return Promise.resolve(existing);
      }
      return new Promise<StudioEvent>((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex((w) => w.resolve === resolve);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(new Error(`Timed out waiting for SSE event after ${timeoutMs}ms`));
        }, timeoutMs);
        waiters.push({ predicate, resolve, reject, timer });
      });
    },
    abort() {
      req.destroy();
    },
  };
}

function assertAllStringsBounded(value: unknown, maxLen: number): void {
  if (typeof value === 'string') {
    expect(value.length).toBeLessThanOrEqual(maxLen);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      assertAllStringsBounded(item, maxLen);
    }
    return;
  }
  if (value && typeof value === 'object') {
    for (const entry of Object.values(value as Record<string, unknown>)) {
      assertAllStringsBounded(entry, maxLen);
    }
  }
}

describe('Healing Trust & Guardrails', () => {
  let tmpDir: string;
  let store: BlueprintStore;
  let webApp: UnlatchApp;
  let server: http.Server;
  let baseUrl = '';
  let notifySpy: MockInstance<(slug: string) => Promise<void>>;

  beforeEach(async () => {
    toolResponseCache.clear();
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'unlatch-trust-'));
    store = createBlueprintStore(tmpDir);
    const hub = createMcpNotificationHub();
    notifySpy = vi.spyOn(hub, 'notifySiteUpdated');
    webApp = createApp({
      store,
      notificationHub: hub,
      allowLocalhost: true,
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
  });

  afterEach(async () => {
    toolResponseCache.clear();
    await webApp.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  describe('healPolicy: off and propose -> reject / approve workflows', () => {
    it('skips healing on Drift Lab shop v1 -> v2 when healPolicy is off without mutating blueprint or creating heal events', async () => {
      const discovered = await discoverSite({
        url: `${baseUrl}/lab/shop`,
        allowLocalhost: true,
      });
      discovered.healPolicy = 'off';
      const saved = await store.saveSite(discovered, {
        reason: 'Seed shop with healPolicy off',
        source: 'discovery',
      });
      expect(saved.version).toBe(1);
      expect(saved.healPolicy).toBe('off');

      webApp.setLabVersion('shop', 'v2');

      const invokeResp = await fetch(
        `${baseUrl}/api/sites/${saved.slug}/tools/list_products/invoke`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ params: {} }),
        },
      );
      expect(invokeResp.status).toBe(502);
      const result = (await invokeResp.json()) as ExecutionResult;
      expect(result.ok).toBe(false);
      expect(result.healed).toBe(false);
      expect(result.pendingHealEvent).toBeUndefined();
      expect(result.healEvent).toBeUndefined();
      expect(result.errorKind).toBe('dom_drift');
      expect(result.blueprintVersion).toBe(1);

      const afterSite = await store.getSite(saved.id);
      expect(afterSite?.version).toBe(1);
      expect(await store.listRevisions(saved.id)).toHaveLength(1);
      expect(await store.listHealEvents({ siteId: saved.id })).toHaveLength(0);
    });

    it('queues pending heal proposal on v1 -> v2, rejects cleanly with 409 on replay, and approves atomically with MCP notification', async () => {
      const discovered = await discoverSite({
        url: `${baseUrl}/lab/shop`,
        allowLocalhost: true,
      });
      discovered.healPolicy = 'propose';
      const saved = await store.saveSite(discovered, {
        reason: 'Seed shop with healPolicy propose',
        source: 'discovery',
      });
      expect(saved.version).toBe(1);
      expect(saved.healPolicy).toBe('propose');

      webApp.setLabVersion('shop', 'v2');

      const firstInvokeResp = await fetch(
        `${baseUrl}/api/sites/${saved.slug}/tools/list_products/invoke`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ params: {} }),
        },
      );
      expect(firstInvokeResp.status).toBe(502);
      const firstResult = (await firstInvokeResp.json()) as ExecutionResult;
      expect(firstResult.ok).toBe(false);
      expect(firstResult.healed).toBe(false);
      expect(firstResult.blueprintVersion).toBe(1);
      expect(firstResult.pendingHealEvent).toBeDefined();

      const pending1 = firstResult.pendingHealEvent!;
      expect(pending1.status).toBe('pending');
      expect(pending1.fromVersion).toBe(1);
      expect(pending1.toVersion).toBeUndefined();
      expect(pending1.proposedTool).toBeDefined();
      expect(pending1.diffs.length).toBeGreaterThan(0);
      expect(pending1.canaryPassed).toBe(true);
      expect(Array.isArray(pending1.beforeSamples)).toBe(true);
      expect(Array.isArray(pending1.afterSamples)).toBe(true);
      expect(pending1.afterSamples!.length).toBeGreaterThan(0);
      expect(pending1.afterSamples!.length).toBeLessThanOrEqual(2);

      const siteAfterPropose = await store.getSite(saved.id);
      expect(siteAfterPropose?.version).toBe(1);

      const rejectResp = await fetch(
        `${baseUrl}/api/sites/${saved.slug}/heals/${pending1.id}/reject`,
        { method: 'POST' },
      );
      expect(rejectResp.status).toBe(200);
      const rejectedBody = (await rejectResp.json()) as { healEvent: HealEvent };
      expect(rejectedBody.healEvent.status).toBe('rejected');
      expect(rejectedBody.healEvent.proposedTool).toBeUndefined();
      expect(rejectedBody.healEvent.resolvedAt).toBeTruthy();

      const storedRejected = await store.getHealEvent(pending1.id);
      expect(storedRejected?.status).toBe('rejected');
      expect(storedRejected?.proposedTool).toBeUndefined();
      expect((await store.getSite(saved.id))?.version).toBe(1);

      const replayRejectResp = await fetch(
        `${baseUrl}/api/sites/${saved.slug}/heals/${pending1.id}/reject`,
        { method: 'POST' },
      );
      expect(replayRejectResp.status).toBe(409);

      const replayApproveResp = await fetch(
        `${baseUrl}/api/sites/${saved.slug}/heals/${pending1.id}/approve`,
        { method: 'POST' },
      );
      expect(replayApproveResp.status).toBe(409);

      const secondInvokeResp = await fetch(
        `${baseUrl}/api/sites/${saved.slug}/tools/list_products/invoke`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ params: {} }),
        },
      );
      expect(secondInvokeResp.status).toBe(502);
      const secondResult = (await secondInvokeResp.json()) as ExecutionResult;
      const pending2 = secondResult.pendingHealEvent!;
      expect(pending2).toBeDefined();
      expect(pending2.id).not.toBe(pending1.id);
      expect(pending2.status).toBe('pending');
      expect(pending2.proposedTool).toBeDefined();

      notifySpy.mockClear();

      const approveResp = await fetch(
        `${baseUrl}/api/sites/${saved.slug}/heals/${pending2.id}/approve`,
        { method: 'POST' },
      );
      expect(approveResp.status).toBe(200);
      const approvedBody = (await approveResp.json()) as {
        site: SiteBlueprint;
        healEvent: HealEvent;
      };
      expect(approvedBody.site.version).toBe(2);
      expect(approvedBody.site.status).toBe('healed');
      expect(approvedBody.healEvent.status).toBe('healed');
      expect(approvedBody.healEvent.fromVersion).toBe(1);
      expect(approvedBody.healEvent.toVersion).toBe(2);
      expect(approvedBody.healEvent.proposedTool).toBeUndefined();
      expect(approvedBody.healEvent.resolvedAt).toBeTruthy();

      expect(notifySpy).toHaveBeenCalledWith(saved.slug);

      const storedApproved = await store.getHealEvent(pending2.id);
      expect(storedApproved?.status).toBe('healed');
      expect(storedApproved?.proposedTool).toBeUndefined();

      const approveAgainResp = await fetch(
        `${baseUrl}/api/sites/${saved.slug}/heals/${pending2.id}/approve`,
        { method: 'POST' },
      );
      expect(approveAgainResp.status).toBe(409);

      const afterApproveInvoke = await fetch(
        `${baseUrl}/api/sites/${saved.slug}/tools/list_products/invoke`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ params: {} }),
        },
      );
      expect(afterApproveInvoke.status).toBe(200);
      const afterApproveResult = (await afterApproveInvoke.json()) as ExecutionResult;
      expect(afterApproveResult.ok).toBe(true);
      expect(afterApproveResult.healed).toBe(false);
      expect(afterApproveResult.blueprintVersion).toBe(2);
      expect(afterApproveResult.itemCount).toBe(10);
    });
  });

  describe('Before/After sample compaction on HTML and JSON heals', () => {
    it('compacts rows to <= 2 and truncates string values to <= 120 chars', () => {
      const longStr = 'A'.repeat(240);
      const samples = compactHealSamples([
        { title: longStr, nested: { summary: 'B'.repeat(180) }, count: 1 },
        { title: 'C'.repeat(160), count: 2 },
        { title: 'Third row should be omitted', count: 3 },
      ]);
      expect(samples).toHaveLength(2);
      assertAllStringsBounded(samples, 120);
      expect(String(samples[0].title)).toMatch(/\.\.\.$/);
    });

    it('populates bounded beforeSamples and afterSamples on HTML heals', async () => {
      const longTitleA = `Alpine Ultra-Light Titanium Trekking System ${'X'.repeat(140)}`;
      const longTitleB = `Summit Pro Merino Insulation Layer ${'Y'.repeat(140)}`;
      const longTitleC = `Glacier Expedition Hardshell Jacket ${'Z'.repeat(140)}`;

      const driftedHtml = `<html><body><section class="catalog">
        <article class="card"><h2 class="title">${longTitleA}</h2><span class="new-price-tag">$129.99</span></article>
        <article class="card"><h2 class="title">${longTitleB}</h2><span class="new-price-tag">$89.50</span></article>
        <article class="card"><h2 class="title">${longTitleC}</h2><span class="new-price-tag">$249.00</span></article>
      </section></body></html>`;

      const tool: ToolSpec = {
        id: 'tool_html_samples',
        name: 'list_gear',
        description: 'List gear items',
        kind: 'collection',
        method: 'GET',
        urlTemplate: 'https://example.com/gear',
        containerSelector: 'article.card',
        minItems: 2,
        params: [],
        fields: [
          {
            name: 'title',
            description: 'Title',
            strategy: 'css',
            selector: 'h2.title',
            fallbackSelectors: [],
            valueType: 'text',
            required: true,
            fingerprint: {
              valueType: 'text',
              lengthMin: 15,
              lengthMax: 220,
              lengthAvg: 120,
              semanticTokens: ['title'],
              preferredTags: ['h2'],
              attributeHints: [],
              structuralDepth: 1,
              sampleValues: [longTitleA],
            },
          },
          {
            name: 'price',
            description: 'Price',
            strategy: 'css',
            selector: 'span.removed-price',
            fallbackSelectors: ['span.new-price-tag'],
            valueType: 'price',
            required: true,
            fingerprint: {
              valueType: 'price',
              lengthMin: 5,
              lengthMax: 10,
              lengthAvg: 7,
              semanticTokens: ['price'],
              preferredTags: ['span'],
              attributeHints: [],
              structuralDepth: 1,
              sampleValues: ['$129.99'],
            },
          },
        ],
      };

      const blueprint: SiteBlueprint = {
        id: 'site_html_samples',
        slug: 'html-samples',
        name: 'HTML Samples Site',
        url: 'https://example.com/gear',
        origin: 'https://example.com',
        description: 'Sample verification site',
        status: 'healthy',
        version: 1,
        tools: [tool],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      const outcome = await healToolOnHtml({
        blueprint,
        tool,
        html: driftedHtml,
        url: blueprint.url,
        triggerReason: 'Price selector drifted',
      });

      expect(outcome.healed).toBe(true);
      expect(outcome.healEvent.beforeSamples).toBeDefined();
      expect(outcome.healEvent.afterSamples).toBeDefined();
      expect(outcome.healEvent.beforeSamples!.length).toBeGreaterThan(0);
      expect(outcome.healEvent.beforeSamples!.length).toBeLessThanOrEqual(2);
      expect(outcome.healEvent.afterSamples!.length).toBeGreaterThan(0);
      expect(outcome.healEvent.afterSamples!.length).toBeLessThanOrEqual(2);
      assertAllStringsBounded(outcome.healEvent.beforeSamples, 120);
      assertAllStringsBounded(outcome.healEvent.afterSamples, 120);
      expect(outcome.healEvent.afterSamples![0].price).toBe('$129.99');
    });

    it('populates bounded beforeSamples and afterSamples on JSON API heals', async () => {
      const longTitle1 = `Hyperion Quantum Laptop Workstation ${'Q'.repeat(150)}`;
      const longTitle2 = `Nebula Mechanical Studio Keyboard ${'K'.repeat(150)}`;
      const longTitle3 = `Orion Ultrawide Reference Monitor ${'M'.repeat(150)}`;

      const driftedPayload = {
        items: [
          { title: longTitle1, currentPrice: '$1499.00' },
          { title: longTitle2, currentPrice: '$199.50' },
          { title: longTitle3, currentPrice: '$799.00' },
        ],
      };

      const tool: ToolSpec = {
        id: 'tool_json_samples',
        name: 'fetch_devices',
        description: 'Fetch JSON devices',
        kind: 'collection',
        method: 'GET',
        urlTemplate: 'https://api.example.com/devices',
        sourceMode: 'json_api',
        itemsJsonPath: 'items',
        minItems: 2,
        params: [],
        fields: [
          {
            name: 'title',
            description: 'Device title',
            strategy: 'json_api',
            selector: 'title',
            jsonPath: 'title',
            fallbackSelectors: [],
            valueType: 'text',
            required: true,
            fingerprint: {
              valueType: 'text',
              lengthMin: 10,
              lengthMax: 220,
              lengthAvg: 120,
              semanticTokens: ['title', 'name'],
              preferredTags: [],
              attributeHints: [],
              structuralDepth: 1,
              sampleValues: [longTitle1],
            },
          },
          {
            name: 'price',
            description: 'Device price',
            strategy: 'json_api',
            selector: 'oldPriceField',
            jsonPath: 'oldPriceField',
            fallbackSelectors: ['currentPrice'],
            valueType: 'price',
            required: true,
            fingerprint: {
              valueType: 'price',
              lengthMin: 5,
              lengthMax: 12,
              lengthAvg: 8,
              semanticTokens: ['price', 'cost'],
              preferredTags: [],
              attributeHints: [],
              structuralDepth: 1,
              sampleValues: ['$1499.00'],
            },
          },
        ],
      };

      const blueprint: SiteBlueprint = {
        id: 'site_json_samples',
        slug: 'json-samples',
        name: 'JSON Samples Site',
        url: 'https://api.example.com/devices',
        origin: 'https://api.example.com',
        description: 'JSON sample verification site',
        status: 'healthy',
        version: 1,
        tools: [tool],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      const outcome = await healToolOnJson({
        blueprint,
        tool,
        jsonPayload: driftedPayload,
        url: blueprint.url,
        httpStatus: 200,
        triggerReason: 'JSON price key renamed',
      });

      expect(outcome.healed).toBe(true);
      expect(outcome.healEvent.beforeSamples).toBeDefined();
      expect(outcome.healEvent.afterSamples).toBeDefined();
      expect(outcome.healEvent.beforeSamples!.length).toBeGreaterThan(0);
      expect(outcome.healEvent.beforeSamples!.length).toBeLessThanOrEqual(2);
      expect(outcome.healEvent.afterSamples!.length).toBeGreaterThan(0);
      expect(outcome.healEvent.afterSamples!.length).toBeLessThanOrEqual(2);
      assertAllStringsBounded(outcome.healEvent.beforeSamples, 120);
      assertAllStringsBounded(outcome.healEvent.afterSamples, 120);
      expect(outcome.healEvent.afterSamples![0].price).toBe('$1499.00');
    });
  });

  describe('Tool response cache (cacheTtlSeconds, skipCache, invalidation, LRU)', () => {
    let originServer: http.Server;
    let originUrl = '';
    let upstreamHits = 0;
    let originDrifted = false;

    beforeAll(async () => {
      originServer = http.createServer((_req, res) => {
        upstreamHits += 1;
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        const cardClass = originDrifted ? 'drifted-card-v2' : 'item-card';
        const titleClass = originDrifted ? 'drifted-title-v2' : 'item-title';
        const priceClass = originDrifted ? 'drifted-price-v2' : 'item-price';
        res.end(`<html><body><main>
          <article class="${cardClass}"><h2 class="${titleClass}">Widget Alpha #${upstreamHits}</h2><span class="${priceClass}">$19.99</span></article>
          <article class="${cardClass}"><h2 class="${titleClass}">Widget Beta #${upstreamHits}</h2><span class="${priceClass}">$29.99</span></article>
        </main></body></html>`);
      });
      await new Promise<void>((resolve) => {
        originServer.listen(0, '127.0.0.1', () => {
          const addr = originServer.address();
          if (addr && typeof addr === 'object') {
            originUrl = `http://127.0.0.1:${addr.port}/catalog`;
          }
          resolve();
        });
      });
    });

    afterAll(async () => {
      await new Promise<void>((resolve) => originServer.close(() => resolve()));
    });

    beforeEach(() => {
      upstreamHits = 0;
      originDrifted = false;
    });

    function buildCachedSite(slug: string, ttlSeconds: number): SiteBlueprint {
      const now = new Date().toISOString();
      return {
        id: `site_${slug}`,
        slug,
        name: `Cached Site ${slug}`,
        url: originUrl,
        origin: new URL(originUrl).origin,
        description: 'Cache test site',
        status: 'healthy',
        version: 1,
        allowLocalhost: true,
        tools: [
          {
            id: `tool_${slug}`,
            name: 'list_widgets',
            description: 'List widgets',
            kind: 'collection',
            method: 'GET',
            urlTemplate: originUrl,
            containerSelector: 'article.item-card',
            containerFallbackSelectors: ['article.drifted-card-v2'],
            minItems: 2,
            cacheTtlSeconds: ttlSeconds,
            params: [],
            fields: [
              {
                name: 'title',
                description: 'Widget title',
                strategy: 'css',
                selector: 'h2.item-title',
                fallbackSelectors: ['h2.drifted-title-v2'],
                valueType: 'text',
                required: true,
                fingerprint: {
                  valueType: 'text',
                  lengthMin: 8,
                  lengthMax: 40,
                  lengthAvg: 18,
                  semanticTokens: ['title', 'widget'],
                  preferredTags: ['h2'],
                  attributeHints: [],
                  structuralDepth: 1,
                  sampleValues: ['Widget Alpha #1'],
                },
              },
              {
                name: 'price',
                description: 'Widget price',
                strategy: 'css',
                selector: 'span.item-price',
                fallbackSelectors: ['span.drifted-price-v2'],
                valueType: 'price',
                required: true,
                fingerprint: {
                  valueType: 'price',
                  lengthMin: 5,
                  lengthMax: 9,
                  lengthAvg: 6,
                  semanticTokens: ['price'],
                  preferredTags: ['span'],
                  attributeHints: [],
                  structuralDepth: 1,
                  sampleValues: ['$19.99'],
                },
              },
            ],
          },
        ],
        createdAt: now,
        updatedAt: now,
      };
    }

    it('serves cached responses with 0 upstream calls, bypasses on skipCache, and invalidates on update, heal, and rollback', async () => {
      const saved = await store.saveSite(buildCachedSite('cache-shop', 120), {
        reason: 'Initial cached site',
        source: 'discovery',
      });

      const firstResp = await fetch(
        `${baseUrl}/api/sites/${saved.slug}/tools/list_widgets/invoke`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ params: {} }),
        },
      );
      expect(firstResp.status).toBe(200);
      const first = (await firstResp.json()) as ExecutionResult;
      expect(first.ok).toBe(true);
      expect(first.cached).toBeUndefined();
      expect(upstreamHits).toBe(1);

      const secondResp = await fetch(
        `${baseUrl}/api/sites/${saved.slug}/tools/list_widgets/invoke`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ params: {} }),
        },
      );
      expect(secondResp.status).toBe(200);
      const second = (await secondResp.json()) as ExecutionResult;
      expect(second.ok).toBe(true);
      expect(second.cached).toBe(true);
      expect(typeof second.cacheAgeMs).toBe('number');
      expect(second.cacheAgeMs!).toBeGreaterThanOrEqual(0);
      expect(upstreamHits).toBe(1);

      const bypassResp = await fetch(
        `${baseUrl}/api/sites/${saved.slug}/tools/list_widgets/invoke`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ params: {}, skipCache: true }),
        },
      );
      expect(bypassResp.status).toBe(200);
      const bypassed = (await bypassResp.json()) as ExecutionResult;
      expect(bypassed.ok).toBe(true);
      expect(bypassed.cached).toBeUndefined();
      expect(upstreamHits).toBe(2);

      const v1BypassResp = await fetch(`${baseUrl}/api/v1/${saved.slug}/list_widgets`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ skipCache: true }),
      });
      expect(v1BypassResp.status).toBe(200);
      expect(upstreamHits).toBe(3);

      const patchResp = await fetch(`${baseUrl}/api/sites/${saved.slug}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ description: 'Updated description invalidates cache' }),
      });
      expect(patchResp.status).toBe(200);

      const afterPatchResp = await fetch(
        `${baseUrl}/api/sites/${saved.slug}/tools/list_widgets/invoke`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ params: {} }),
        },
      );
      expect(afterPatchResp.status).toBe(200);
      const afterPatch = (await afterPatchResp.json()) as ExecutionResult;
      expect(afterPatch.cached).toBeUndefined();
      expect(upstreamHits).toBe(4);

      const cacheAfterPatch = await fetch(
        `${baseUrl}/api/sites/${saved.slug}/tools/list_widgets/invoke`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ params: {} }),
        },
      );
      const cachedHit = (await cacheAfterPatch.json()) as ExecutionResult;
      expect(cachedHit.cached).toBe(true);
      expect(upstreamHits).toBe(4);

      originDrifted = true;
      const latestBeforeHeal = (await store.getSite(saved.id))!;
      const healed = await executeTool({
        blueprint: latestBeforeHeal,
        toolName: 'list_widgets',
        store,
        skipCache: true,
        allowLocalhost: true,
      });
      expect(healed.ok).toBe(true);
      expect(healed.healed).toBe(true);
      expect(upstreamHits).toBe(5);

      const afterHealInvoke = await fetch(
        `${baseUrl}/api/sites/${saved.slug}/tools/list_widgets/invoke`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ params: {} }),
        },
      );
      const afterHeal = (await afterHealInvoke.json()) as ExecutionResult;
      expect(afterHeal.ok).toBe(true);
      expect(afterHeal.cached).toBeUndefined();
      expect(upstreamHits).toBe(6);

      originDrifted = false;
      const rollbackResp = await fetch(
        `${baseUrl}/api/sites/${saved.slug}/revisions/1/rollback`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ reason: 'Verify cache invalidation on rollback' }),
        },
      );
      expect(rollbackResp.status).toBe(200);

      const afterRollbackInvoke = await fetch(
        `${baseUrl}/api/sites/${saved.slug}/tools/list_widgets/invoke`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ params: {} }),
        },
      );
      const afterRollback = (await afterRollbackInvoke.json()) as ExecutionResult;
      expect(afterRollback.ok).toBe(true);
      expect(afterRollback.cached).toBeUndefined();
      expect(upstreamHits).toBe(7);
    });

    it('enforces bounded LRU maxEntries eviction and isolates cloned cached payloads', () => {
      const cache = createToolResponseCache(2);
      const makeResult = (siteId: string, toolName: string, label: string): ExecutionResult => ({
        ok: true,
        siteId,
        toolName,
        url: 'https://example.com',
        blueprintVersion: 1,
        data: [{ label }],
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
        durationMs: 12,
        executedAt: new Date().toISOString(),
      });

      const key1 = buildResponseCacheKey({ siteId: 's1', siteVersion: 1, toolName: 't1', params: { a: 1 } });
      const key2 = buildResponseCacheKey({ siteId: 's1', siteVersion: 1, toolName: 't2', params: { a: 2 } });
      const key3 = buildResponseCacheKey({ siteId: 's2', siteVersion: 1, toolName: 't3', params: { a: 3 } });

      cache.set(key1, makeResult('s1', 't1', 'one'), 60);
      cache.set(key2, makeResult('s1', 't2', 'two'), 60);
      expect(cache.size()).toBe(2);

      const hit1 = cache.get(key1);
      expect(hit1).toBeDefined();
      (hit1!.result.data as Array<{ label: string }>)[0].label = 'mutated';

      cache.set(key3, makeResult('s2', 't3', 'three'), 60);
      expect(cache.size()).toBe(2);

      expect(cache.get(key2)).toBeUndefined();
      const hit1Again = cache.get(key1);
      expect(hit1Again).toBeDefined();
      expect((hit1Again!.result.data as Array<{ label: string }>)[0].label).toBe('one');
      expect(cache.get(key3)).toBeDefined();

      cache.invalidateSite('s1');
      expect(cache.get(key1)).toBeUndefined();
      expect(cache.get(key3)).toBeDefined();
      expect(cache.size()).toBe(1);
    });
  });

  describe('Live SSE (/api/events)', () => {
    it('streams live pending_heal and heal_event payloads and closes cleanly on app.close()', async () => {
      const discovered = await discoverSite({
        url: `${baseUrl}/lab/shop`,
        allowLocalhost: true,
      });
      discovered.healPolicy = 'propose';
      const saved = await store.saveSite(discovered, {
        reason: 'SSE test site',
        source: 'discovery',
      });

      const sse = connectSse(`${baseUrl}/api/events`);
      try {
        await sse.connected;
        expect(webApp.eventBus.getClientCount()).toBe(1);

        webApp.setLabVersion('shop', 'v2');

        const pendingPromise = sse.waitForEvent(
          (ev) => ev.type === 'pending_heal' && ev.siteSlug === saved.slug,
        );

        const invokeResp = await fetch(
          `${baseUrl}/api/sites/${saved.slug}/tools/list_products/invoke`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ params: {} }),
          },
        );
        expect(invokeResp.status).toBe(502);
        const invokeBody = (await invokeResp.json()) as ExecutionResult;
        const pendingId = invokeBody.pendingHealEvent!.id;

        const pendingEvent = await pendingPromise;
        expect(pendingEvent.type).toBe('pending_heal');
        expect(pendingEvent.toolName).toBe('list_products');
        expect(pendingEvent.data?.healEventId).toBe(pendingId);

        const approvedPromise = sse.waitForEvent(
          (ev) =>
            ev.type === 'heal_event' &&
            ev.siteSlug === saved.slug &&
            ev.data?.healEventId === pendingId,
        );

        const approveResp = await fetch(
          `${baseUrl}/api/sites/${saved.slug}/heals/${pendingId}/approve`,
          { method: 'POST' },
        );
        expect(approveResp.status).toBe(200);

        const approvedEvent = await approvedPromise;
        expect(approvedEvent.type).toBe('heal_event');
        expect(approvedEvent.data?.status).toBe('healed');
        expect(approvedEvent.data?.toVersion).toBe(2);

        await webApp.close();
        await sse.closed;
        expect(webApp.eventBus.getClientCount()).toBe(0);
      } finally {
        sse.abort();
      }
    });

    it('returns 401 on /api/events when apiToken is enabled and no token is passed, and accepts valid Bearer token', async () => {
      const authDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'unlatch-sse-auth-'));
      const authStore = createBlueprintStore(authDir);
      const token = 'sse-secret-token-123';
      const authApp = createApp({
        store: authStore,
        allowLocalhost: true,
        startWatchdog: false,
        apiToken: token,
      });
      const authServer = http.createServer(authApp.app);
      let authBaseUrl = '';
      await new Promise<void>((resolve) => {
        authServer.listen(0, '127.0.0.1', () => {
          const addr = authServer.address();
          if (addr && typeof addr === 'object') {
            authBaseUrl = `http://127.0.0.1:${addr.port}`;
          }
          resolve();
        });
      });

      let sse: SseClientHandle | null = null;
      try {
        const unauthResp = await fetch(`${authBaseUrl}/api/events`, {
          headers: { Accept: 'text/event-stream' },
        });
        expect(unauthResp.status).toBe(401);
        expect(authApp.eventBus.getClientCount()).toBe(0);

        sse = connectSse(`${authBaseUrl}/api/events`, {
          Authorization: `Bearer ${token}`,
        });
        await sse.connected;
        expect(authApp.eventBus.getClientCount()).toBe(1);

        await authApp.close();
        await sse.closed;
        expect(authApp.eventBus.getClientCount()).toBe(0);
      } finally {
        sse?.abort();
        await authApp.close();
        await new Promise<void>((resolve) => authServer.close(() => resolve()));
        await fsp.rm(authDir, { recursive: true, force: true });
      }
    });
  });
});
