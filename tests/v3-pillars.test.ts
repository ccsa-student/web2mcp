import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type {
  CapturedApiEndpoint,
  FieldRecipe,
  SemanticFingerprint,
  SiteBlueprint,
  ToolSpec,
} from '../src/shared/types.js';
import { createApp, type Web2McpApp } from '../src/server/app.js';
import { promoteCapturedApiToTool } from '../src/server/discovery/apiPromoter.js';
import {
  closeHeadlessBrowser,
  getHeadlessEnvironmentStatus,
} from '../src/server/discovery/fetcher.js';
import { verifyHealCanary } from '../src/server/healing/canaryVerifier.js';
import {
  executeTool,
  healToolOnHtml,
  healToolOnJson,
} from '../src/server/healing/healingEngine.js';
import {
  createMcpNotificationHub,
  createSiteMcpServer,
} from '../src/server/mcp/mcpServerFactory.js';
import { createBlueprintStore } from '../src/server/store/blueprintStore.js';
import {
  createSessionVault,
  type PlaywrightStorageState,
} from '../src/server/store/sessionVault.js';
import { sendDriftWebhook } from '../src/server/watchdog/webhookNotifier.js';

interface ReceivedWebhook {
  headers: http.IncomingHttpHeaders;
  rawBody: string;
  body: Record<string, unknown>;
}

function makeFingerprint(
  valueType: SemanticFingerprint['valueType'],
  samples: string[],
  tokens: string[],
): SemanticFingerprint {
  const lengths = samples.map((s) => s.length);
  const avg = lengths.length > 0 ? lengths.reduce((a, b) => a + b, 0) / lengths.length : 10;
  return {
    valueType,
    lengthMin: lengths.length > 0 ? Math.min(...lengths) : 1,
    lengthMax: lengths.length > 0 ? Math.max(...lengths) : 100,
    lengthAvg: avg,
    semanticTokens: tokens,
    preferredTags: ['h2', 'span', 'div', 'p'],
    attributeHints: [],
    structuralDepth: 2,
    sampleValues: samples,
  };
}

function buildAuthBlueprint(baseUrl: string): SiteBlueprint {
  const now = new Date().toISOString();
  const titleField: FieldRecipe = {
    name: 'title',
    description: 'Item title',
    strategy: 'css',
    selector: '.auth-title',
    fallbackSelectors: ['h2'],
    valueType: 'text',
    required: true,
    fingerprint: makeFingerprint(
      'text',
      ['Enterprise Audit Log Export', 'Zero-Trust Key Rotation', 'Dedicated EU Region Cluster'],
      ['title', 'name'],
    ),
  };
  const priceField: FieldRecipe = {
    name: 'price',
    description: 'Item price',
    strategy: 'css',
    selector: '.auth-price',
    fallbackSelectors: ['.price'],
    valueType: 'price',
    required: true,
    fingerprint: makeFingerprint('price', ['$499.00', '$299.00', '$899.00'], ['price', 'cost']),
  };
  const apiTitleField: FieldRecipe = {
    name: 'title',
    description: 'API item title',
    strategy: 'json_api',
    selector: 'title',
    jsonPath: 'title',
    fallbackSelectors: [],
    valueType: 'text',
    required: true,
    fingerprint: makeFingerprint(
      'text',
      ['Enterprise Audit Log Export', 'Zero-Trust Key Rotation', 'Dedicated EU Region Cluster'],
      ['title', 'name'],
    ),
  };
  const apiPriceField: FieldRecipe = {
    name: 'price',
    description: 'API item price',
    strategy: 'json_api',
    selector: 'price',
    jsonPath: 'price',
    fallbackSelectors: [],
    valueType: 'number',
    required: true,
    fingerprint: makeFingerprint('number', ['499', '299', '899'], ['price', 'cost']),
  };

  return {
    id: 'site_lab_auth',
    slug: 'lab-auth',
    name: 'Drift Lab Auth',
    url: `${baseUrl}/lab/auth`,
    origin: baseUrl,
    description: 'Authenticated Drift Lab catalog',
    status: 'healthy',
    version: 1,
    allowLocalhost: true,
    requiresAuth: true,
    tools: [
      {
        id: 'tool_auth_html',
        name: 'list_protected_html',
        description: 'List protected HTML items',
        kind: 'collection',
        method: 'GET',
        urlTemplate: `${baseUrl}/lab/auth`,
        sourceMode: 'html',
        containerSelector: '.auth-card',
        containerFallbackSelectors: ['article'],
        minItems: 1,
        params: [],
        fields: [titleField, priceField],
        baselineSampleCount: 4,
      },
      {
        id: 'tool_auth_api',
        name: 'list_protected_api',
        description: 'List protected JSON API items',
        kind: 'collection',
        method: 'GET',
        urlTemplate: `${baseUrl}/lab/auth/api/items`,
        sourceMode: 'json_api',
        itemsJsonPath: 'items',
        minItems: 1,
        params: [],
        fields: [apiTitleField, apiPriceField],
        baselineSampleCount: 4,
      },
    ],
    createdAt: now,
    updatedAt: now,
  };
}

function buildSpaActionBlueprint(baseUrl: string, selector: string, fallbacks: string[]): SiteBlueprint {
  const now = new Date().toISOString();
  return {
    id: `site_action_${crypto.randomUUID().slice(0, 8)}`,
    slug: `spa-action-${crypto.randomUUID().slice(0, 6)}`,
    name: 'SPA Featured Action Site',
    url: `${baseUrl}/lab/spa`,
    origin: baseUrl,
    description: 'Interactive action macro site',
    status: 'healthy',
    version: 1,
    allowLocalhost: true,
    useHeadless: true,
    tools: [
      {
        id: 'tool_load_featured',
        name: 'load_featured_gadgets',
        description: 'Clicks the Load Featured button and extracts featured gadgets',
        kind: 'action',
        effect: 'reads',
        method: 'GET',
        urlTemplate: `${baseUrl}/lab/spa`,
        sourceMode: 'html',
        actionSteps: [
          {
            type: 'wait',
            selector: '.gadget-card',
            timeoutMs: 8000,
            description: 'Wait for initial gadgets',
          },
          {
            type: 'click',
            selector,
            fallbackSelectors: fallbacks,
            timeoutMs: 4000,
            description: 'Click load featured gadgets button',
          },
          {
            type: 'wait',
            selector: 'section[data-featured="true"] .gadget-card',
            timeoutMs: 8000,
            description: 'Wait for featured gadgets',
          },
        ],
        containerSelector: '.gadget-card',
        containerFallbackSelectors: ['article'],
        minItems: 1,
        params: [],
        fields: [
          {
            name: 'title',
            description: 'Gadget title',
            strategy: 'css',
            selector: '.gadget-title',
            fallbackSelectors: ['h2'],
            valueType: 'text',
            required: true,
            fingerprint: makeFingerprint(
              'text',
              ['ArcPulse Studio Headphones', 'LumenDock Thunderbolt 5 Hub'],
              ['title', 'gadget'],
            ),
          },
          {
            name: 'rating',
            description: 'Gadget rating',
            strategy: 'css',
            selector: '.gadget-rating',
            fallbackSelectors: ['span'],
            valueType: 'number',
            required: true,
            fingerprint: makeFingerprint('number', ['4.9', '4.8'], ['rating', 'score']),
          },
        ],
        baselineSampleCount: 4,
      },
    ],
    createdAt: now,
    updatedAt: now,
  };
}

describe('web2mcp V3 Pillars 1 & 2 End-to-End Verification', () => {
  let tmpDir: string;
  let webApp: Web2McpApp;
  let server: http.Server;
  let baseUrl = '';

  let webhookServer: http.Server;
  let webhookUrl = '';
  const receivedWebhooks: ReceivedWebhook[] = [];

  beforeAll(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'web2mcp-v3-pillars-'));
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

    webhookServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        let parsed: Record<string, unknown> = {};
        try {
          parsed = JSON.parse(rawBody) as Record<string, unknown>;
        } catch {
          parsed = {};
        }
        receivedWebhooks.push({ headers: req.headers, rawBody, body: parsed });
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ received: true }));
      });
    });
    await new Promise<void>((resolve) => {
      webhookServer.listen(0, '127.0.0.1', () => {
        const addr = webhookServer.address();
        if (addr && typeof addr === 'object') {
          webhookUrl = `http://127.0.0.1:${addr.port}/hook`;
        }
        resolve();
      });
    });
  }, 30000);

  afterAll(async () => {
    await webApp.close();
    await closeHeadlessBrowser();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await new Promise<void>((resolve) => webhookServer.close(() => resolve()));
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }, 20000);

  describe('1. GraphQL & POST XHR promotion, variables, healing, cursor pagination, and maintenance refusal', () => {
    it('promotes /lab/spa/graphql, filters via GraphQL variable, heals v2 schema, paginates v3 cursor across 10 unique items, and refuses v4 maintenance honestly', async () => {
      webApp.setLabVersion('spa', 'v1');

      const graphqlApi: CapturedApiEndpoint = {
        url: `${baseUrl}/lab/spa/graphql`,
        method: 'POST',
        statusCode: 200,
        contentType: 'application/json',
        isGraphql: true,
        graphqlOperationName: 'ListGadgets',
        graphqlVariables: { category: '' },
        requestBody: JSON.stringify({
          operationName: 'ListGadgets',
          query:
            'query ListGadgets($category: String, $cursor: String) { gadgets(category: $category, cursor: $cursor) { edges { node { id title price category rating description url } } pageInfo { hasNextPage endCursor } } }',
          variables: { category: '' },
        }),
      };

      const { tool: promotedTool, updatedApi } = await promoteCapturedApiToTool(graphqlApi, {
        allowLocalhost: true,
      });

      expect(updatedApi.directHttpVerified).toBe(true);
      expect(promotedTool.method).toBe('POST');
      expect(promotedTool.sourceMode).toBe('json_api');
      expect(promotedTool.isGraphql).toBe(true);
      expect(promotedTool.itemsJsonPath).toBe('data.gadgets.edges');
      expect(promotedTool.jsonPagination?.mode).toBe('cursor');
      const categoryParam = promotedTool.params.find((p) => p.name === 'category');
      expect(categoryParam?.in).toBe('variable');

      const now = new Date().toISOString();
      const gqlBlueprint: SiteBlueprint = {
        id: 'site_graphql_lab',
        slug: 'graphql-lab',
        name: 'GraphQL Lab',
        url: `${baseUrl}/lab/spa`,
        origin: baseUrl,
        description: 'GraphQL endpoint test blueprint',
        status: 'healthy',
        version: 1,
        allowLocalhost: true,
        capturedApis: [updatedApi],
        tools: [promotedTool],
        createdAt: now,
        updatedAt: now,
      };
      await webApp.store.saveSite(gqlBlueprint, { reason: 'Initial GraphQL blueprint', source: 'discovery' });

      const v1Filtered = await executeTool({
        blueprint: gqlBlueprint,
        toolName: promotedTool.name,
        params: { category: 'Audio' },
        store: webApp.store,
        allowLocalhost: true,
      });
      expect(v1Filtered.ok).toBe(true);
      expect(v1Filtered.healed).toBe(false);
      expect(v1Filtered.itemCount).toBeGreaterThanOrEqual(1);
      expect(v1Filtered.itemCount).toBeLessThan(5);

      webApp.setLabVersion('spa', 'v2');
      const latestBeforeV2 = (await webApp.store.getSite('graphql-lab'))!;
      const v2Healed = await executeTool({
        blueprint: latestBeforeV2,
        toolName: promotedTool.name,
        params: {},
        store: webApp.store,
        autoHeal: true,
        allowLocalhost: true,
      });
      expect(v2Healed.ok).toBe(true);
      expect(v2Healed.healed).toBe(true);
      expect(v2Healed.healEvent?.canaryPassed).toBe(true);
      expect(v2Healed.itemCount).toBe(5);

      const persistedV2 = (await webApp.store.getSite('graphql-lab'))!;
      expect(persistedV2.version).toBeGreaterThan(latestBeforeV2.version);
      expect(persistedV2.tools[0].itemsJsonPath).toBe('data.catalog.nodes');

      webApp.setLabVersion('spa', 'v3');
      const v3Paginated = await executeTool({
        blueprint: persistedV2,
        toolName: promotedTool.name,
        params: { maxPages: 2 },
        store: webApp.store,
        autoHeal: true,
        allowLocalhost: true,
      });
      expect(v3Paginated.ok).toBe(true);
      expect(v3Paginated.pagesFetched).toBe(2);
      expect(v3Paginated.itemCount).toBe(10);
      const items = v3Paginated.data as Array<Record<string, unknown>>;
      const uniqueIds = new Set(items.map((row) => String(row.id ?? row.node_id ?? '')));
      expect(uniqueIds.size).toBe(10);

      webApp.setLabVersion('spa', 'v4');
      const versionBeforeV4 = (await webApp.store.getSite('graphql-lab'))!.version;
      const v4Maintenance = await executeTool({
        blueprint: (await webApp.store.getSite('graphql-lab'))!,
        toolName: promotedTool.name,
        params: {},
        store: webApp.store,
        autoHeal: true,
        allowLocalhost: true,
      });
      expect(v4Maintenance.ok).toBe(false);
      expect(v4Maintenance.healed).toBe(false);
      const versionAfterV4 = (await webApp.store.getSite('graphql-lab'))!.version;
      expect(versionAfterV4).toBe(versionBeforeV4);

      webApp.setLabVersion('spa', 'v1');
    }, 30000);
  });

  describe('2. Interactive Action Macros (Playwright + Edge) & Selector Self-Healing', () => {
    it('clicks button[data-action="load-featured"] on /lab/spa and self-heals a broken selector with atomic step persistence', async () => {
      const env = getHeadlessEnvironmentStatus();
      expect(env.ready).toBe(true);
      webApp.setLabVersion('spa', 'v1');

      const healthyBp = buildSpaActionBlueprint(
        baseUrl,
        'button[data-action="load-featured"]',
        [],
      );
      await webApp.store.saveSite(healthyBp, { reason: 'Healthy action macro', source: 'manual' });

      const healthyRes = await executeTool({
        blueprint: healthyBp,
        toolName: 'load_featured_gadgets',
        store: webApp.store,
        allowLocalhost: true,
      });
      expect(healthyRes.ok).toBe(true);
      expect(healthyRes.healed).toBe(false);
      expect(healthyRes.itemCount).toBeGreaterThanOrEqual(3);
      expect(healthyRes.itemCount).toBeLessThan(10);

      const brokenFallbackBp = buildSpaActionBlueprint(
        baseUrl,
        'button[data-action="stale-nonexistent-btn"]',
        ['button.spa-action-btn'],
      );
      await webApp.store.saveSite(brokenFallbackBp, {
        reason: 'Broken action selector with fallback',
        source: 'manual',
      });

      const healedFallback = await executeTool({
        blueprint: brokenFallbackBp,
        toolName: 'load_featured_gadgets',
        store: webApp.store,
        autoHeal: true,
        allowLocalhost: true,
      });
      expect(healedFallback.ok).toBe(true);
      expect(healedFallback.healed).toBe(true);
      expect(healedFallback.itemCount).toBeGreaterThanOrEqual(3);
      expect(healedFallback.itemCount).toBeLessThan(10);

      const persistedFallback = (await webApp.store.getSite(brokenFallbackBp.slug))!;
      expect(persistedFallback.version).toBe(2);
      expect(persistedFallback.tools[0].actionSteps?.[1].selector).toBe('button.spa-action-btn');

      const semanticBp = buildSpaActionBlueprint(
        baseUrl,
        'button[data-action="removed-featured-trigger"]',
        [],
      );
      await webApp.store.saveSite(semanticBp, {
        reason: 'Broken action selector for semantic recovery',
        source: 'manual',
      });

      const healedSemantic = await executeTool({
        blueprint: semanticBp,
        toolName: 'load_featured_gadgets',
        store: webApp.store,
        autoHeal: true,
        allowLocalhost: true,
      });
      expect(healedSemantic.ok).toBe(true);
      expect(healedSemantic.healed).toBe(true);
      expect(healedSemantic.itemCount).toBeGreaterThanOrEqual(3);
      expect(healedSemantic.itemCount).toBeLessThan(10);

      const persistedSemantic = (await webApp.store.getSite(semanticBp.slug))!;
      expect(persistedSemantic.version).toBe(2);
      expect(persistedSemantic.tools[0].actionSteps?.[1].selector).not.toBe(
        'button[data-action="removed-featured-trigger"]',
      );
    }, 60000);

    it('discards the repair of an action tool removed meanwhile', async () => {
      const { store } = webApp;
      const { updateSiteToolAtomic } = store;
      for (const { healPolicy, late } of [
        { healPolicy: 'auto', late: true },
        { healPolicy: 'auto', late: false },
        { healPolicy: 'propose', late: false },
      ] as const) {
        const blueprint = {
          ...buildSpaActionBlueprint(baseUrl, 'button[data-action="stale-nonexistent-btn"]', ['button.spa-action-btn']),
          healPolicy,
          status: 'degraded' as const,
          lastError: 'boom',
        };
        await store.saveSite(blueprint);
        const remove = () => store.mutateSite(blueprint.id, (site) => ({ ...site, tools: [] }), {});
        if (late) {
          store.updateSiteToolAtomic = async (...args) => {
            await remove();
            return updateSiteToolAtomic(...args);
          };
        } else {
          await remove();
        }
        const result = await executeTool({
          blueprint,
          toolName: 'load_featured_gadgets',
          store,
          allowLocalhost: true,
        });
        store.updateSiteToolAtomic = updateSiteToolAtomic;
        expect(result).toMatchObject({ ok: true, healed: false, blueprintVersion: 1 });
        expect(result.healEvent).toBeUndefined();
        expect(await store.getSite(blueprint.id)).toMatchObject({ tools: [], status: 'degraded', lastError: 'boom' });
        expect(await store.listHealEvents({ siteId: blueprint.id })).toEqual([]);
      }
    }, 60000);

    it('keeps what was edited while an action tool is repaired', async () => {
      const { store } = webApp;
      for (const healPolicy of ['auto', 'propose'] as const) {
        const blueprint = {
          ...buildSpaActionBlueprint(baseUrl, 'button[data-action="stale-nonexistent-btn"]', ['button.spa-action-btn']),
          healPolicy,
        };
        await store.saveSite(blueprint);
        await store.mutateSite(
          blueprint.id,
          (site) => ({ ...site, tools: site.tools.map((tool) => ({ ...tool, description: 'Mine' })) }),
          {},
        );
        const { pendingHealEvent } = await executeTool({
          blueprint,
          toolName: 'load_featured_gadgets',
          store,
          allowLocalhost: true,
        });
        if (healPolicy === 'propose') await store.approvePendingHeal(blueprint.id, pendingHealEvent!.id);
        const { version, tools } = (await store.getSite(blueprint.id))!;
        expect(version).toBe(3);
        expect(tools[0].description).toBe('Mine');
        expect(tools[0].actionSteps![1].selector).toBe('button.spa-action-btn');
      }
    }, 60000);

    it('says when an action repair was not queued', async () => {
      const blueprint = {
        ...buildSpaActionBlueprint(baseUrl, 'button[data-action="stale-nonexistent-btn"]', ['button.spa-action-btn']),
        healPolicy: 'propose' as const,
      };
      await webApp.store.saveSite(blueprint);
      const run = (dryRun: boolean) =>
        executeTool({
          blueprint,
          toolName: 'load_featured_gadgets',
          store: webApp.store,
          dryRun,
          allowLocalhost: true,
        });
      expect((await run(true)).error).toBe('Drift detected — repair not saved');
      expect((await run(false)).error).toBe('Drift detected — heal proposal queued for approval');
    }, 60000);
  });

  describe('3. Encrypted Session Vault, RFC 6265 Cookie Scoping, & auth_expired Handling', () => {
    it('encrypts storageState with AES-256-GCM on disk, enforces RFC 6265 scoping, runs /lab/auth tools, and returns auth_expired without mutating blueprints', async () => {
      const vaultDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'web2mcp-vault-test-'));
      try {
        const vault = createSessionVault(vaultDir);
        const authBp = buildAuthBlueprint(baseUrl);
        await webApp.store.saveSite(authBp, { reason: 'Auth lab site', source: 'manual' });

        const storageState: PlaywrightStorageState = {
          cookies: [
            {
              name: 'lab_session',
              value: 'valid-token',
              domain: '127.0.0.1',
              path: '/lab/auth',
              expires: Math.floor(Date.now() / 1000) + 3600,
              httpOnly: true,
              secure: false,
              sameSite: 'Lax',
            },
            {
              name: 'https_only_cookie',
              value: 'secret-https-val',
              domain: '127.0.0.1',
              path: '/lab/auth',
              expires: Math.floor(Date.now() / 1000) + 3600,
              secure: true,
            },
          ],
          origins: [{ origin: baseUrl, localStorage: [{ name: 'theme', value: 'dark' }] }],
        };

        const savedStatus = await vault.saveSession(authBp.id, storageState);
        expect(savedStatus.hasSession).toBe(true);
        expect(savedStatus.cookieCount).toBe(2);

        const encFilePath = path.join(vault.sessionsDir, `${authBp.id}.enc.json`);
        const rawDisk = await fsp.readFile(encFilePath, 'utf8');
        expect(rawDisk).not.toContain('valid-token');
        expect(rawDisk).not.toContain('lab_session');
        expect(rawDisk).not.toContain('secret-https-val');
        const envelope = JSON.parse(rawDisk) as { alg: string; ciphertext: string; iv: string; tag: string };
        expect(envelope.alg).toBe('aes-256-gcm');
        expect(envelope.ciphertext.length).toBeGreaterThan(20);

        expect(await vault.buildCookieHeaderForUrl(authBp.id, `${baseUrl}/lab/auth`)).toBe(
          'lab_session=valid-token',
        );
        expect(await vault.buildCookieHeaderForUrl(authBp.id, `${baseUrl}/lab/auth/api/items`)).toBe(
          'lab_session=valid-token',
        );
        expect(
          await vault.buildCookieHeaderForUrl(authBp.id, `${baseUrl}/lab/shop`),
        ).toBeUndefined();
        expect(
          await vault.buildCookieHeaderForUrl(authBp.id, 'http://evil.example.com/lab/auth'),
        ).toBeUndefined();
        expect(
          await vault.buildCookieHeaderForUrl(authBp.id, `${baseUrl}/lab/auth`),
        ).not.toContain('https_only_cookie');

        const authHtmlOk = await executeTool({
          blueprint: authBp,
          toolName: 'list_protected_html',
          store: webApp.store,
          sessionVault: vault,
          allowLocalhost: true,
        });
        expect(authHtmlOk.ok).toBe(true);
        expect(authHtmlOk.itemCount).toBe(4);
        expect(authHtmlOk.healed).toBe(false);

        const authApiOk = await executeTool({
          blueprint: authBp,
          toolName: 'list_protected_api',
          store: webApp.store,
          sessionVault: vault,
          allowLocalhost: true,
        });
        expect(authApiOk.ok).toBe(true);
        expect(authApiOk.itemCount).toBe(4);
        expect(authApiOk.healed).toBe(false);

        await vault.saveSession(authBp.id, {
          cookies: [
            {
              name: 'lab_session',
              value: 'expired-invalid-token',
              domain: '127.0.0.1',
              path: '/lab/auth',
              expires: Math.floor(Date.now() / 1000) + 3600,
            },
          ],
          origins: [],
        });

        const versionBefore = (await webApp.store.getSite(authBp.slug))!.version;
        const healEventsBefore = (await webApp.store.listHealEvents({ siteId: authBp.id })).length;

        const expiredApi = await executeTool({
          blueprint: (await webApp.store.getSite(authBp.slug))!,
          toolName: 'list_protected_api',
          store: webApp.store,
          sessionVault: vault,
          autoHeal: true,
          allowLocalhost: true,
        });
        expect(expiredApi.ok).toBe(false);
        expect(expiredApi.errorKind).toBe('auth_expired');
        expect(expiredApi.healed).toBe(false);

        const expiredHtml = await executeTool({
          blueprint: (await webApp.store.getSite(authBp.slug))!,
          toolName: 'list_protected_html',
          store: webApp.store,
          sessionVault: vault,
          autoHeal: true,
          allowLocalhost: true,
        });
        expect(expiredHtml.ok).toBe(false);
        expect(expiredHtml.errorKind).toBe('auth_expired');
        expect(expiredHtml.healed).toBe(false);

        expect((await webApp.store.getSite(authBp.slug))!.version).toBe(versionBefore);
        expect((await webApp.store.listHealEvents({ siteId: authBp.id })).length).toBe(
          healEventsBefore,
        );

        const putRes = await fetch(`${baseUrl}/api/sites/${authBp.slug}/session`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(storageState),
        });
        expect(putRes.status).toBe(200);
        const putBody = (await putRes.json()) as { hasSession: boolean; cookieCount: number };
        expect(putBody.hasSession).toBe(true);
        expect(putBody.cookieCount).toBe(2);
        expect(JSON.stringify(putBody)).not.toContain('valid-token');

        const getRes = await fetch(`${baseUrl}/api/sites/${authBp.slug}/session`);
        expect(getRes.status).toBe(200);
        const getText = await getRes.text();
        expect(getText).not.toContain('valid-token');
        expect(JSON.parse(getText).hasSession).toBe(true);

        const delRes = await fetch(`${baseUrl}/api/sites/${authBp.slug}/session`, {
          method: 'DELETE',
        });
        expect(delRes.status).toBe(200);
        const afterDel = (await (
          await fetch(`${baseUrl}/api/sites/${authBp.slug}/session`)
        ).json()) as { hasSession: boolean };
        expect(afterDel.hasSession).toBe(false);
      } finally {
        await fsp.rm(vaultDir, { recursive: true, force: true });
      }
    });
  });

  describe('4. Canary Verifier (HTML & JSON Heals)', () => {
    it('rejects catastrophic item-count collapse and constant-value collapse without mutating blueprint, while passing healthy heals', async () => {
      const now = new Date().toISOString();
      const baseHtmlTool: ToolSpec = {
        id: 'tool_canary_html',
        name: 'list_canary_items',
        description: 'Canary HTML test tool',
        kind: 'collection',
        method: 'GET',
        urlTemplate: 'https://example.com/catalog',
        sourceMode: 'html',
        containerSelector: '.old-card',
        containerFallbackSelectors: ['.new-card'],
        minItems: 1,
        params: [],
        baselineSampleCount: 10,
        fields: [
          {
            name: 'title',
            description: 'Product title',
            strategy: 'css',
            selector: '.old-title',
            fallbackSelectors: ['.new-title'],
            valueType: 'text',
            required: true,
            fingerprint: makeFingerprint(
              'text',
              ['Alpha Jacket', 'Beta Boots', 'Gamma Pack', 'Delta Tent'],
              ['title', 'name'],
            ),
          },
          {
            name: 'price',
            description: 'Product price',
            strategy: 'css',
            selector: '.old-price',
            fallbackSelectors: ['.new-price'],
            valueType: 'price',
            required: true,
            fingerprint: makeFingerprint(
              'price',
              ['$99.00', '$149.00', '$199.00', '$249.00'],
              ['price', 'cost'],
            ),
          },
        ],
      };

      const directCollapse = verifyHealCanary(
        baseHtmlTool,
        baseHtmlTool,
        [{ title: 'Only One', price: '$10.00' }],
        { valid: true, failureKind: 'none', itemCount: 1, requiredCoverage: 1, typeAccuracy: 1, issues: [] },
        0.85,
      );
      expect(directCollapse.passed).toBe(false);
      expect(directCollapse.notes.some((n) => n.toLowerCase().includes('collapse'))).toBe(true);

      const directConstant = verifyHealCanary(
        baseHtmlTool,
        baseHtmlTool,
        [
          { title: 'Buy Now', price: '$10.00' },
          { title: 'Buy Now', price: '$20.00' },
          { title: 'Buy Now', price: '$30.00' },
          { title: 'Buy Now', price: '$40.00' },
        ],
        { valid: true, failureKind: 'none', itemCount: 4, requiredCoverage: 1, typeAccuracy: 1, issues: [] },
        0.95,
      );
      expect(directConstant.passed).toBe(false);
      expect(directConstant.notes.some((n) => n.toLowerCase().includes('constant-value'))).toBe(true);

      const htmlBp: SiteBlueprint = {
        id: 'site_canary_html',
        slug: 'canary-html',
        name: 'Canary HTML Site',
        url: 'https://example.com/catalog',
        origin: 'https://example.com',
        description: 'Canary HTML test',
        status: 'healthy',
        version: 1,
        tools: [baseHtmlTool],
        createdAt: now,
        updatedAt: now,
      };
      await webApp.store.saveSite(htmlBp, { reason: 'Init canary html', source: 'manual' });

      const collapsedHtml = `<!doctype html><html><body><div class="new-card"><h2 class="new-title">Lone Item</h2><span class="new-price">$19.99</span></div></body></html>`;
      const htmlCollapseHeal = await healToolOnHtml({
        blueprint: htmlBp,
        tool: baseHtmlTool,
        html: collapsedHtml,
        url: htmlBp.url,
        triggerReason: 'Test item collapse',
        store: webApp.store,
      });
      expect(htmlCollapseHeal.healed).toBe(false);
      expect(htmlCollapseHeal.healEvent.status).toBe('failed');
      expect(htmlCollapseHeal.healEvent.canaryPassed).toBe(false);
      expect((await webApp.store.getSite('canary-html'))!.version).toBe(1);

      const constantHtml = `<!doctype html><html><body>
        <div class="new-card"><h2 class="new-title">Buy Now</h2><span class="new-price">$19.99</span></div>
        <div class="new-card"><h2 class="new-title">Buy Now</h2><span class="new-price">$29.99</span></div>
        <div class="new-card"><h2 class="new-title">Buy Now</h2><span class="new-price">$39.99</span></div>
        <div class="new-card"><h2 class="new-title">Buy Now</h2><span class="new-price">$49.99</span></div>
      </body></html>`;
      const htmlConstantHeal = await healToolOnHtml({
        blueprint: htmlBp,
        tool: baseHtmlTool,
        html: constantHtml,
        url: htmlBp.url,
        triggerReason: 'Test constant collapse',
        store: webApp.store,
      });
      expect(htmlConstantHeal.healed).toBe(false);
      expect(htmlConstantHeal.healEvent.canaryPassed).toBe(false);
      expect((await webApp.store.getSite('canary-html'))!.version).toBe(1);

      const healthyHtml = `<!doctype html><html><body>
        <div class="new-card"><h2 class="new-title">Alpha Jacket</h2><span class="new-price">$99.00</span></div>
        <div class="new-card"><h2 class="new-title">Beta Boots</h2><span class="new-price">$149.00</span></div>
        <div class="new-card"><h2 class="new-title">Gamma Pack</h2><span class="new-price">$199.00</span></div>
        <div class="new-card"><h2 class="new-title">Delta Tent</h2><span class="new-price">$249.00</span></div>
      </body></html>`;
      const htmlHealthyHeal = await healToolOnHtml({
        blueprint: htmlBp,
        tool: baseHtmlTool,
        html: healthyHtml,
        url: htmlBp.url,
        triggerReason: 'Test healthy HTML heal',
        store: webApp.store,
      });
      expect(htmlHealthyHeal.healed).toBe(true);
      expect(htmlHealthyHeal.healEvent.canaryPassed).toBe(true);
      expect((htmlHealthyHeal.healEvent.canaryNotes ?? []).length).toBeGreaterThan(0);
      expect((await webApp.store.getSite('canary-html'))!.version).toBe(2);

      const baseJsonTool: ToolSpec = {
        id: 'tool_canary_json',
        name: 'fetch_canary_json',
        description: 'Canary JSON test tool',
        kind: 'collection',
        method: 'GET',
        urlTemplate: 'https://example.com/api/items',
        sourceMode: 'json_api',
        itemsJsonPath: 'items',
        minItems: 1,
        params: [],
        baselineSampleCount: 10,
        fields: [
          {
            name: 'title',
            description: 'Title',
            strategy: 'json_api',
            selector: 'title',
            jsonPath: 'title',
            fallbackSelectors: ['headline'],
            valueType: 'text',
            required: true,
            fingerprint: makeFingerprint(
              'text',
              ['Item One', 'Item Two', 'Item Three', 'Item Four'],
              ['title', 'headline'],
            ),
          },
          {
            name: 'price',
            description: 'Price',
            strategy: 'json_api',
            selector: 'price',
            jsonPath: 'price',
            fallbackSelectors: ['unit_price'],
            valueType: 'number',
            required: true,
            fingerprint: makeFingerprint('number', ['10', '20', '30', '40'], ['price', 'cost']),
          },
        ],
      };

      const jsonBp: SiteBlueprint = {
        id: 'site_canary_json',
        slug: 'canary-json',
        name: 'Canary JSON Site',
        url: 'https://example.com/api/items',
        origin: 'https://example.com',
        description: 'Canary JSON test',
        status: 'healthy',
        version: 1,
        tools: [baseJsonTool],
        createdAt: now,
        updatedAt: now,
      };
      await webApp.store.saveSite(jsonBp, { reason: 'Init canary json', source: 'manual' });

      const jsonCollapseHeal = await healToolOnJson({
        blueprint: jsonBp,
        tool: baseJsonTool,
        jsonPayload: { records: [{ headline: 'Single Item', unit_price: 99 }] },
        url: jsonBp.url,
        triggerReason: 'Test JSON item collapse',
        store: webApp.store,
      });
      expect(jsonCollapseHeal.healed).toBe(false);
      expect(jsonCollapseHeal.healEvent.canaryPassed).toBe(false);
      expect((await webApp.store.getSite('canary-json'))!.version).toBe(1);

      const jsonConstantHeal = await healToolOnJson({
        blueprint: jsonBp,
        tool: baseJsonTool,
        jsonPayload: {
          records: [
            { headline: 'Static Label', unit_price: 10 },
            { headline: 'Static Label', unit_price: 20 },
            { headline: 'Static Label', unit_price: 30 },
            { headline: 'Static Label', unit_price: 40 },
          ],
        },
        url: jsonBp.url,
        triggerReason: 'Test JSON constant collapse',
        store: webApp.store,
      });
      expect(jsonConstantHeal.healed).toBe(false);
      expect(jsonConstantHeal.healEvent.canaryPassed).toBe(false);
      expect((await webApp.store.getSite('canary-json'))!.version).toBe(1);

      const jsonHealthyHeal = await healToolOnJson({
        blueprint: jsonBp,
        tool: baseJsonTool,
        jsonPayload: {
          records: [
            { headline: 'Item Alpha', unit_price: 10 },
            { headline: 'Item Beta', unit_price: 20 },
            { headline: 'Item Gamma', unit_price: 30 },
            { headline: 'Item Delta', unit_price: 40 },
          ],
        },
        url: jsonBp.url,
        triggerReason: 'Test healthy JSON heal',
        store: webApp.store,
      });
      expect(jsonHealthyHeal.healed).toBe(true);
      expect(jsonHealthyHeal.healEvent.canaryPassed).toBe(true);
      expect((await webApp.store.getSite('canary-json'))!.version).toBe(2);
    });
  });

  describe('5. SSRF-Guarded HMAC Webhooks & Watchdog Notifications', () => {
    it('computes valid HMAC-SHA256 signatures, blocks SSRF metadata URLs, preserves masked secrets via /api/settings, and fires on heal/failure/auth_expired', async () => {
      receivedWebhooks.length = 0;
      const secret = 'super-secret-hmac-key-2026';

      const ssrfBlocked = await sendDriftWebhook(
        { enabled: true, url: 'http://169.254.169.254/latest/meta-data/', secret },
        { event: 'test', timestamp: new Date().toISOString() },
        { allowLocalhost: false },
      );
      expect(ssrfBlocked.ok).toBe(false);
      expect(ssrfBlocked.error).toMatch(/private|blocked|metadata|unsafe|loopback|link-local/i);

      const localhostBlocked = await sendDriftWebhook(
        { enabled: true, url: webhookUrl, secret },
        { event: 'test', timestamp: new Date().toISOString() },
        { allowLocalhost: false },
      );
      expect(localhostBlocked.ok).toBe(false);

      const directSend = await sendDriftWebhook(
        { enabled: true, url: webhookUrl, secret },
        { event: 'test', timestamp: new Date().toISOString(), message: 'direct hmac verify' },
        { allowLocalhost: true },
      );
      expect(directSend.ok).toBe(true);
      expect(receivedWebhooks.length).toBe(1);
      const expectedSig = `sha256=${crypto.createHmac('sha256', secret).update(receivedWebhooks[0].rawBody).digest('hex')}`;
      expect(receivedWebhooks[0].headers['x-web2mcp-signature']).toBe(expectedSig);

      const putSettingsRes = await fetch(`${baseUrl}/api/settings`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          webhook: {
            enabled: true,
            url: webhookUrl,
            secret,
            notifyOnHeal: true,
            notifyOnFailure: true,
            notifyOnAuthExpired: true,
          },
        }),
      });
      expect(putSettingsRes.status).toBe(200);
      const settingsAfterSave = (await putSettingsRes.json()) as {
        webhook?: { enabled: boolean; url?: string; hasSecret: boolean; secretMasked?: string };
      };
      expect(settingsAfterSave.webhook?.enabled).toBe(true);
      expect(settingsAfterSave.webhook?.hasSecret).toBe(true);
      expect(settingsAfterSave.webhook?.secretMasked).toBeTruthy();
      expect(JSON.stringify(settingsAfterSave)).not.toContain(secret);

      const preserveRes = await fetch(`${baseUrl}/api/settings`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          webhook: {
            enabled: true,
            url: webhookUrl,
            secret: settingsAfterSave.webhook?.secretMasked,
          },
        }),
      });
      expect(preserveRes.status).toBe(200);
      const storedAfterPreserve = await webApp.store.getSettings();
      expect(storedAfterPreserve.webhook?.secret).toBe(secret);

      receivedWebhooks.length = 0;
      const testPingRes = await fetch(`${baseUrl}/api/settings/webhook/test`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(testPingRes.status).toBe(200);
      const testPingBody = (await testPingRes.json()) as { ok: boolean; statusCode?: number };
      expect(testPingBody.ok).toBe(true);
      expect(testPingBody.statusCode).toBe(200);
      expect(receivedWebhooks.length).toBe(1);
      expect(receivedWebhooks[0].body.event).toBe('test');
      const pingSig = `sha256=${crypto.createHmac('sha256', secret).update(receivedWebhooks[0].rawBody).digest('hex')}`;
      expect(receivedWebhooks[0].headers['x-web2mcp-signature']).toBe(pingSig);

      const authBp = buildAuthBlueprint(baseUrl);
      const authExpiredSlug = `wh-auth-${crypto.randomUUID().slice(0, 6)}`;
      const whAuthBp: SiteBlueprint = { ...authBp, id: `site_${authExpiredSlug}`, slug: authExpiredSlug };
      await webApp.store.saveSite(whAuthBp, { reason: 'Webhook auth test', source: 'manual' });

      receivedWebhooks.length = 0;
      await webApp.watchdog.checkSite(whAuthBp);
      expect(receivedWebhooks.some((w) => w.body.event === 'auth_expired')).toBe(true);

      const shopDiscover = await fetch(`${baseUrl}/api/sites/discover`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: `${baseUrl}/lab/shop`, slug: 'wh-shop', allowLocalhost: true }),
      });
      expect(shopDiscover.status).toBe(201);
      webApp.setLabVersion('shop', 'v2');
      receivedWebhooks.length = 0;
      const shopSite = (await webApp.store.getSite('wh-shop'))!;
      const healCheck = await webApp.watchdog.checkSite(shopSite);
      expect(healCheck.healedAny).toBe(true);
      expect(receivedWebhooks.some((w) => w.body.event === 'healed')).toBe(true);

      webApp.setLabVersion('shop', 'v4');
      receivedWebhooks.length = 0;
      const shopSiteV4 = (await webApp.store.getSite('wh-shop'))!;
      const failCheck = await webApp.watchdog.checkSite(shopSiteV4);
      expect(['degraded', 'broken']).toContain(failCheck.status);
      const failureHook = receivedWebhooks.find((w) => w.body.event === 'failure');
      expect(failureHook).toBeDefined();
      const failureSig = `sha256=${crypto.createHmac('sha256', secret).update(failureHook!.rawBody).digest('hex')}`;
      expect(failureHook!.headers['x-web2mcp-signature']).toBe(failureSig);

      webApp.setLabVersion('shop', 'v1');
      await fetch(`${baseUrl}/api/settings`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ webhook: { enabled: false, url: '', secret: '' } }),
      });
      const cleared = await webApp.store.getSettings();
      expect(cleared.webhook?.secret).toBeUndefined();
    }, 30000);
  });

  describe('6. Live MCP Resource Notifications', () => {
    it('dispatches sendResourceUpdated for spec, health, and heal-log without crashing on closed transports', async () => {
      const hub = createMcpNotificationHub();
      const now = new Date().toISOString();
      const dummyBp: SiteBlueprint = {
        id: 'site_mcp_notify',
        slug: 'notify-demo',
        name: 'Notify Demo',
        url: `${baseUrl}/lab/shop`,
        origin: baseUrl,
        description: 'Notification hub test site',
        status: 'healthy',
        version: 1,
        tools: [],
        createdAt: now,
        updatedAt: now,
      };

      const healthyServer = createSiteMcpServer(dummyBp, {
        store: webApp.store,
        executeToolFn: vi.fn(),
      });
      const closedServer = createSiteMcpServer(dummyBp, {
        store: webApp.store,
        executeToolFn: vi.fn(),
      });

      const notifiedUris: string[] = [];
      const healthySpy = vi
        .spyOn(healthyServer.server, 'sendResourceUpdated')
        .mockImplementation(async (params: { uri: string }) => {
          notifiedUris.push(params.uri);
        });
      const closedSpy = vi
        .spyOn(closedServer.server, 'sendResourceUpdated')
        .mockRejectedValue(new Error('Transport closed'));

      hub.register('notify-demo', healthyServer);
      hub.register('notify-demo', closedServer);
      expect(hub.getConnectedCount('notify-demo')).toBe(2);

      await expect(hub.notifySiteUpdated('notify-demo')).resolves.toBeUndefined();

      expect(healthySpy).toHaveBeenCalledTimes(4);
      expect(closedSpy).toHaveBeenCalledTimes(4);
      expect(notifiedUris).toEqual([
        'site://notify-demo/spec',
        'site://notify-demo/health',
        'site://notify-demo/heal-log',
        'site://notify-demo/sdk.d.ts',
      ]);

      hub.unregister('notify-demo', healthyServer);
      hub.unregister('notify-demo', closedServer);
      expect(hub.getConnectedCount('notify-demo')).toBe(0);
    });
  });
});
