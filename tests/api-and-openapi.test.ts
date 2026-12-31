import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SiteBlueprint, ToolSpec } from '../src/shared/types.js';
import { createApp, type Web2McpApp } from '../src/server/app.js';
import { generateOpenApiSpec } from '../src/server/openapi/generator.js';
import { createBlueprintStore } from '../src/server/store/blueprintStore.js';

describe('REST API, OpenAPI 3.1, Settings & Custom Tools', () => {
  let tmpDir: string;
  let webApp: Web2McpApp;
  let server: http.Server;
  let baseUrl = '';

  beforeAll(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'web2mcp-api-test-'));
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
  });

  afterAll(async () => {
    await webApp.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it('serves /health with headless status, /api/runtime/status, rejects malformed JSON cleanly, and blocks SSRF URLs on discovery', async () => {
    const healthRes = await fetch(`${baseUrl}/health`);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as {
      ok: boolean;
      service: string;
      headless: {
        ready: boolean;
        playwrightAvailable: boolean;
        playwrightVersion?: string;
        browserAvailable: boolean;
        browserName?: string;
        browserPath?: string;
      };
    };
    expect(health.ok).toBe(true);
    expect(health.service).toBe('web2mcp');
    expect(health.headless.ready).toBe(true);
    expect(health.headless.playwrightAvailable).toBe(true);
    expect(typeof health.headless.playwrightVersion).toBe('string');
    expect(health.headless.browserAvailable).toBe(true);
    expect(typeof health.headless.browserName).toBe('string');

    const runtimeRes = await fetch(`${baseUrl}/api/runtime/status`);
    expect(runtimeRes.status).toBe(200);
    const runtime = (await runtimeRes.json()) as {
      ready: boolean;
      playwrightAvailable: boolean;
      playwrightVersion?: string;
      browserAvailable: boolean;
      browserName?: string;
      browserPath?: string;
    };
    expect(runtime.ready).toBe(true);
    expect(runtime.playwrightAvailable).toBe(true);
    expect(runtime.playwrightVersion?.length).toBeGreaterThan(0);
    expect(runtime.browserAvailable).toBe(true);
    expect(runtime.browserName?.length).toBeGreaterThan(0);
    expect(runtime.browserPath?.length).toBeGreaterThan(0);

    const badJson = await fetch(`${baseUrl}/api/sites/discover`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not-valid-json',
    });
    expect(badJson.status).toBe(400);

    const ssrfRes = await fetch(`${baseUrl}/api/sites/discover`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'http://169.254.169.254/latest/meta-data/' }),
    });
    expect(ssrfRes.status).toBe(403);

    const fileProto = await fetch(`${baseUrl}/api/sites/discover`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'file:///etc/passwd' }),
    });
    expect([400, 403]).toContain(fileProto.status);
  });

  it('supports discovery, site CRUD, custom tool CRUD, OpenAPI 3.1, MCP configs, and /api/v1 alias', async () => {
    const discoverRes = await fetch(`${baseUrl}/api/sites/discover`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        url: `${baseUrl}/lab/shop`,
        name: 'API Shop',
        slug: 'api-shop',
        allowLocalhost: true,
      }),
    });
    expect(discoverRes.status).toBe(201);
    const { site } = (await discoverRes.json()) as { site: { slug: string; version: number; tools: ToolSpec[] } };
    expect(site.slug).toBe('api-shop');
    expect(site.version).toBe(1);
    expect(site.tools.length).toBeGreaterThanOrEqual(2);

    const listRes = await fetch(`${baseUrl}/api/sites`);
    const listed = (await listRes.json()) as { sites: Array<{ slug: string }> };
    expect(listed.sites.some((s) => s.slug === 'api-shop')).toBe(true);

    const patchRes = await fetch(`${baseUrl}/api/sites/api-shop`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ description: 'Updated shop description' }),
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as { site: { version: number; description: string } };
    expect(patched.site.version).toBe(2);
    expect(patched.site.description).toBe('Updated shop description');

    const customTool: ToolSpec = {
      id: 'tool_custom_badge',
      name: 'get_lab_badge',
      description: 'Reads the Drift Lab version badge',
      kind: 'detail',
      method: 'GET',
      urlTemplate: `${baseUrl}/lab/shop`,
      params: [],
      fields: [
        {
          name: 'badge',
          description: 'Lab badge text',
          strategy: 'css',
          selector: '.lab-badge',
          fallbackSelectors: ['span.lab-badge'],
          valueType: 'text',
          required: true,
          fingerprint: {
            valueType: 'text',
            lengthMin: 5,
            lengthMax: 30,
            lengthAvg: 14,
            semanticTokens: ['badge', 'version'],
            preferredTags: ['span'],
            attributeHints: [],
            structuralDepth: 2,
            sampleValues: ['Drift Lab · v1'],
          },
        },
      ],
    };

    const addToolRes = await fetch(`${baseUrl}/api/sites/api-shop/tools`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tool: customTool, reason: 'Add custom badge reader' }),
    });
    expect(addToolRes.status).toBe(201);

    const invokeV1 = await fetch(`${baseUrl}/api/v1/api-shop/get_lab_badge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(invokeV1.status).toBe(200);
    const v1Data = (await invokeV1.json()) as { ok: boolean; data: { badge: string } };
    expect(v1Data.ok).toBe(true);
    expect(v1Data.data.badge).toContain('v1');

    const invokePost = await fetch(`${baseUrl}/api/v1/api-shop/list_products`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ limit: 3 }),
    });
    expect(invokePost.status).toBe(200);
    const postData = (await invokePost.json()) as { ok: boolean; itemCount: number };
    expect(postData.ok).toBe(true);
    expect(postData.itemCount).toBe(3);

    const openapiRes = await fetch(`${baseUrl}/api/sites/api-shop/openapi.json`);
    expect(openapiRes.status).toBe(200);
    const openapi = (await openapiRes.json()) as {
      openapi: string;
      info: { title: string; version: string };
      paths: Record<string, { get?: unknown; post?: unknown }>;
      components: { schemas: Record<string, unknown> };
    };
    expect(openapi.openapi).toBe('3.1.0');
    expect(openapi.paths['/api/v1/api-shop/list_products']).toBeDefined();
    expect(openapi.paths['/api/v1/api-shop/get_lab_badge']?.get).toBeUndefined();
    expect(openapi.paths['/api/v1/api-shop/get_lab_badge']?.post).toBeDefined();
    expect(openapi.components.schemas.ExecutionEnvelope).toBeDefined();
    expect(openapi.components.schemas.HealEvent).toBeDefined();
    expect(openapi.components.schemas.ValidationResult).toBeDefined();

    const mcpConfigRes = await fetch(`${baseUrl}/api/sites/api-shop/mcp-config`);
    expect(mcpConfigRes.status).toBe(200);
    const mcpConfig = (await mcpConfigRes.json()) as {
      slug: string;
      streamableHttpUrl: string;
      stdioCommand: { command: string; args: string[] };
      claudeDesktop: { mcpServers: Record<string, unknown> };
      cursor: { mcpServers: Record<string, unknown> };
      antigravity: { mcpServers: Record<string, unknown> };
    };
    expect(mcpConfig.slug).toBe('api-shop');
    expect(mcpConfig.streamableHttpUrl).toContain('/mcp/api-shop');
    expect(mcpConfig.stdioCommand.args).toContain('--data-dir');
    expect(mcpConfig.stdioCommand.args).toContain(path.resolve(tmpDir));
    const scriptArg = mcpConfig.stdioCommand.args.find((a) => a.endsWith('index.js') || a.endsWith('index.ts'));
    expect(scriptArg).toBeDefined();
    expect(path.isAbsolute(scriptArg!)).toBe(true);
    expect(mcpConfig.claudeDesktop.mcpServers['web2mcp-api-shop']).toBeDefined();
    expect(mcpConfig.cursor.mcpServers['web2mcp-api-shop']).toBeDefined();
    expect(mcpConfig.antigravity.mcpServers['web2mcp-api-shop']).toBeDefined();

    const delToolRes = await fetch(`${baseUrl}/api/sites/api-shop/tools/get_lab_badge`, {
      method: 'DELETE',
    });
    expect(delToolRes.status).toBe(200);

    const revsRes = await fetch(`${baseUrl}/api/sites/api-shop/revisions`);
    const { revisions } = (await revsRes.json()) as { revisions: Array<{ version: number }> };
    expect(revisions.length).toBeGreaterThanOrEqual(4);

    const rollbackRes = await fetch(`${baseUrl}/api/sites/api-shop/revisions/1/rollback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'Restore v1' }),
    });
    expect(rollbackRes.status).toBe(200);
    const rolled = (await rollbackRes.json()) as { site: { version: number }; revision: { source: string } };
    expect(rolled.revision.source).toBe('rollback');
    expect(rolled.site.version).toBe(revisions.length + 1);

    const delSiteRes = await fetch(`${baseUrl}/api/sites/api-shop`, { method: 'DELETE' });
    expect(delSiteRes.status).toBe(200);
    const afterDel = await fetch(`${baseUrl}/api/sites/api-shop`);
    expect(afterDel.status).toBe(404);
  });

  it('describes that a tool which changes the site answers with a request', () => {
    const tools = [
      { name: 'list_notes', kind: 'action', effect: 'reads' },
      { name: 'add_note', kind: 'action' },
    ].map((tool) => ({ params: [], fields: [], ...tool }));
    const { paths, components } = generateOpenApiSpec({ slug: 'notes', tools } as unknown as SiteBlueprint);
    const operation = (name: string) =>
      paths[`/api/v1/notes/${name}`].post as { 'x-web2mcp-effect': string; responses: Record<string, unknown> };

    const changing = operation('add_note');
    expect(changing['x-web2mcp-effect']).toBe('changes');
    expect(Object.keys(changing.responses)).toEqual(['202', '404', '405', '415']);
    expect(changing.responses['202']).toMatchObject({
      content: { 'application/json': { schema: { $ref: '#/components/schemas/RequestAnswer' } } },
    });
    expect(components.schemas.RequestAnswer).toMatchObject({ required: ['request', 'message', 'statusUrl'] });

    const reading = operation('list_notes');
    expect(reading['x-web2mcp-effect']).toBe('reads');
    expect(Object.keys(reading.responses)).toEqual(['200', '404', '405', '415', '502']);
  });

  it('does not mention requests for a site whose tools only read', () => {
    const tools = [{ name: 'list_notes', kind: 'collection', params: [], fields: [] }];
    const document = JSON.stringify(generateOpenApiSpec({ slug: 'notes', tools } as unknown as SiteBlueprint));
    expect(document).toContain('list_notes');
    expect(document).not.toMatch(/x-web2mcp-effect|RequestAnswer/);
  });

  it('leaves respecting robots.txt off until the user switches it on', async () => {
    const settings = async (init?: RequestInit) =>
      (await fetch(`${baseUrl}/api/settings`, { headers: { 'content-type': 'application/json' }, ...init })).json();
    const put = (body: object) => settings({ method: 'PUT', body: JSON.stringify(body) });
    expect((await settings()).respectRobots).toBeUndefined();
    expect((await put({ respectRobots: true })).respectRobots).toBe(true);
    expect((await put({ maxRetries: 2 })).respectRobots).toBe(true);
    expect((await put({ respectRobots: false })).respectRobots).toBe(false);
  });

  it('masks settings API keys, preserves real keys when masked placeholders are posted, and allows clearing', async () => {
    const put1 = await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        llm: {
          provider: 'gemini',
          enabled: true,
          model: 'gemini-2.5-flash',
          apiKey: 'AIzaSySecretKey123456',
        },
        watchdogIntervalSeconds: 30,
      }),
    });
    expect(put1.status).toBe(200);
    const s1 = (await put1.json()) as { llm: { hasApiKey: boolean; apiKeyMasked?: string; apiKey?: string } };
    expect(s1.llm.hasApiKey).toBe(true);
    expect(s1.llm.apiKeyMasked).toBe('AIz***456');
    expect(s1.llm.apiKey).toBeUndefined();
    expect(JSON.stringify(s1)).not.toContain('AIzaSySecretKey123456');

    const put2 = await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        llm: {
          model: 'gemini-2.5-pro',
          apiKey: 'AIz***456',
        },
      }),
    });
    expect(put2.status).toBe(200);
    const rawSettings = await webApp.store.getSettings();
    expect(rawSettings.llm.apiKey).toBe('AIzaSySecretKey123456');
    expect(rawSettings.llm.model).toBe('gemini-2.5-pro');

    const put3 = await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ llm: { apiKey: '' } }),
    });
    expect(put3.status).toBe(200);
    const s3 = (await put3.json()) as { llm: { hasApiKey: boolean } };
    expect(s3.llm.hasApiKey).toBe(false);
    expect((await webApp.store.getSettings()).llm.apiKey).toBeUndefined();
  });

  it('serves Drift Lab state/preview endpoints (shop, jobs, spa) and Watchdog status/run endpoints', async () => {
    const stateRes = await fetch(`${baseUrl}/api/lab/state`);
    expect(stateRes.status).toBe(200);
    const state = (await stateRes.json()) as {
      shop: { activeVersion: string };
      jobs: { activeVersion: string };
      spa: { activeVersion: string };
    };
    expect(state.shop.activeVersion).toBe('v1');
    expect(state.jobs.activeVersion).toBe('v1');
    expect(state.spa.activeVersion).toBe('v1');

    const previewRes = await fetch(`${baseUrl}/api/lab/preview/shop/v3`);
    expect(previewRes.status).toBe(200);
    const html = await previewRes.text();
    expect(html).toContain('catalog-table');

    const spaPreviewRes = await fetch(`${baseUrl}/api/lab/preview/spa/v1`);
    expect(spaPreviewRes.status).toBe(200);
    const spaHtml = await spaPreviewRes.text();
    expect(spaHtml).toContain('spa-root');

    const wdStatusRes = await fetch(`${baseUrl}/api/watchdog/status`);
    expect(wdStatusRes.status).toBe(200);
    const wdStatus = (await wdStatusRes.json()) as { enabled: boolean; intervalSeconds: number };
    expect(typeof wdStatus.intervalSeconds).toBe('number');
  });

  it('propagates dryRun: true on /invoke without mutating blueprint version, status, revisions, or heal events', async () => {
    webApp.setLabVersion('shop', 'v1');
    const discRes = await fetch(`${baseUrl}/api/sites/discover`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        url: `${baseUrl}/lab/shop`,
        slug: 'dryrun-shop',
        allowLocalhost: true,
      }),
    });
    expect(discRes.status).toBe(201);
    const { site } = (await discRes.json()) as { site: { id: string; version: number; status: string } };
    expect(site.version).toBe(1);
    expect(site.status).toBe('healthy');

    webApp.setLabVersion('shop', 'v2');
    const dryV2 = await fetch(`${baseUrl}/api/sites/dryrun-shop/tools/list_products/invoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ params: {}, dryRun: true }),
    });
    expect(dryV2.status).toBe(200);
    const dryV2Body = (await dryV2.json()) as { ok: boolean; healed: boolean; itemCount: number };
    expect(dryV2Body.ok).toBe(true);
    expect(dryV2Body.healed).toBe(true);
    expect(dryV2Body.itemCount).toBe(10);

    const afterV2 = await webApp.store.getSite('dryrun-shop');
    expect(afterV2?.version).toBe(1);
    expect(afterV2?.status).toBe('healthy');
    expect(await webApp.store.listRevisions(site.id)).toHaveLength(1);
    expect(await webApp.store.listHealEvents({ siteId: site.id })).toHaveLength(0);

    webApp.setLabVersion('shop', 'v4');
    const dryV4 = await fetch(`${baseUrl}/api/sites/dryrun-shop/tools/list_products/invoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ params: {}, dryRun: true }),
    });
    expect(dryV4.status).toBe(502);
    const dryV4Body = (await dryV4.json()) as { ok: boolean };
    expect(dryV4Body.ok).toBe(false);

    const afterV4 = await webApp.store.getSite('dryrun-shop');
    expect(afterV4?.version).toBe(1);
    expect(afterV4?.status).toBe('healthy');
    expect(afterV4?.lastError).toBeUndefined();
    expect(await webApp.store.listRevisions(site.id)).toHaveLength(1);
    expect(await webApp.store.listHealEvents({ siteId: site.id })).toHaveLength(0);
    webApp.setLabVersion('shop', 'v1');
  });
});
