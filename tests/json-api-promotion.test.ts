import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ExecutionResult, SiteBlueprint, ToolSpec } from '../src/shared/types.js';
import { createApp, type UnlatchApp } from '../src/server/app.js';
import { discoverSite } from '../src/server/discovery/discoverSite.js';
import {
  closeHeadlessBrowser,
  getHeadlessEnvironmentStatus,
  UnsafeUrlError,
} from '../src/server/discovery/fetcher.js';
import { executeTool } from '../src/server/healing/healingEngine.js';
import { LAB_GADGETS } from '../src/server/lab/driftLabRouter.js';
import { createBlueprintStore } from '../src/server/store/blueprintStore.js';

function parseMcpPayload(result: { content: Array<{ type: string; text?: string }>; isError?: boolean }) {
  const firstText = result.content.find((c) => c.type === 'text' && typeof c.text === 'string');
  expect(firstText?.text).toBeDefined();
  return JSON.parse(firstText!.text!) as {
    ok: boolean;
    healed: boolean;
    sourceMode?: string;
    blueprintVersion: number;
    itemCount: number;
    url?: string;
    data: Array<Record<string, unknown>>;
    error?: string;
    healEvent?: {
      winningTier?: number;
      status: string;
      diffs: Array<{ target: string; fieldName?: string; before: string; after: string }>;
      attempts: Array<{ tier: number; strategyName: string; succeeded: boolean }>;
    };
  };
}

describe('V2 Direct JSON API Promotion, Multi-Tier JSON Self-Healing & MCP Streamable HTTP', () => {
  let tmpDir: string;
  let webApp: UnlatchApp;
  let server: http.Server;
  let baseUrl = '';

  beforeAll(async () => {
    const env = getHeadlessEnvironmentStatus();
    expect(env.ready).toBe(true);

    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'unlatch-json-api-test-'));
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
  }, 30000);

  afterAll(async () => {
    webApp.setLabVersion('spa', 'v1');
    await webApp.close();
    await closeHeadlessBrowser();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }, 20000);

  it('auto-promotes /lab/spa JSON API and self-heals across v1 -> v2 (Tier 2 JSON) -> v3 (Tier 2.5 Rediscovery) -> v4 (honest failure)', async () => {
    webApp.setLabVersion('spa', 'v1');

    const discovered = await discoverSite({
      url: `${baseUrl}/lab/spa`,
      name: 'Direct API SPA Lab',
      slug: 'direct-api-spa',
      allowLocalhost: true,
    });
    const saved = await webApp.store.saveSite(discovered);

    const capturedCatalog = saved.capturedApis?.find((ep) => ep.url.includes('/lab/spa/api/catalog'));
    expect(capturedCatalog).toBeDefined();
    expect(capturedCatalog?.directHttpVerified).toBe(true);
    expect(capturedCatalog?.directHttpStatus).toBe(200);
    expect(capturedCatalog?.itemsJsonPath).toBe('items');
    expect(capturedCatalog?.sampleItems?.length).toBeGreaterThan(0);

    const domTool = saved.tools.find((t) => t.kind === 'collection' && t.sourceMode !== 'json_api');
    expect(domTool).toBeDefined();

    const apiTool = saved.tools.find((t) => t.sourceMode === 'json_api');
    expect(apiTool).toBeDefined();
    expect(apiTool?.urlTemplate).toContain('/lab/spa/api/catalog');
    expect(apiTool?.itemsJsonPath).toBe('items');

    const v1Res = (await executeTool({
      blueprint: saved,
      toolName: apiTool!.name,
      store: webApp.store,
      allowLocalhost: true,
    })) as ExecutionResult<Array<Record<string, unknown>>>;
    expect(v1Res.ok).toBe(true);
    expect(v1Res.healed).toBe(false);
    expect(v1Res.sourceMode).toBe('json_api');
    expect(v1Res.statusCode).toBe(200);
    expect(v1Res.blueprintVersion).toBe(1);
    expect(v1Res.itemCount).toBe(LAB_GADGETS.length);
    expect(v1Res.capturedApis).toBeUndefined();
    expect(v1Res.data.map((r) => String(r.title ?? ''))).toContain(LAB_GADGETS[0].title);

    webApp.setLabVersion('spa', 'v2');

    const v2Skip = await executeTool({
      blueprint: saved,
      toolName: apiTool!.name,
      store: webApp.store,
      skipHealing: true,
      allowLocalhost: true,
    });
    expect(v2Skip.ok).toBe(false);
    expect(v2Skip.healed).toBe(false);
    expect(v2Skip.sourceMode).toBe('json_api');
    expect(v2Skip.blueprintVersion).toBe(1);

    const v2Heal = (await executeTool({
      blueprint: saved,
      toolName: apiTool!.name,
      store: webApp.store,
      allowLocalhost: true,
    })) as ExecutionResult<Array<Record<string, unknown>>>;
    expect(v2Heal.ok).toBe(true);
    expect(v2Heal.healed).toBe(true);
    expect(v2Heal.sourceMode).toBe('json_api');
    expect(v2Heal.blueprintVersion).toBe(2);
    expect(v2Heal.itemCount).toBe(LAB_GADGETS.length);
    expect(v2Heal.healEvent?.winningTier).toBe(2);
    expect(
      v2Heal.healEvent?.attempts.some(
        (a) => a.strategyName === 'deterministic_json_schema_remapper' && a.succeeded,
      ),
    ).toBe(true);
    expect(v2Heal.data.map((r) => String(r.title ?? ''))).toContain(LAB_GADGETS[0].title);

    const afterV2 = (await webApp.store.getSite('direct-api-spa'))!;
    const v2Tool = afterV2.tools.find((t) => t.name === apiTool!.name)!;
    expect(v2Tool.itemsJsonPath).toBe('payload.records');
    expect(v2Tool.fields.find((f) => f.name === 'title')?.jsonPath).toBe('headline');

    webApp.setLabVersion('spa', 'v3');
    const oldEndpointProbe = await fetch(`${baseUrl}/lab/spa/api/catalog`);
    expect(oldEndpointProbe.status).toBe(404);

    const opened: string[] = [];
    const note = ({ url }: http.IncomingMessage) => void opened.push(url!);
    server.prependListener('request', note);
    for (const closed of ['/lab/spa', '/lab/spa/api/v2/items']) {
      opened.length = 0;
      const refused = await executeTool({
        blueprint: afterV2,
        toolName: apiTool!.name,
        dryRun: true,
        allowLocalhost: true,
        fetchOptions: {
          checkUrl: (url) => {
            if (new URL(url).pathname === closed) throw new UnsafeUrlError('Not allowed');
          },
        },
      });
      expect(opened.includes('/lab/spa')).toBe(closed !== '/lab/spa');
      expect(refused.url).not.toContain('/api/v2/items');
    }
    server.off('request', note);

    const v3Heal = (await executeTool({
      blueprint: afterV2,
      toolName: apiTool!.name,
      store: webApp.store,
      allowLocalhost: true,
    })) as ExecutionResult<Array<Record<string, unknown>>>;
    expect(v3Heal.ok).toBe(true);
    expect(v3Heal.healed).toBe(true);
    expect(v3Heal.sourceMode).toBe('json_api');
    expect(v3Heal.blueprintVersion).toBe(3);
    expect(v3Heal.itemCount).toBe(LAB_GADGETS.length);
    expect(v3Heal.url).toContain('/lab/spa/api/v2/items');
    expect(v3Heal.healEvent?.winningTier).toBe(2);
    expect(
      v3Heal.healEvent?.attempts.some(
        (a) => a.strategyName === 'endpoint_rediscovery' && a.succeeded,
      ),
    ).toBe(true);
    expect(
      v3Heal.healEvent?.diffs.some(
        (d) => d.target === 'endpoint' && d.after.includes('/lab/spa/api/v2/items'),
      ),
    ).toBe(true);
    expect(v3Heal.data.map((r) => String(r.title ?? ''))).toContain(LAB_GADGETS[0].title);

    const afterV3 = (await webApp.store.getSite('direct-api-spa'))!;
    const v3Direct = (await executeTool({
      blueprint: afterV3,
      toolName: apiTool!.name,
      store: webApp.store,
      allowLocalhost: true,
    })) as ExecutionResult<Array<Record<string, unknown>>>;
    expect(v3Direct.ok).toBe(true);
    expect(v3Direct.healed).toBe(false);
    expect(v3Direct.sourceMode).toBe('json_api');
    expect(v3Direct.blueprintVersion).toBe(3);
    expect(v3Direct.itemCount).toBe(LAB_GADGETS.length);

    webApp.setLabVersion('spa', 'v4');
    const v4Fail = await executeTool({
      blueprint: afterV3,
      toolName: apiTool!.name,
      store: webApp.store,
      allowLocalhost: true,
    });
    expect(v4Fail.ok).toBe(false);
    expect(v4Fail.healed).toBe(false);
    expect(v4Fail.sourceMode).toBe('json_api');
    expect(v4Fail.blueprintVersion).toBe(3);
    expect(v4Fail.healEvent?.status).toBe('failed');
    expect((await webApp.store.getSite('direct-api-spa'))?.version).toBe(3);

    webApp.setLabVersion('spa', 'v1');
  }, 60000);

  it('supports manual POST /api/sites/:slug/tools/from-api promotion, OpenAPI sourceMode metadata, and honest 422 for auth-gated 401 endpoints', async () => {
    webApp.setLabVersion('spa', 'v1');

    const discoverRes = await fetch(`${baseUrl}/api/sites/discover`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        url: `${baseUrl}/lab/spa`,
        name: 'Manual Promote SPA',
        slug: 'manual-promote-spa',
        allowLocalhost: true,
      }),
    });
    expect(discoverRes.status).toBe(201);
    const { site: initialSite } = (await discoverRes.json()) as { site: SiteBlueprint };
    const initialVersion = initialSite.version;

    const promoteRes = await fetch(`${baseUrl}/api/sites/manual-promote-spa/tools/from-api`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        apiUrl: `${baseUrl}/lab/spa/api/catalog`,
        toolName: 'custom_catalog_json',
      }),
    });
    expect(promoteRes.status).toBe(201);
    const promotedBody = (await promoteRes.json()) as {
      site: SiteBlueprint;
      tool: ToolSpec;
      promotedApi: { directHttpVerified?: boolean; directHttpStatus?: number };
    };
    expect(promotedBody.tool.name).toBe('custom_catalog_json');
    expect(promotedBody.tool.sourceMode).toBe('json_api');
    expect(promotedBody.tool.itemsJsonPath).toBe('items');
    expect(promotedBody.promotedApi.directHttpVerified).toBe(true);
    expect(promotedBody.promotedApi.directHttpStatus).toBe(200);
    expect(promotedBody.site.version).toBe(initialVersion + 1);

    const invokeRes = await fetch(
      `${baseUrl}/api/sites/manual-promote-spa/tools/custom_catalog_json/invoke`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ params: { limit: 4 } }),
      },
    );
    expect(invokeRes.status).toBe(200);
    const invokePayload = (await invokeRes.json()) as ExecutionResult<Array<Record<string, unknown>>>;
    expect(invokePayload.ok).toBe(true);
    expect(invokePayload.sourceMode).toBe('json_api');
    expect(invokePayload.itemCount).toBe(4);

    const openapiRes = await fetch(`${baseUrl}/api/sites/manual-promote-spa/openapi.json`);
    expect(openapiRes.status).toBe(200);
    const openapiDoc = (await openapiRes.json()) as {
      paths: Record<string, { post?: Record<string, unknown> }>;
    };
    const op = openapiDoc.paths['/api/v1/manual-promote-spa/custom_catalog_json']?.post;
    expect(op?.['x-unlatch-source-mode']).toBe('json_api');

    const protectedRes = await fetch(`${baseUrl}/api/sites/manual-promote-spa/tools/from-api`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        apiUrl: `${baseUrl}/lab/spa/api/protected?auth=required`,
        toolName: 'blocked_protected_api',
      }),
    });
    expect(protectedRes.status).toBe(422);
    const protectedBody = (await protectedRes.json()) as {
      error: string;
      directHttpStatus: number;
      directHttpReason: string;
    };
    expect(protectedBody.directHttpStatus).toBe(401);
    expect(protectedBody.directHttpReason.toLowerCase()).toMatch(/browser session|auth/);

    const afterFailedPromote = await webApp.store.getSite('manual-promote-spa');
    expect(afterFailedPromote?.version).toBe(initialVersion + 1);
    expect(afterFailedPromote?.tools.some((t) => t.name === 'blocked_protected_api')).toBe(false);
  }, 45000);

  it('invokes promoted json_api tool over real MCP Streamable HTTP across v1 -> v2 -> v3 heals and honest v4 isError', async () => {
    webApp.setLabVersion('spa', 'v1');

    const bp = await discoverSite({
      url: `${baseUrl}/lab/spa`,
      name: 'MCP Direct JSON SPA',
      slug: 'mcp-json-spa',
      allowLocalhost: true,
    });
    await webApp.store.saveSite(bp);

    const apiTool = bp.tools.find((t) => t.sourceMode === 'json_api')!;
    expect(apiTool).toBeDefined();

    const client = new Client({ name: 'qa-json-api-mcp-client', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp/mcp-json-spa`));
    await client.connect(transport);

    try {
      const listed = await client.listTools();
      expect(listed.tools.map((t) => t.name)).toContain(apiTool.name);

      const v1Res = await client.callTool({ name: apiTool.name, arguments: {} });
      expect(v1Res.isError).toBeFalsy();
      const v1Payload = parseMcpPayload(v1Res as never);
      expect(v1Payload.ok).toBe(true);
      expect(v1Payload.healed).toBe(false);
      expect(v1Payload.blueprintVersion).toBe(1);
      expect(v1Payload.itemCount).toBe(LAB_GADGETS.length);

      webApp.setLabVersion('spa', 'v2');
      const v2Res = await client.callTool({ name: apiTool.name, arguments: {} });
      expect(v2Res.isError).toBeFalsy();
      const v2Payload = parseMcpPayload(v2Res as never);
      expect(v2Payload.ok).toBe(true);
      expect(v2Payload.healed).toBe(true);
      expect(v2Payload.blueprintVersion).toBe(2);
      expect(v2Payload.itemCount).toBe(LAB_GADGETS.length);
      expect(v2Payload.healEvent?.winningTier).toBe(2);

      webApp.setLabVersion('spa', 'v3');
      const v3Res = await client.callTool({ name: apiTool.name, arguments: {} });
      expect(v3Res.isError).toBeFalsy();
      const v3Payload = parseMcpPayload(v3Res as never);
      expect(v3Payload.ok).toBe(true);
      expect(v3Payload.healed).toBe(true);
      expect(v3Payload.blueprintVersion).toBe(3);
      expect(v3Payload.itemCount).toBe(LAB_GADGETS.length);
      expect(v3Payload.url).toContain('/lab/spa/api/v2/items');

      webApp.setLabVersion('spa', 'v4');
      const v4Res = await client.callTool({ name: apiTool.name, arguments: {} });
      expect(v4Res.isError).toBe(true);
      const v4Payload = parseMcpPayload(v4Res as never);
      expect(v4Payload.ok).toBe(false);
      expect(v4Payload.healed).toBe(false);
      expect(v4Payload.blueprintVersion).toBe(3);
      expect((await webApp.store.getSite('mcp-json-spa'))?.version).toBe(3);

      expect(v1Payload.sourceMode).toBe('json_api');
      expect(v2Payload.sourceMode).toBe('json_api');
      expect(v3Payload.sourceMode).toBe('json_api');
    } finally {
      await client.close();
      webApp.setLabVersion('spa', 'v1');
    }
  }, 60000);
});
