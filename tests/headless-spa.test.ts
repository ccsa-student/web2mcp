import * as cheerio from 'cheerio';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CapturedApiEndpoint, ExecutionResult } from '../src/shared/types.js';
import { createApp, type Web2McpApp } from '../src/server/app.js';
import { discoverSite } from '../src/server/discovery/discoverSite.js';
import {
  closeHeadlessBrowser,
  fetchPage,
  getHeadlessEnvironmentStatus,
  UnsafeUrlError,
} from '../src/server/discovery/fetcher.js';
import { fetchWithHeadlessBrowser } from '../src/server/discovery/headlessBrowser.js';
import { executeTool } from '../src/server/healing/healingEngine.js';
import { LAB_GADGETS } from '../src/server/lab/driftLabRouter.js';
import { createBlueprintStore } from '../src/server/store/blueprintStore.js';

function parseMcpPayload(result: { content: Array<{ type: string; text?: string }>; isError?: boolean }) {
  const firstText = result.content.find((c) => c.type === 'text' && typeof c.text === 'string');
  expect(firstText?.text).toBeDefined();
  return JSON.parse(firstText!.text!) as {
    ok: boolean;
    healed: boolean;
    blueprintVersion: number;
    itemCount: number;
    data: Array<Record<string, unknown>>;
    capturedApis?: CapturedApiEndpoint[];
    error?: string;
    healEvent?: { winningTier?: number; status: string; diffs: unknown[] };
  };
}

describe('Real Playwright + Edge Headless SPA Discovery, Self-Healing, MCP & SSRF Guard', () => {
  let tmpDir: string;
  let webApp: Web2McpApp;
  let server: http.Server;
  let baseUrl = '';
  let ssrfServer: http.Server;
  let ssrfBaseUrl = '';
  let privateHits = 0;

  beforeAll(async () => {
    const env = getHeadlessEnvironmentStatus();
    expect(env.ready).toBe(true);

    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'web2mcp-spa-test-'));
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

    ssrfServer = http.createServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (url.pathname === '/redirect-meta') {
        res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
        res.end();
        return;
      }
      if (url.pathname === '/to-private' || url.pathname === '/private') {
        privateHits += Number(url.pathname === '/private');
        res.writeHead(url.pathname === '/private' ? 200 : 302, { location: '/private', 'content-type': 'text/html' });
        res.end('<h1>Private</h1>');
        return;
      }
      if (url.pathname === '/moves') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<h1>Moves</h1><script>location.href = "/private"</script>');
        return;
      }
      if (url.pathname === '/script-ssrf') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html>
  <head><title>SSRF Subresource Probe</title></head>
  <body>
    <main id="app">
      <div id="status">pending</div>
      <script src="http://169.254.169.254/blocked.js" onerror="window.__scriptBlocked = true"></script>
      <script>
        (async () => {
          const out = document.getElementById('status');
          try {
            await fetch('http://169.254.169.254/latest/meta-data/');
            out.textContent = 'UNEXPECTED_SUCCESS';
          } catch (e) {
            out.textContent = 'BLOCKED_FETCH:' + (e && e.name ? e.name : 'error') + ':script=' + String(Boolean(window.__scriptBlocked));
          }
        })();
      </script>
    </main>
  </body>
</html>`);
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    });

    await new Promise<void>((resolve) => {
      ssrfServer.listen(0, '127.0.0.1', () => {
        const addr = ssrfServer.address();
        if (addr && typeof addr === 'object') {
          ssrfBaseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });
  }, 30000);

  afterAll(async () => {
    await webApp.close();
    await closeHeadlessBrowser();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await new Promise<void>((resolve) => ssrfServer.close(() => resolve()));
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }, 20000);

  it('checks every address a rendered page moves to', async () => {
    const checkUrl = (url: string) => {
      if (url.endsWith('/private')) throw new UnsafeUrlError('Not allowed');
    };
    const open = (path: string, check?: typeof checkUrl) =>
      fetchPage(ssrfBaseUrl + path, { allowLocalhost: true, useHeadless: true, checkUrl: check });
    await expect(open('/private', checkUrl)).rejects.toThrow('Not allowed');
    await expect(open('/to-private', checkUrl)).rejects.toThrow('Not allowed');
    await open('/moves', checkUrl).catch(() => undefined);
    expect(privateHits).toBe(0);
    expect((await open('/to-private')).ok).toBe(true);
    expect(privateHits).toBe(1);
    await open('/moves');
    expect(privateHits).toBe(2);
  }, 60000);

  it('static HTTP fetch sees zero gadget items on /lab/spa while auto-SPA discovery switches to Playwright+Edge and captures /lab/spa/api/catalog', async () => {
    webApp.setLabVersion('spa', 'v1');

    const staticFetch = await fetchPage(`${baseUrl}/lab/spa`, {
      allowLocalhost: true,
      useHeadless: false,
    });
    expect(staticFetch.ok).toBe(true);
    expect(staticFetch.html).toContain('id="spa-root"');
    for (const gadget of LAB_GADGETS) {
      expect(staticFetch.html).not.toContain(gadget.title);
    }

    const blueprint = await discoverSite({
      url: `${baseUrl}/lab/spa`,
      name: 'Auto SPA Lab',
      slug: 'auto-spa',
      allowLocalhost: true,
    });

    expect(blueprint.useHeadless).toBe(true);
    expect(blueprint.renderedWithHeadless).toBe(true);
    expect(blueprint.capturedApis).toBeDefined();
    const catalogApi = blueprint.capturedApis?.find((a) => a.url.includes('/lab/spa/api/catalog'));
    expect(catalogApi).toBeDefined();
    expect(catalogApi?.method).toBe('GET');
    expect(catalogApi?.statusCode).toBe(200);
    expect(catalogApi?.itemCountHint).toBe(LAB_GADGETS.length);
    expect(catalogApi?.sampleKeys).toContain('title');
    expect(catalogApi?.sampleKeys).toContain('price');

    const listTool = blueprint.tools.find((t) => t.kind === 'collection');
    expect(listTool).toBeDefined();
    expect(listTool?.baselineSampleCount).toBe(LAB_GADGETS.length);
  }, 45000);

  it('self-heals /lab/spa live via Playwright+Edge across v1 -> v2 -> v3 and fails honestly on v4 without mutation', async () => {
    webApp.setLabVersion('spa', 'v1');

    const bp = await discoverSite({
      url: `${baseUrl}/lab/spa`,
      name: 'Heal SPA Lab',
      slug: 'heal-spa',
      allowLocalhost: true,
    });
    const saved = await webApp.store.saveSite(bp);
    const listTool = saved.tools.find((t) => t.kind === 'collection')!;
    expect(listTool).toBeDefined();

    const v1Res = (await executeTool({
      blueprint: saved,
      toolName: listTool.name,
      store: webApp.store,
      allowLocalhost: true,
    })) as ExecutionResult<Array<Record<string, unknown>>>;
    expect(v1Res.ok).toBe(true);
    expect(v1Res.healed).toBe(false);
    expect(v1Res.blueprintVersion).toBe(1);
    expect(v1Res.itemCount).toBe(LAB_GADGETS.length);
    expect(v1Res.capturedApis?.some((a) => a.url.includes('/lab/spa/api/catalog'))).toBe(true);
    expect(v1Res.data.map((row) => String(row.title ?? ''))).toContain(LAB_GADGETS[0].title);

    webApp.setLabVersion('spa', 'v2');

    const v2Skip = await executeTool({
      blueprint: saved,
      toolName: listTool.name,
      store: webApp.store,
      skipHealing: true,
      allowLocalhost: true,
    });
    expect(v2Skip.ok).toBe(false);
    expect(v2Skip.healed).toBe(false);
    expect(v2Skip.blueprintVersion).toBe(1);

    const v2Heal = (await executeTool({
      blueprint: saved,
      toolName: listTool.name,
      store: webApp.store,
      allowLocalhost: true,
    })) as ExecutionResult<Array<Record<string, unknown>>>;
    expect(v2Heal.ok).toBe(true);
    expect(v2Heal.healed).toBe(true);
    expect(v2Heal.blueprintVersion).toBe(2);
    expect(v2Heal.itemCount).toBe(LAB_GADGETS.length);
    expect(v2Heal.data.map((row) => String(row.title ?? ''))).toContain(LAB_GADGETS[0].title);

    webApp.setLabVersion('spa', 'v3');
    const latestV2 = (await webApp.store.getSite('heal-spa'))!;
    const v3Heal = (await executeTool({
      blueprint: latestV2,
      toolName: listTool.name,
      store: webApp.store,
      allowLocalhost: true,
    })) as ExecutionResult<Array<Record<string, unknown>>>;
    expect(v3Heal.ok).toBe(true);
    expect(v3Heal.healed).toBe(true);
    expect(v3Heal.blueprintVersion).toBe(3);
    expect(v3Heal.itemCount).toBe(LAB_GADGETS.length);
    expect(v3Heal.data.map((row) => String(row.title ?? ''))).toContain(LAB_GADGETS[0].title);

    webApp.setLabVersion('spa', 'v4');
    const latestV3 = (await webApp.store.getSite('heal-spa'))!;
    const v4Fail = await executeTool({
      blueprint: latestV3,
      toolName: listTool.name,
      store: webApp.store,
      allowLocalhost: true,
    });
    expect(v4Fail.ok).toBe(false);
    expect(v4Fail.healed).toBe(false);
    expect(v4Fail.blueprintVersion).toBe(3);
    expect(v4Fail.healEvent?.status).toBe('failed');
    expect((await webApp.store.getSite('heal-spa'))?.version).toBe(3);

    webApp.setLabVersion('spa', 'v1');
  }, 60000);

  it('exposes /lab/spa transparently over MCP Streamable HTTP including live self-healing and honest v4 isError', async () => {
    webApp.setLabVersion('spa', 'v1');

    const bp = await discoverSite({
      url: `${baseUrl}/lab/spa`,
      name: 'MCP SPA Lab',
      slug: 'mcp-spa',
      allowLocalhost: true,
    });
    await webApp.store.saveSite(bp);
    const listTool = bp.tools.find((t) => t.kind === 'collection')!;

    const client = new Client({ name: 'qa-spa-mcp-client', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp/mcp-spa`));
    await client.connect(transport);

    try {
      const listed = await client.listTools();
      expect(listed.tools.map((t) => t.name)).toContain(listTool.name);

      const v1Res = await client.callTool({ name: listTool.name, arguments: {} });
      expect(v1Res.isError).toBeFalsy();
      const v1Payload = parseMcpPayload(v1Res as never);
      expect(v1Payload.ok).toBe(true);
      expect(v1Payload.healed).toBe(false);
      expect(v1Payload.itemCount).toBe(LAB_GADGETS.length);
      expect(v1Payload.capturedApis?.some((a) => a.url.includes('/lab/spa/api/catalog'))).toBe(true);

      webApp.setLabVersion('spa', 'v2');
      const v2Res = await client.callTool({ name: listTool.name, arguments: {} });
      expect(v2Res.isError).toBeFalsy();
      const v2Payload = parseMcpPayload(v2Res as never);
      expect(v2Payload.ok).toBe(true);
      expect(v2Payload.healed).toBe(true);
      expect(v2Payload.blueprintVersion).toBe(2);
      expect(v2Payload.itemCount).toBe(LAB_GADGETS.length);

      webApp.setLabVersion('spa', 'v4');
      const v4Res = await client.callTool({ name: listTool.name, arguments: {} });
      expect(v4Res.isError).toBe(true);
      const v4Payload = parseMcpPayload(v4Res as never);
      expect(v4Payload.ok).toBe(false);
      expect(v4Payload.blueprintVersion).toBe(2);
    } finally {
      await client.close();
      webApp.setLabVersion('spa', 'v1');
    }
  }, 60000);

  it('blocks SSRF redirects and in-page script/fetch requests to 169.254.169.254 inside headless Chromium', async () => {
    await expect(
      fetchPage(`${ssrfBaseUrl}/redirect-meta`, {
        allowLocalhost: true,
        useHeadless: true,
        maxRetries: 0,
      }),
    ).rejects.toThrow(UnsafeUrlError);

    const subresourceRes = await fetchWithHeadlessBrowser(`${ssrfBaseUrl}/script-ssrf`, {
      allowLocalhost: true,
      timeoutMs: 10000,
    });
    const $ssrf = cheerio.load(subresourceRes.html);
    const statusText = $ssrf('#status').text().trim();
    expect(statusText).toMatch(/^BLOCKED_FETCH:/);
    expect(statusText).toContain('script=true');
    expect(statusText).not.toContain('UNEXPECTED_SUCCESS');
    expect(subresourceRes.capturedApis.some((a) => a.url.includes('169.254.169.254'))).toBe(false);
  }, 30000);
});
