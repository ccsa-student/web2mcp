import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp, type Web2McpApp } from '../src/server/app.js';
import { discoverSite } from '../src/server/discovery/discoverSite.js';
import { createBlueprintStore } from '../src/server/store/blueprintStore.js';

function parseMcpTextResult(result: { content: Array<{ type: string; text?: string }>; isError?: boolean }) {
  const firstText = result.content.find((c) => c.type === 'text' && typeof c.text === 'string');
  expect(firstText?.text).toBeDefined();
  return JSON.parse(firstText!.text!) as {
    ok: boolean;
    healed: boolean;
    blueprintVersion: number;
    itemCount: number;
    data: Array<Record<string, unknown>>;
    error?: string;
    healEvent?: { winningTier?: number; status: string; diffs: unknown[] };
  };
}

describe('Real MCP Protocol Integration (Streamable HTTP + Stdio CLI)', () => {
  let tmpRoot: string;
  let dataDir: string;
  let webApp: Web2McpApp;
  let server: http.Server;
  let baseUrl = '';

  beforeAll(async () => {
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'web2mcp-mcp-test-'));
    dataDir = path.join(tmpRoot, 'data');
    const store = createBlueprintStore(dataDir);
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
    webApp.watchdog.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  });

  it('supports Streamable HTTP MCP client: listTools, callTool, readResource, transparent v1->v2->v3 self-healing, and honest v4 isError', async () => {
    const bp = await discoverSite({
      url: `${baseUrl}/lab/shop`,
      name: 'MCP Shop',
      slug: 'mcp-shop',
      allowLocalhost: true,
    });
    await webApp.store.saveSite(bp);

    const client = new Client({ name: 'verifier-http-client', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp/mcp-shop`));
    await client.connect(transport);

    try {
      const toolsList = await client.listTools();
      const toolNames = toolsList.tools.map((t) => t.name);
      expect(toolNames).toContain('list_products');
      expect(toolNames).toContain('search_products');

      const resourcesList = await client.listResources();
      const uris = resourcesList.resources.map((r) => r.uri);
      expect(uris).toContain('site://mcp-shop/spec');
      expect(uris).toContain('site://mcp-shop/health');
      expect(uris).toContain('site://mcp-shop/heal-log');

      const v1Res = await client.callTool({ name: 'list_products', arguments: { limit: 4 } });
      expect(v1Res.isError).toBeFalsy();
      const v1Payload = parseMcpTextResult(v1Res as never);
      expect(v1Payload.ok).toBe(true);
      expect(v1Payload.healed).toBe(false);
      expect(v1Payload.blueprintVersion).toBe(1);
      expect(v1Payload.itemCount).toBe(4);

      webApp.setLabVersion('shop', 'v2');
      const v2Res = await client.callTool({ name: 'list_products', arguments: {} });
      expect(v2Res.isError).toBeFalsy();
      const v2Payload = parseMcpTextResult(v2Res as never);
      expect(v2Payload.ok).toBe(true);
      expect(v2Payload.healed).toBe(true);
      expect(v2Payload.blueprintVersion).toBe(2);
      expect(v2Payload.itemCount).toBe(10);
      expect(v2Payload.healEvent?.winningTier).toBe(2);

      webApp.setLabVersion('shop', 'v3');
      const v3Res = await client.callTool({ name: 'list_products', arguments: {} });
      expect(v3Res.isError).toBeFalsy();
      const v3Payload = parseMcpTextResult(v3Res as never);
      expect(v3Payload.ok).toBe(true);
      expect(v3Payload.healed).toBe(true);
      expect(v3Payload.blueprintVersion).toBe(3);
      expect(v3Payload.itemCount).toBe(10);

      const healLogResource = await client.readResource({ uri: 'site://mcp-shop/heal-log' });
      const healLogText = (healLogResource.contents[0] as { text: string }).text;
      const healLog = JSON.parse(healLogText) as { events: Array<{ status: string }> };
      expect(healLog.events.filter((e) => e.status === 'healed').length).toBeGreaterThanOrEqual(2);

      const specResource = await client.readResource({ uri: 'site://mcp-shop/spec' });
      const spec = JSON.parse((specResource.contents[0] as { text: string }).text) as { version: number };
      expect(spec.version).toBe(3);

      const healthResource = await client.readResource({ uri: 'site://mcp-shop/health' });
      const health = JSON.parse((healthResource.contents[0] as { text: string }).text) as { status: string };
      expect(health.status).toBe('healed');

      webApp.setLabVersion('shop', 'v4');
      const v4Res = await client.callTool({ name: 'list_products', arguments: {} });
      expect(v4Res.isError).toBe(true);
      const v4Payload = parseMcpTextResult(v4Res as never);
      expect(v4Payload.ok).toBe(false);
      expect(v4Payload.healed).toBe(false);
      expect(v4Payload.blueprintVersion).toBe(3);
      expect((await webApp.store.getSite('mcp-shop'))?.version).toBe(3);
    } finally {
      await client.close();
    }
  });

  it('supports real Stdio CLI MCP client (node dist/cli/index.js serve-mcp <slug>) with transparent self-healing', async () => {
    webApp.setLabVersion('jobs', 'v1');
    const bp = await discoverSite({
      url: `${baseUrl}/lab/jobs`,
      name: 'Stdio Jobs',
      slug: 'stdio-jobs',
      allowLocalhost: true,
    });
    await webApp.store.saveSite(bp);

    const cliScript = path.resolve(process.cwd(), 'dist', 'cli', 'index.js');
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [cliScript, 'serve-mcp', 'stdio-jobs', '--data-dir', dataDir],
      cwd: os.tmpdir(),
      stderr: 'pipe',
    });

    const client = new Client({ name: 'verifier-stdio-client', version: '1.0.0' });
    await client.connect(transport);

    try {
      const tools = await client.listTools();
      expect(tools.tools.map((t) => t.name)).toContain('list_jobs');

      const v1Res = await client.callTool({ name: 'list_jobs', arguments: {} });
      expect(v1Res.isError).toBeFalsy();
      const v1Payload = parseMcpTextResult(v1Res as never);
      expect(v1Payload.ok).toBe(true);
      expect(v1Payload.itemCount).toBe(10);
      expect(v1Payload.blueprintVersion).toBe(1);

      webApp.setLabVersion('jobs', 'v3');
      const v3Res = await client.callTool({ name: 'list_jobs', arguments: {} });
      expect(v3Res.isError).toBeFalsy();
      const v3Payload = parseMcpTextResult(v3Res as never);
      expect(v3Payload.ok).toBe(true);
      expect(v3Payload.healed).toBe(true);
      expect(v3Payload.itemCount).toBe(10);
      expect(v3Payload.blueprintVersion).toBe(2);

      const healthRes = await client.readResource({ uri: 'site://stdio-jobs/health' });
      const health = JSON.parse((healthRes.contents[0] as { text: string }).text) as { version: number };
      expect(health.version).toBe(2);

      webApp.setLabVersion('jobs', 'v4');
      const v4Res = await client.callTool({ name: 'list_jobs', arguments: {} });
      expect(v4Res.isError).toBe(true);
      const v4Payload = parseMcpTextResult(v4Res as never);
      expect(v4Payload.ok).toBe(false);
      expect(v4Payload.blueprintVersion).toBe(2);
    } finally {
      await client.close();
    }
  });
});
