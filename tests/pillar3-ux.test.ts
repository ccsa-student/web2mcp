import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp, type Web2McpApp } from '../src/server/app.js';
import { discoverSite } from '../src/server/discovery/discoverSite.js';
import { clearPickerSnapshotCache } from '../src/server/discovery/visualPicker.js';
import { buildPortableExportBundle } from '../src/server/export/portableExporter.js';
import { executeTool } from '../src/server/healing/healingEngine.js';
import { createBlueprintStore } from '../src/server/store/blueprintStore.js';
import type {
  PickerSelectorPreviewResponse,
  PickerSnapshotResponse,
  PortableExportBundle,
} from '../src/shared/types.js';

const execFileAsync = promisify(execFile);

function parseMcpTextPayload(result: {
  content: Array<{ type: string; text?: string }>;
  isError?: boolean;
}) {
  const firstText = result.content.find((c) => c.type === 'text' && typeof c.text === 'string');
  expect(firstText?.text).toBeDefined();
  return JSON.parse(firstText!.text!) as {
    ok: boolean;
    healed: boolean;
    itemCount: number;
    blueprintVersion?: number;
    healTier?: number;
    data: Array<Record<string, unknown>>;
    error?: string;
  };
}

function countNonShebangJsComments(fileName: string, content: string): number {
  const sf = ts.createSourceFile(fileName, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const seen = new Set<string>();
  let count = 0;

  const inspect = (ranges: ts.CommentRange[] | undefined) => {
    if (!ranges) return;
    for (const r of ranges) {
      const key = `${r.pos}:${r.end}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const text = content.slice(r.pos, r.end);
      if (r.pos === 0 && text.startsWith('#!/usr/bin/env node')) continue;
      count++;
    }
  };

  function visit(node: ts.Node): void {
    inspect(ts.getLeadingCommentRanges(content, node.pos));
    inspect(ts.getTrailingCommentRanges(content, node.end));
    for (const child of node.getChildren(sf)) {
      visit(child);
    }
  }

  visit(sf);
  return count;
}

describe('Pillar 3 UX: Instant MCP CLI, Standalone Portable Export, and Visual Field Picker', () => {
  let tmpRoot: string;
  let appDataDir: string;
  let webApp: Web2McpApp;
  let server: http.Server;
  let baseUrl = '';
  let xssServer: http.Server;
  let xssBaseUrl = '';
  const cliScript = path.resolve(process.cwd(), 'dist', 'cli', 'index.js');
  const junctionsToClean: string[] = [];
  const installedModules = path.resolve(createRequire(import.meta.url).resolve('vitest/package.json'), '..', '..');

  const connectToExport = async (outDir: string) => {
    const link = path.join(outDir, 'node_modules');
    await fsp.symlink(installedModules, link, 'junction');
    junctionsToClean.push(link);
    const client = new Client({ name: 'p3-standalone-client', version: '1.0.0' });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [path.join(outDir, 'server.mjs'), '--stdio'],
        cwd: outDir,
        stderr: 'pipe',
      }),
    );
    return client;
  };

  beforeAll(async () => {
    expect(fs.existsSync(cliScript), 'dist/cli/index.js must be built before running Pillar 3 E2E tests').toBe(true);

    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'web2mcp-p3-ux-'));
    appDataDir = path.join(tmpRoot, 'app-data');
    const store = createBlueprintStore(appDataDir);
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

    xssServer = http.createServer((_req, res) => {
      res.statusCode = 200;
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'" />
  <meta http-equiv="refresh" content="0;url=https://evil.example/redirect" />
  <title>Malicious Picker Fixture</title>
  <link rel="stylesheet" href="/assets/theme.css" />
  <script>window.__xssInjected = true;</script>
</head>
<body onload="alert('body')">
  <iframe src="https://evil.example/embed"></iframe>
  <object data="https://evil.example/plugin.swf"></object>
  <section class="fixture-grid">
    <article class="fixture-card" onclick="alert(1)" onmouseover="steal()">
      <h2 class="fixture-title">Titanium Kettle</h2>
      <span class="fixture-price">$49.95</span>
      <a class="fixture-bad-link" href="javascript:alert('xss')">Evil Link</a>
      <a class="fixture-good-link" href="/items/kettle-1">View Kettle</a>
      <img class="fixture-img" src="/images/kettle.png" onerror="alert(2)" alt="Kettle" />
    </article>
    <article class="fixture-card">
      <h2 class="fixture-title">Carbon Mug</h2>
      <span class="fixture-price">$24.00</span>
      <a class="fixture-good-link" href="/items/mug-2">View Mug</a>
      <img class="fixture-img" src="/images/mug.png" alt="Mug" />
    </article>
  </section>
</body>
</html>`);
    });
    await new Promise<void>((resolve) => {
      xssServer.listen(0, '127.0.0.1', () => {
        const addr = xssServer.address();
        if (addr && typeof addr === 'object') {
          xssBaseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });
  }, 30000);

  afterAll(async () => {
    clearPickerSnapshotCache();
    await webApp.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await new Promise<void>((resolve) => xssServer.close(() => resolve()));
    for (const junc of junctionsToClean) {
      await fsp.unlink(junc).catch(() => undefined);
    }
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }, 20000);

  it('runs instant "web2mcp mcp <url>" E2E on a brand-new site and emits valid --print-config JSON', async () => {
    webApp.setLabVersion('shop', 'v1');
    const instantDataDir = path.join(tmpRoot, 'instant-mcp-data');
    const targetUrl = `${baseUrl}/lab/shop`;

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [cliScript, 'mcp', targetUrl, '--allow-localhost', '--data-dir', instantDataDir],
      cwd: os.tmpdir(),
      stderr: 'pipe',
    });

    const client = new Client({ name: 'p3-instant-mcp-client', version: '1.0.0' });
    await client.connect(transport);

    try {
      const toolsList = await client.listTools();
      const toolNames = toolsList.tools.map((t) => t.name);
      expect(toolNames).toContain('list_products');

      const callRes = await client.callTool({ name: 'list_products', arguments: { limit: 5 } });
      expect(callRes.isError).toBeFalsy();
      const payload = parseMcpTextPayload(callRes as never);
      expect(payload.ok).toBe(true);
      expect(payload.healed).toBe(false);
      expect(payload.itemCount).toBe(5);
      expect(payload.data.length).toBe(5);
    } finally {
      await client.close();
    }

    const { stdout } = await execFileAsync(
      process.execPath,
      [cliScript, 'mcp', targetUrl, '--allow-localhost', '--print-config', '--data-dir', instantDataDir],
      { cwd: os.tmpdir() },
    );
    const printed = JSON.parse(stdout) as {
      slug: string;
      url: string;
      npx: { mcpServers: Record<string, { command: string; args: string[] }> };
      local: { mcpServers: Record<string, { command: string; args: string[] }> };
    };
    expect(printed.url).toBe(targetUrl);
    const serverKey = `web2mcp-${printed.slug}`;
    expect(printed.npx.mcpServers[serverKey]).toBeDefined();
    expect(printed.npx.mcpServers[serverKey].command).toBe('npx');
    expect(printed.npx.mcpServers[serverKey].args.slice(0, 3)).toEqual([
      'web2mcp',
      'mcp',
      targetUrl,
    ]);
    expect(printed.local.mcpServers[serverKey]).toBeDefined();
    expect(printed.local.mcpServers[serverKey].command).toBe('node');
    expect(printed.local.mcpServers[serverKey].args[0].replace(/\\/g, '/')).toContain(
      'dist/cli/index.js',
    );
    expect(printed.local.mcpServers[serverKey].args[1]).toBe('mcp');
    expect(printed.local.mcpServers[serverKey].args[2]).toBe(targetUrl);
  }, 45000);

  it('exports standalone portable MCP package via API & CLI, redacts secrets completely, and self-heals v1->v2 independently via stdio', async () => {
    webApp.setLabVersion('shop', 'v1');
    const discovered = await discoverSite({
      url: `${baseUrl}/lab/shop`,
      name: 'Portable Shop',
      slug: 'portable-shop',
      allowLocalhost: true,
    });
    discovered.headers = {
      Authorization: 'Bearer super-secret',
      Cookie: 'sid=xyz',
      'Accept-Language': 'en-US',
    };
    discovered.capturedApis = [
      {
        url: `${baseUrl}/lab/shop/api/mock`,
        method: 'GET',
        statusCode: 200,
        contentType: 'application/json',
        requestHeaders: {
          Authorization: 'Bearer super-secret',
          Cookie: 'sid=xyz',
          Accept: 'application/json',
        },
      },
    ];
    await webApp.store.saveSite(discovered);

    const apiFullRes = await fetch(`${baseUrl}/api/sites/portable-shop/export-bundle`);
    expect(apiFullRes.status).toBe(200);
    const apiBundle = (await apiFullRes.json()) as PortableExportBundle;
    const apiFilePaths = apiBundle.files.map((f) => f.path).sort();
    expect(apiFilePaths).toEqual([
      '.env.example',
      'Dockerfile',
      'NOTICE',
      'README.md',
      'blueprint.json',
      'package.json',
      'server.mjs',
    ]);
    expect(apiBundle.redactedHeaders).toContain('Authorization');
    expect(apiBundle.redactedHeaders).toContain('Cookie');
    expect(apiBundle.envVars).toContain('WEB2MCP_HEADER_AUTHORIZATION');
    expect(apiBundle.envVars).toContain('WEB2MCP_HEADER_COOKIE');

    for (const file of apiBundle.files) {
      expect(file.content, `Raw secret leaked into ${file.path}`).not.toContain('super-secret');
      expect(file.content, `Raw cookie leaked into ${file.path}`).not.toContain('sid=xyz');
    }

    const exportedBpFile = apiBundle.files.find((f) => f.path === 'blueprint.json')!;
    const exportedBp = JSON.parse(exportedBpFile.content) as {
      headers: Record<string, string>;
      capturedApis?: Array<{ requestHeaders?: Record<string, string> }>;
    };
    expect(exportedBp.headers.Authorization).toBe('${WEB2MCP_HEADER_AUTHORIZATION}');
    expect(exportedBp.headers.Cookie).toBe('${WEB2MCP_HEADER_COOKIE}');
    expect(exportedBp.headers['Accept-Language']).toBe('${WEB2MCP_HEADER_ACCEPT_LANGUAGE}');
    expect(exportedBp.capturedApis).toHaveLength(1);
    expect(exportedBp.capturedApis![0].requestHeaders).toBeUndefined();

    const exportedServerMjs = apiBundle.files.find((f) => f.path === 'server.mjs')!;
    expect(exportedServerMjs.content.startsWith('#!/usr/bin/env node\n')).toBe(true);
    expect(countNonShebangJsComments('server.mjs', exportedServerMjs.content)).toBe(0);

    const apiNoDockerRes = await fetch(`${baseUrl}/api/sites/portable-shop/export-bundle?docker=false`);
    expect(apiNoDockerRes.status).toBe(200);
    const noDockerBundle = (await apiNoDockerRes.json()) as PortableExportBundle;
    expect(noDockerBundle.files.map((f) => f.path).sort()).toEqual([
      '.env.example',
      'NOTICE',
      'README.md',
      'blueprint.json',
      'package.json',
      'server.mjs',
    ]);

    const exportOutDir = path.join(tmpRoot, 'portable-shop-out');
    const { stdout: exportStdout } = await execFileAsync(
      process.execPath,
      [cliScript, 'export', 'portable-shop', '--out', exportOutDir, '--data-dir', appDataDir],
      { cwd: os.tmpdir() },
    );
    const exportSummary = JSON.parse(exportStdout) as {
      outDir: string;
      slug: string;
      files: string[];
      redactedHeaders: string[];
      envVars: string[];
    };
    expect(exportSummary.slug).toBe('portable-shop');
    expect(exportSummary.files.sort()).toEqual([
      '.env.example',
      'Dockerfile',
      'NOTICE',
      'README.md',
      'blueprint.json',
      'package.json',
      'server.mjs',
    ]);
    expect(exportSummary.redactedHeaders).toContain('Authorization');
    expect(exportSummary.redactedHeaders).toContain('Cookie');

    for (const relPath of exportSummary.files) {
      const fullPath = path.join(exportOutDir, relPath);
      expect(fs.existsSync(fullPath), `Missing exported file ${relPath}`).toBe(true);
      const raw = await fsp.readFile(fullPath, 'utf8');
      expect(raw, `CLI export leaked secret in ${relPath}`).not.toContain('super-secret');
      expect(raw, `CLI export leaked cookie in ${relPath}`).not.toContain('sid=xyz');
    }

    const standaloneClient = await connectToExport(exportOutDir);

    try {
      const tools = await standaloneClient.listTools();
      expect(tools.tools.map((t) => t.name)).toContain('list_products');

      const v1Res = await standaloneClient.callTool({ name: 'list_products', arguments: {} });
      expect(v1Res.isError).toBeFalsy();
      const v1Payload = parseMcpTextPayload(v1Res as never);
      expect(v1Payload.ok).toBe(true);
      expect(v1Payload.healed).toBe(false);
      expect(v1Payload.itemCount).toBe(10);

      webApp.setLabVersion('shop', 'v2');
      const v2Res = await standaloneClient.callTool({ name: 'list_products', arguments: {} });
      expect(v2Res.isError).toBeFalsy();
      const v2Payload = parseMcpTextPayload(v2Res as never);
      expect(v2Payload.ok).toBe(true);
      expect(v2Payload.healed).toBe(true);
      expect(v2Payload.itemCount).toBe(10);
      expect(v2Payload.healTier).toBe(2);
    } finally {
      await standaloneClient.close();
      webApp.setLabVersion('shop', 'v1');
    }
  }, 45000);

  it('reads long descriptions in an export as the app does', async () => {
    const paragraphs = [
      'This lamp was designed for reading late at night.',
      'Tiny note',
      'It folds flat for travel,<br>and it charges over USB in an hour.',
      'Subscribe to our newsletter for more lamps like this one.',
    ];
    const shop = http.createServer((_req, res) => {
      res.setHeader('content-type', 'text/html');
      res.end(`<main><h1>Reading lamp</h1>${paragraphs.map((text) => `<p>${text}</p>`).join('')}</main>`);
    });
    await new Promise<void>((resolve) => shop.listen(0, '127.0.0.1', resolve));
    const { port } = shop.address() as { port: number };
    const site = await discoverSite({ url: `http://127.0.0.1:${port}/`, allowLocalhost: true, useHeadless: false });
    const tool = site.tools.find(({ fields }) => fields.some(({ transform }) => transform === 'join_text'))!;
    const outDir = path.join(tmpRoot, 'description-out');
    await fsp.mkdir(outDir);
    for (const file of buildPortableExportBundle(site).files) {
      await fsp.writeFile(path.join(outDir, file.path), file.content);
    }
    const client = await connectToExport(outDir);
    try {
      const inApp = await executeTool({ blueprint: site, toolName: tool.name, allowLocalhost: true });
      const inExport = parseMcpTextPayload((await client.callTool({ name: tool.name, arguments: {} })) as never);
      expect(inApp.data).toMatchObject({
        description: `${paragraphs[0]}\n\nIt folds flat for travel, and it charges over USB in an hour.`,
      });
      expect(inExport.data).toEqual(inApp.data);
    } finally {
      await client.close();
      await new Promise((resolve) => shop.close(resolve));
    }
  }, 45000);

  it('sanitizes picker snapshots, blocks SSRF with 403, and accurately previews selectors', async () => {
    webApp.setLabVersion('shop', 'v1');
    const pickerSite = await discoverSite({
      url: `${baseUrl}/lab/shop`,
      name: 'Picker Test Shop',
      slug: 'picker-shop',
      allowLocalhost: true,
    });
    await webApp.store.saveSite(pickerSite);

    const xssSnapRes = await fetch(`${baseUrl}/api/sites/picker-shop/picker/snapshot`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        url: `${xssBaseUrl}/malicious`,
        allowLocalhost: true,
      }),
    });
    expect(xssSnapRes.status).toBe(200);
    const xssSnap = (await xssSnapRes.json()) as PickerSnapshotResponse;
    expect(xssSnap.title).toBe('Malicious Picker Fixture');
    expect(xssSnap.sanitizedHtml).toContain('data-web2mcp-picker="script"');
    expect(xssSnap.sanitizedHtml).toContain('data-web2mcp-picker="style"');
    expect(xssSnap.sanitizedHtml).not.toContain('__xssInjected');
    expect(xssSnap.sanitizedHtml).not.toMatch(/<iframe\b/i);
    expect(xssSnap.sanitizedHtml).not.toMatch(/<object\b/i);
    expect(xssSnap.sanitizedHtml).not.toMatch(/\bonclick\s*=/i);
    expect(xssSnap.sanitizedHtml).not.toMatch(/\bonmouseover\s*=/i);
    expect(xssSnap.sanitizedHtml).not.toMatch(/\bonerror\s*=/i);
    expect(xssSnap.sanitizedHtml).not.toMatch(/\bonload\s*=/i);
    expect(xssSnap.sanitizedHtml).not.toMatch(/href\s*=\s*["']\s*javascript:/i);
    expect(xssSnap.sanitizedHtml).not.toMatch(/http-equiv\s*=\s*["']Content-Security-Policy["']/i);
    expect(xssSnap.sanitizedHtml).not.toMatch(/http-equiv\s*=\s*["']refresh["']/i);
    expect(xssSnap.sanitizedHtml).toContain(`href="${xssBaseUrl}/items/kettle-1"`);
    expect(xssSnap.sanitizedHtml).toContain(`src="${xssBaseUrl}/images/kettle.png"`);
    expect(xssSnap.sanitizedHtml).toContain(`href="${xssBaseUrl}/assets/theme.css"`);

    const ssrfSnapRes = await fetch(`${baseUrl}/api/sites/picker-shop/picker/snapshot`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        url: 'http://169.254.169.254/latest/meta-data/',
        allowLocalhost: true,
      }),
    });
    expect(ssrfSnapRes.status).toBe(403);

    const ssrfPreviewRes = await fetch(`${baseUrl}/api/sites/picker-shop/picker/preview-selector`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        url: 'http://169.254.169.254/latest/meta-data/',
        fieldSelector: 'body',
        allowLocalhost: true,
      }),
    });
    expect(ssrfPreviewRes.status).toBe(403);

    const shopSnapRes = await fetch(`${baseUrl}/api/sites/picker-shop/picker/snapshot`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        url: `${baseUrl}/lab/shop`,
        allowLocalhost: true,
      }),
    });
    expect(shopSnapRes.status).toBe(200);

    const pricePreviewRes = await fetch(`${baseUrl}/api/sites/picker-shop/picker/preview-selector`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        url: `${baseUrl}/lab/shop`,
        containerSelector: '.product-card',
        fieldSelector: '.product-price',
        allowLocalhost: true,
      }),
    });
    expect(pricePreviewRes.status).toBe(200);
    const pricePreview = (await pricePreviewRes.json()) as PickerSelectorPreviewResponse;
    expect(pricePreview.containerCount).toBe(10);
    expect(pricePreview.matchCount).toBe(10);
    expect(pricePreview.samples.length).toBeGreaterThanOrEqual(5);
    expect(pricePreview.inferredValueType).toBe('price');

    const linkPreviewRes = await fetch(`${baseUrl}/api/sites/picker-shop/picker/preview-selector`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        url: `${baseUrl}/lab/shop`,
        containerSelector: '.product-card',
        fieldSelector: '.product-link',
        attribute: 'href',
        allowLocalhost: true,
      }),
    });
    expect(linkPreviewRes.status).toBe(200);
    const linkPreview = (await linkPreviewRes.json()) as PickerSelectorPreviewResponse;
    expect(linkPreview.containerCount).toBe(10);
    expect(linkPreview.matchCount).toBe(10);
    expect(linkPreview.samples[0]).toContain('/lab/shop/');
    expect(linkPreview.inferredValueType).toBe('url');
  }, 30000);
});
