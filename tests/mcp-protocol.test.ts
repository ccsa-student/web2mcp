import { execFile } from 'node:child_process';
import dns from 'node:dns';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createApp,
  createDefaultToolExecutor,
  type CreateAppOptions,
  type Web2McpApp,
} from '../src/server/app.js';
import { discoverSite } from '../src/server/discovery/discoverSite.js';
import { UnsafeUrlError } from '../src/server/discovery/fetcher.js';
import { TRUST_NOTE } from '../src/server/healing/answerTrust.js';
import { writePortableExportToDir } from '../src/server/export/portableExporter.js';
import { createSiteGrower, type SiteGrower } from '../src/server/growth/siteGrower.js';
import {
  createSiteMcpServer,
  syncSiteTools,
  type McpServerFactoryOptions,
} from '../src/server/mcp/mcpServerFactory.js';
import { createBlueprintStore, type BlueprintStore } from '../src/server/store/blueprintStore.js';
import { createSessionVault } from '../src/server/store/sessionVault.js';
import { findBranch, TREE_LIMITS } from '../src/shared/siteTree.js';
import type {
  CapturedApiEndpoint,
  ExecutionResult,
  PortableExportBundle,
  SiteBlueprint,
  ToolSpec,
} from '../src/shared/types.js';
import { redesignedList, startCyclicSite, type CyclicSite } from './helpers/cyclicSite.js';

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

describe('Agent growth over MCP', () => {
  const SLUG = 'cyclic';
  let web: CyclicSite;
  let home: SiteBlueprint;
  let dataDir: string;
  let store: BlueprintStore;
  let grower: SiteGrower;
  let options: McpServerFactoryOptions;
  let closers: (() => Promise<unknown>)[];

  beforeAll(async () => {
    web = await startCyclicSite();
    const discovered = await discoverSite({ url: `${web.baseUrl}/`, allowLocalhost: true, useHeadless: false });
    const published = { robotsReadAt: new Date().toISOString(), rules: [] };
    home = { ...discovered, slug: SLUG, useHeadless: false, published };
  });

  afterAll(() => web.close());

  beforeEach(async () => {
    dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'web2mcp-explore-'));
    store = createBlueprintStore(dataDir);
    await store.saveSite(home);
    const executeToolFn = createDefaultToolExecutor(store);
    grower = createSiteGrower({ store, discoverSiteFn: discoverSite, executeToolFn, pauseMs: 0 });
    options = { store, executeToolFn, grower };
    closers = [];
    web.requests.clear();
    web.overrides.clear();
  });

  afterEach(async () => {
    await Promise.all(closers.map((close) => close()));
    await fsp.rm(dataDir, { recursive: true, force: true });
  });

  const load = async () => (await store.getSite(SLUG))!;
  const edit = (change: (site: SiteBlueprint) => Partial<SiteBlueprint>) =>
    store.mutateSite(SLUG, (site) => ({ ...site, ...change(site) }), {});
  const toolNames = async (client: Client) => (await client.listTools()).tools.map((tool) => tool.name);

  function countListChanges(client: Client) {
    const listChanged = vi.fn();
    client.setNotificationHandler(ToolListChangedNotificationSchema, listChanged);
    return listChanged;
  }

  async function connect(overrides: Partial<McpServerFactoryOptions> = {}) {
    const merged = { ...options, ...overrides };
    const server = createSiteMcpServer(await load(), merged);
    const client = new Client({ name: 'test', version: '1.0.0' });
    const listChanged = countListChanges(client);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    await client.connect(clientSide);
    closers.push(() => client.close());
    return { client, listChanged, sync: async () => syncSiteTools(server, await load(), merged) };
  }

  async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
    const result = await client.callTool({ name, arguments: args });
    const [{ text }] = result.content as { text: string }[];
    return { isError: result.isError ?? false, text, answer: JSON.parse(text) };
  }

  const explore = (client: Client, branch?: string) => call(client, 'explore_page', branch ? { branch } : {});

  async function readJson(client: Client, resource: string) {
    const { contents } = await client.readResource({ uri: `site://${SLUG}/${resource}` });
    return JSON.parse((contents[0] as { text: string }).text);
  }

  it('explore_page lists branches with no input', async () => {
    const { client } = await connect();
    const { isError, answer } = await explore(client);
    expect(isError).toBe(false);
    expect(answer.branches[0]).toEqual({
      branch: '/',
      state: 'live',
      pages: 1,
      tools: home.tools.map((tool) => tool.name),
    });
    expect(answer.branches).toContainEqual({ branch: '/cat/{slug}', state: 'unexplored', pages: 5, tools: [] });
    expect(JSON.stringify(answer)).not.toContain('/logout');
    expect(web.total()).toBe(0);
  });

  it('explore_page lists only what an agent can use', async () => {
    const { client } = await connect();
    await explore(client, '/item/{slug}');
    const { branch } = await grower.grow(SLUG, '/cat/{slug}', 'user');
    await grower.approve(SLUG, branch.id);
    await grower.setEnabled(SLUG, branch.id, false);
    const listed = (await explore(client)).answer.branches as { branch: string; state: string; tools: string[] }[];
    expect(listed).toContainEqual(
      expect.objectContaining({ branch: '/item/{slug}', state: 'pending', tools: ['get_item'] }),
    );
    expect(findBranch((await load()).tree!, '/copy')?.state).toBe('unexplored');
    expect(listed.map((entry) => entry.branch)).not.toContain('/copy');
    expect(listed.map((entry) => entry.branch)).not.toContain('/cat/{slug}');
    const { answer } = await explore(client, '/cat/{slug}');
    expect(answer).toEqual({ branch: '/cat/{slug}', state: 'live', note: expect.stringContaining('switched') });
  });

  it('explore_page and live tools follow the robots setting at once', async () => {
    const rules = [{ allow: false, path: '/cat/' }];
    await edit(({ published }) => ({ published: { ...published!, rules } }));
    const { client } = await connect();
    const listed = async () => (await explore(client)).answer.branches.map(({ branch }: { branch: string }) => branch);
    const { name } = home.tools.find(({ params }) => params.some((param) => param.in === 'url'))!;
    const open = (path: string) => call(client, name, { url: web.baseUrl + path });
    expect(await listed()).toContain('/cat/{slug}');
    expect((await open('/cat/a')).answer.error ?? '').not.toContain('robots.txt');
    expect(web.requests.get('/cat/a')).toBe(1);

    await store.updateSettings({ respectRobots: true });
    expect(await listed()).not.toContain('/cat/{slug}');
    expect(await explore(client, '/cat/{slug}')).toMatchObject({ isError: true });
    expect((await open('/cat/b')).answer).toMatchObject({ ok: false, error: expect.stringContaining('robots.txt') });
    expect(web.requests.has('/cat/b')).toBe(false);

    await store.updateSettings({ respectRobots: false });
    expect(await listed()).toContain('/cat/{slug}');
    expect((await explore(client, '/cat/{slug}')).answer).toMatchObject({ state: 'pending' });
  });

  it('explore_page maps a site without a tree once, as an agent', async () => {
    await edit(() => ({ tree: undefined }));
    web.overrides.set('/', { status: 404, html: 'Not found' });
    const { client } = await connect();
    expect((await explore(client)).isError).toBe(true);
    const failedRequests = web.total();
    expect((await explore(client)).answer.error).toContain('within the last hour');
    expect(web.total()).toBe(failedRequests);

    web.overrides.clear();
    web.requests.clear();
    await grower.start(SLUG);
    await edit(() => ({ tree: undefined }));
    web.requests.clear();
    const first = await explore(client);
    expect(first.answer.branches.length).toBeGreaterThan(5);
    expect(await explore(client)).toEqual(first);
    expect(web.requests.get('/')).toBe(1);
  });

  it('explore_page proposes by default', async () => {
    const { client } = await connect();
    const before = await client.listTools();
    const { isError, text, answer } = await explore(client, `${web.baseUrl}/cat/b`);
    expect(isError).toBe(false);
    expect(answer).toMatchObject({ branch: '/cat/{slug}', state: 'pending', tools: ['list_cat'] });
    expect(answer.sampleItems).toHaveLength(3);
    expect(answer.note).toContain('approve');
    expect(text).not.toMatch(/urlTemplate|selector|fingerprint/i);
    expect(await client.listTools()).toEqual(before);
    expect(findBranch((await load()).tree!, '/cat/{slug}')?.grownBy).toBe('agent');
  });

  it('explore_page in auto mode makes the tool callable', async () => {
    await edit(() => ({ agentGrowth: 'auto' }));
    const { client, listChanged } = await connect();
    const { answer } = await explore(client, '/cat/{slug}');
    expect(answer).toMatchObject({ state: 'live', tools: ['list_cat'] });
    expect(await toolNames(client)).toContain('list_cat');
    expect(listChanged).toHaveBeenCalledTimes(1);
    expect((await call(client, 'list_cat', { slug: 'c' })).answer).toMatchObject({ ok: true, itemCount: 6 });
    const codeMode = await explore((await connect({ codeMode: true })).client, '/cat/{slug}');
    expect(codeMode.answer.note).toContain('execute_code');
  });

  it('explore_page explains every other outcome', async () => {
    const { client } = await connect();
    expect((await explore(client, '/old')).answer).toMatchObject({ state: 'duplicate', duplicateOf: '/' });
    expect((await explore(client, '/blank1')).answer).toMatchObject({ state: 'empty', tools: [] });
    const failed = (await explore(client, '/members')).answer;
    expect(failed).toMatchObject({ state: 'failed', error: 'The page needs sign-in' });
    const split = (await explore(client, '/mix/{slug}')).answer;
    expect(split.state).toBe('split');
    expect(split.branches).toHaveLength(5);
    expect(split.branches[0]).toEqual({ branch: '/mix/a', state: 'unexplored', pages: 1, tools: [] });
  });

  it('explore_page is absent when agent growth is off or no grower is given', async () => {
    expect(await toolNames((await connect()).client)).toContain('explore_page');
    expect(await toolNames((await connect({ codeMode: true })).client)).toEqual([
      'describe_tools',
      'execute_code',
      'explore_page',
    ]);
    expect(await toolNames((await connect({ grower: undefined })).client)).not.toContain('explore_page');
    await edit(() => ({ agentGrowth: 'off' }));
    expect(await toolNames((await connect()).client)).not.toContain('explore_page');
    expect(await toolNames((await connect({ codeMode: true })).client)).not.toContain('explore_page');
  });

  it('a site tool named explore_page keeps its name', async () => {
    const own = { ...home.tools[0], name: 'explore_page', description: 'The own tool of the site' };
    const { client, sync } = await connect();
    await edit(({ tools }) => ({ tools: [...tools, own] }));
    await sync();
    const { tools } = await client.listTools();
    expect(tools.filter(({ name }) => name === 'explore_page').map(({ description }) => description)).toEqual([
      `${own.description}. ${TRUST_NOTE}`,
    ]);
    expect((await call(client, 'explore_page')).answer).toMatchObject({ ok: true, toolName: 'explore_page' });
  });

  it('switching agent growth off reaches an open session', async () => {
    const { client, sync } = await connect();
    await edit(() => ({ agentGrowth: 'off' }));
    for (const branch of [undefined, '/', '/cat/{slug}']) {
      const { isError, answer } = await explore(client, branch);
      expect(isError).toBe(true);
      expect(answer.error).toBe('Agent growth is off for this site');
    }
    expect(web.total()).toBe(0);
    await sync();
    expect(await toolNames(client)).not.toContain('explore_page');
    await edit(() => ({ agentGrowth: 'propose' }));
    await sync();
    expect(await toolNames(client)).toContain('explore_page');
  });

  it('a limit is a readable tool error', async () => {
    await edit(({ tree }) => ({
      tree: [
        ...tree!,
        ...Array.from({ length: TREE_LIMITS.agentPerHour }, (_, index) => ({
          ...tree![1],
          id: `fake_${index}`,
          pattern: `/fake/${index}`,
          state: 'empty' as const,
          grownBy: 'agent' as const,
          exploredAt: new Date().toISOString(),
        })),
      ],
    }));
    const { client } = await connect();
    const { isError, answer } = await explore(client, '/cat/{slug}');
    expect(isError).toBe(true);
    expect(answer.error).toBe('Agents may explore 10 branches an hour per site');
    expect(web.total()).toBe(0);
  });

  describe('saved request headers', () => {
    const COOKIE = 'sid=FAKE-COOKIE-7x3q; theme=FAKE-THEME-7x3q';
    const CUSTOM = 'FAKE-CUSTOM-7x3q';
    const leak = `sent ${COOKIE}, ${JSON.stringify(`FAKE-LINE-7x3q\nFAKE-BREAK-7x3q`)} and ${CUSTOM}`;
    const headers = { Cookie: COOKIE, 'X-Shop-Key': CUSTOM, 'X-Token': 'FAKE-LINE-7x3q\nFAKE-BREAK-7x3q' };
    const runCode = (client: Client, code: string) => call(client, 'execute_code', { code });

    async function readEverything(client: Client): Promise<string> {
      const { tools } = await client.listTools();
      const { resources } = await client.listResources();
      const answers: unknown[] = [tools, resources, client.getServerVersion()];
      for (const { uri } of resources) answers.push(await client.readResource({ uri }));
      for (const { name } of tools.filter((tool) => tool.name !== 'execute_code')) {
        answers.push(await client.callTool({ name, arguments: { query: 'x' } }));
      }
      for (const branch of ['/cat/{slug}', '/item/{slug}', '/nope']) answers.push(await explore(client, branch));
      return JSON.stringify(answers);
    }

    it('appear in no MCP answer', async () => {
      const captured = { url: `${web.baseUrl}/api`, method: 'POST', statusCode: 200, contentType: 'application/json' };
      const capturedApis = [{ ...captured, requestHeaders: { 'x-page': 'FAKE-PAGE-7x3q' } }];
      await edit(({ tools, tree }) => ({
        headers,
        capturedApis,
        name: `Shop ${CUSTOM}`,
        description: leak,
        lastError: leak,
        tools: tools.map((tool) => ({ ...tool, description: leak })),
        tree: tree!.map((branch) => {
          const known = { ...branch, exploredAt: new Date().toISOString() };
          if (branch.pattern === '/cat/{slug}') return { ...known, state: 'failed' as const, error: leak };
          if (branch.pattern !== '/item/{slug}') return branch;
          return { ...known, state: 'pending' as const, sampleItems: [{ title: leak }] };
        }),
      }));
      await store.appendHealEvent({
        id: 'heal_1',
        siteId: home.id,
        toolName: home.tools[0].name,
        timestamp: new Date().toISOString(),
        status: 'failed',
        confidence: 0,
        fromVersion: 1,
        triggerReason: leak,
        diffs: [],
        attempts: [],
        durationMs: 1,
      });
      const received: unknown[] = [];
      const answering: McpServerFactoryOptions['executeToolFn'] = async (site) => {
        received.push(site.headers);
        const data = [{ title: 'Plain title', note: leak }];
        return { ok: false, healed: false, itemCount: 1, data, capturedApis, error: leak } as unknown as ExecutionResult;
      };
      const throwing: McpServerFactoryOptions['executeToolFn'] = async () => {
        throw new Error(leak);
      };
      for (const executeToolFn of [answering, throwing]) {
        const standard = await readEverything((await connect({ executeToolFn })).client);
        expect(standard).not.toContain('7x3q');
        expect(standard).toContain('[hidden header]');
        const { client } = await connect({ executeToolFn, codeMode: true });
        expect(await readEverything(client)).not.toContain('7x3q');
        const { text } = await runCode(
          client,
          `const result = await site.${home.tools[0].name}({});
          console.log(result);
          return [...JSON.stringify(result)].join('-');`,
        );
        expect(text).not.toContain('7x3q');
        expect(text).not.toContain('7-f-3-a');
        expect(text).toContain('[hidden header]');
        expect(text.includes('P-l-a-i-n')).toBe(executeToolFn === answering);
      }
      expect(received).toContainEqual(headers);
    });

    it('are not quoted by real errors', async () => {
      await edit(() => ({ headers: { cookie: 'sid=top\nsecret' } }));
      await createSessionVault(dataDir).saveSession(home.id, {
        cookies: [{ name: 'login', value: 'hush', domain: '127.0.0.1', path: '/', expires: -1 }],
        origins: [],
      });
      const [{ name }] = home.tools;
      const { client } = await connectOverHttp();
      const tool = await call(client, name);
      expect(tool.isError).toBe(true);
      expect(tool.answer.error).toContain('[hidden header] is an invalid header value');
      const { client: codeClient } = await connect({ codeMode: true });
      const code = await runCode(codeClient, `const r = await site.${name}({}); console.log(r.error); return r;`);
      expect(code.answer.result.error).toContain('is an invalid header value');
      const failed = await explore(client, '/cat/{slug}');
      expect(failed.answer).toMatchObject({ state: 'failed', error: expect.stringContaining('[hidden header]') });
      await edit(() => ({ tree: undefined }));
      const unmapped = await explore(client);
      expect(unmapped.isError).toBe(true);
      expect([tool, code, failed, unmapped].map(({ text }) => text).join()).not.toMatch(/top|secret|hush/);
    });

    it('and session cookies stay out of errors on a site without saved headers', async () => {
      const executeToolFn = async () => {
        throw new TypeError('Headers.append: "login=FAKE-1\nFAKE-2" is an invalid header value.');
      };
      const { answer } = await call((await connect({ executeToolFn })).client, home.tools[0].name);
      expect(answer.error).toBe('Headers.append: [hidden header] is an invalid header value.');
    });

    const LONG = `FAKE${'aB3x'.repeat(50)}`;
    const ENCODED = 'FAKE%2Babc%2F12345%3D%3D';
    const credentials: [string, Record<string, string>, unknown, string][] = [
      ['a cookie without its name', { Cookie: 'sid=FAKE-1111; csrf=FAKE-2222' }, 'token FAKE-2222', 'FAKE-2222'],
      ['a cookie in a link', { Cookie: 'csrf=FAKE-2222' }, '/cat/a?t=FAKE-2222&page=2', 'FAKE-2222'],
      ['a letters-only token', { Authorization: 'Bearer FAKEtokenLetters' }, 'bad FAKEtokenLetters', 'FAKEtokenLetters'],
      ['a basic login', { Authorization: 'Basic dXNlcjpwYXNz' }, 'bad dXNlcjpwYXNz', 'dXNlcjpwYXNz'],
      ['a token with a slash', { Authorization: 'Bearer FAKEabc/Def.x-9' }, 'bad FAKEabc/Def.x-9', 'FAKEabc'],
      ['a shortened token', { 'X-Api-Key': LONG }, `/a?t=${LONG.slice(0, 112)}...`, 'FAKE'],
      ['a percent-encoded key', { 'X-Api-Key': 'FAKE+abc/12345==' }, `/login?k=${ENCODED}`, ENCODED],
      ['a percent-decoded cookie', { Cookie: `csrf=${ENCODED}` }, 'token FAKE+abc/12345==', 'FAKE'],
      ['an object key', { 'X-Api-Key': 'FAKE-KEY-1' }, { 'FAKE-KEY-1': { quota: 1 } }, 'FAKE-KEY-1'],
      ['a number', { 'X-Api-Key': '918273645546' }, { key: 918273645546 }, '918273645546'],
      ['quotes in JSON text', { Cookie: 'p={"u":"FAKE-12"}; q=1' }, JSON.stringify({ c: '{"u":"FAKE-12"}' }), 'FAKE-12'],
      ['a quoted cookie', { Cookie: 'csrf="FAKE-2222"' }, 'token FAKE-2222', 'FAKE-2222'],
      [
        'a shortened token that starts like another cookie',
        { Cookie: `uid=10023456; token=10023456-${LONG}` },
        `/a?t=10023456-${LONG.slice(0, 100)}...`,
        'FAKE',
      ],
      ['a shortened token after its own start', { 'X-Api-Key': 'FAKE-1234-MORE-AND-LONGER' }, 'FAKE-123 FAKE-1234-MORE...', 'MORE'],
      ['lower-case percent codes', { 'X-Api-Key': 'FAKE+abc/1234' }, 'k=FAKE%2babc%2f1234', '1234'],
      ['a plus for a space', { 'X-Api-Key': 'FAKE a/1234' }, 'k=FAKE+a%2F1234', '1234'],
      ['escaped slashes', { 'X-Api-Key': 'FAKE/abc/1234' }, 'FAKE\\/abc\\/1234', '1234'],
      ['a collapsed line break', { Cookie: 'sid=FAKE-1\nFAKE-2' }, 'sid=FAKE-1 FAKE-2', 'FAKE'],
    ];

    it.each(credentials)('mask %s', async (_form, saved, note, secret) => {
      const text = typeof note === 'string' ? note : JSON.stringify(note);
      await edit(({ tools: [first, ...rest] }) => ({
        headers: saved,
        lastError: text,
        tools: [
          {
            ...first,
            fields: first.fields.map((field) => ({
              ...field,
              fingerprint: { ...field.fingerprint, sampleValues: [text] },
            })),
          },
          ...rest,
        ],
      }));
      const executeToolFn = async () => ({ ok: true, data: [{ title: 'Plain', note }] }) as unknown as ExecutionResult;
      const { client } = await connect({ executeToolFn });
      const { client: codeClient } = await connect({ executeToolFn, codeMode: true });
      const [{ name }] = home.tools;
      const answers = [
        (await call(client, name)).text,
        (await runCode(codeClient, `return (await site.${name}({})).data`)).text,
        JSON.stringify(await readJson(client, 'spec')),
        JSON.stringify(await readJson(client, 'health')),
      ];
      for (const answer of answers) {
        expect(answer).not.toContain(secret);
        expect(answer).toContain('[hidden header]');
      }
    });

    it('leave website data alone unless they are credentials, but not error text', async () => {
      const data = [
        {
          from: 'Ships from the United Kingdom',
          published: '2022-11-28',
          opened: '2026-12-30T10:00:00Z',
          error: 'Not sold in the United Kingdom',
          url: 'https://s.test/home-garden/item/1?currency=EUR&since=2026-01-02&shop=garden_tools',
        },
      ];
      await edit(() => ({
        headers: {
          'X-Country': 'United Kingdom',
          'X-Api-Version': '2022-11-28',
          'X-Store': 'home-garden',
          Cookie: 'currency=EUR; since=2026-01-02; seen=2026-12-30T10:00:00Z; shop=garden_tools; from=https%3A%2F%2Fs.test%2Fhome-garden',
        },
        description: 'Ships from the United Kingdom',
      }));
      const error = 'Refused "United Kingdom" since 2022-11-28';
      const { client } = await connect({
        executeToolFn: async () => ({ ok: false, data, error }) as unknown as ExecutionResult,
      });
      const { answer } = await call(client, home.tools[0].name);
      expect(answer.data).toEqual(data);
      expect(answer.error).toBe('Refused "[hidden header]" since [hidden header]');
      expect((await readJson(client, 'spec')).description).toBe('Ships from the United Kingdom');
    });

    it('that are short credentials are hidden in error text only', async () => {
      await edit(() => ({ headers: { Authorization: 'Bearer FAKE-12', Cookie: 'pin=90210' } }));
      const note = 'Rejected FAKE-12 and 90210';
      const { client } = await connect({
        executeToolFn: async () => ({ ok: false, data: [{ note }], error: note }) as unknown as ExecutionResult,
      });
      const { answer } = await call(client, home.tools[0].name);
      expect(answer).toMatchObject({ data: [{ note }], error: 'Rejected [hidden header] and [hidden header]' });
    });

    it('never rename tools, params, fields or branches', async () => {
      const [{ name }] = home.tools;
      const params = [{ name: 'search_term', type: 'string' as const, description: 'Words', required: false }];
      await edit(({ tools: [first, ...rest], tree }) => {
        const fields = first.fields.map((field, index) => (index ? field : { ...field, name: 'item_title' }));
        const proposedTools = [{ ...first, name: 'list_proposed' }];
        return {
          tools: [{ ...first, params, fields }, ...rest],
          tree: tree!.map((branch) =>
            branch.pattern === '/item/{slug}' ? { ...branch, state: 'pending' as const, proposedTools } : branch,
          ),
        };
      });
      const { client } = await connect();
      const read = async (reader: Client) => [
        await reader.listTools(),
        (await explore(reader)).answer,
        (await readJson(reader, 'spec')).tools,
      ];
      const before = await read(client);
      await edit(() => ({
        headers: {
          'X-Section': name,
          'X-Tool-Key': name,
          'X-Param-Key': 'search_term',
          'X-Field-Key': 'item_title',
          'X-Proposed-Key': 'list_proposed',
          'X-Branch-Key': '/cat/{slug}',
          Cookie: `last=${name}`,
        },
      }));
      expect(await read((await connect()).client)).toEqual(before);
    });

    it('that are short or common leave ordinary text alone', async () => {
      const { client } = await connect({
        executeToolFn: async (site) =>
          ({
            ok: false,
            data: [{ title: 'electronics', url: `${web.baseUrl}/item/1` }],
            error: `Got 1 of 10 items in "en" from ${site.slug} at ${site.url}`,
          }) as unknown as ExecutionResult,
      });
      const read = async () => [
        await client.listTools(),
        await explore(client),
        (await readJson(client, 'spec')).tools,
        (await call(client, home.tools[0].name)).answer,
      ];
      const before = await read();
      await edit(() => ({
        headers: {
          'X-Flag': '1',
          'X-Token': 'en',
          'X-Section': 'electronics',
          'X-Site-Key': SLUG,
          Referer: `${web.baseUrl}/`,
        },
      }));
      expect(await read()).toEqual(before);
    });

    it('appear in no REST tool answer', async () => {
      await edit(() => ({ headers }));
      const [{ name }] = home.tools;
      const capturedApis = [{ url: '/api', requestHeaders: { 'x-page': 'FAKE-PAGE-7x3q' } }];
      const answered = { ok: false, errorKind: 'auth_expired', data: [{ title: 'Plain', note: leak }], capturedApis, error: leak };
      const received: unknown[] = [];
      const outcomes: [number, () => ExecutionResult][] = [
        [401, () => answered as unknown as ExecutionResult],
        [502, () => { throw new Error(leak); }],
        [403, () => { throw new UnsafeUrlError(leak); }],
      ];
      for (const [status, outcome] of outcomes) {
        const { webApp, baseUrl } = await connectOverHttp({
          executeToolFn: async (site) => {
            received.push(site.headers);
            return outcome();
          },
        });
        const emit = vi.spyOn(webApp.eventBus, 'emit');
        const post = async (route: string, body: unknown = {}) => {
          const response = await fetch(`${baseUrl}${route}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          });
          return { status: response.status, text: await response.text() };
        };
        const answers = [
          await post(`/api/v1/${SLUG}/${name}`),
          await post(`/api/sites/${SLUG}/tools/${name}/invoke`),
          await post(`/api/sites/${SLUG}/code-mode/execute`, {
            code: `const result = await site.${name}({}); console.log(result); return result;`,
          }),
        ];
        expect(answers.map((answer) => answer.status)).toEqual([status, status, 200]);
        for (const { text } of answers) {
          expect(text).not.toContain('7x3q');
          expect(text).toContain('[hidden header]');
          expect(text.includes('Plain')).toBe(status === 401);
        }
        if (status === 401) expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: 'auth_expired' }));
      }
      expect(received).toEqual(Array.from({ length: 9 }, () => headers));
    });

    it('appear in no exported file', async () => {
      const saved = { ...headers, 'X-Shop.Key': 'FAKE-OTHER-7x3q', 'X-Plain': 'FAKE-PLAIN-7x3q', 'X-Set': '${WEB2MCP_HEADER_X_PLAIN}' };
      await edit(({ tools: [first, ...rest] }) => ({
        headers: saved,
        description: leak,
        lastError: `${leak} and FAKE-PLAIN-7x3q`,
        capturedApis: [
          {
            url: `${web.baseUrl}/api`,
            method: 'GET',
            statusCode: 200,
            contentType: 'application/json',
            requestHeaders: { accept: 'FAKE-PAGE-7x3q' },
            sampleItems: [{ note: leak }],
          },
        ],
        tools: [{ ...first, description: leak }, ...rest],
      }));
      const { baseUrl } = await connectOverHttp();
      const response = await fetch(`${baseUrl}/api/sites/${SLUG}/export-bundle`);
      const bundle = (await response.json()) as PortableExportBundle;
      expect(JSON.stringify(bundle)).not.toContain('7x3q');
      const file = (name: string) => bundle.files.find(({ path }) => path === name)!.content;
      const variables = {
        Cookie: 'WEB2MCP_HEADER_COOKIE',
        'X-Shop-Key': 'WEB2MCP_HEADER_X_SHOP_KEY',
        'X-Token': 'WEB2MCP_HEADER_X_TOKEN',
        'X-Shop.Key': 'WEB2MCP_HEADER_X_SHOP_KEY_2',
        'X-Plain': 'WEB2MCP_HEADER_X_PLAIN_2',
        'X-Set': 'WEB2MCP_HEADER_X_PLAIN',
      };
      const exported = JSON.parse(file('blueprint.json'));
      expect(exported.headers).toEqual(
        Object.fromEntries(Object.entries(variables).map(([name, variable]) => [name, `\${${variable}}`])),
      );
      expect(exported.capturedApis[0]).not.toHaveProperty('requestHeaders');
      expect(exported.capturedApis[0].sampleItems[0].note).toContain('[hidden header]');
      expect(bundle.files.map(({ path }) => path)).not.toContain('.env');
      expect(JSON.parse(file('package.json')).engines.node).toBe('>=20.12.0');
      expect(file('README.md')).not.toContain('<SET_VALUE>');
      expect(bundle.redactedHeaders).toEqual(Object.keys(variables));
      expect([...bundle.envVars].sort()).toEqual(Object.values(variables).sort());
      for (const [name, variable] of Object.entries(variables)) {
        expect(file('README.md')).toContain(`- \`${name}\` -> \`${variable}\`\n`);
        expect(file('.env.example')).toContain(`\n${variable}=\n`);
      }
    });

    it('appear in no OpenAPI document, which keeps its names and addresses', async () => {
      const { baseUrl } = await connectOverHttp();
      const read = async () => {
        const document = await (await fetch(`${baseUrl}/api/sites/${SLUG}/openapi.json`)).json();
        return { ...document, info: { ...document.info, version: '1' } };
      };
      const param = { name: 'words', queryParamName: 'search_words', type: 'string' as const, required: false };
      const write = (text: string, saved: Record<string, string>) =>
        edit(({ tools: [first, ...rest] }) => ({
          headers: saved,
          name: `Shop ${text}`,
          description: text,
          tools: [
            {
              ...first,
              description: text,
              params: [{ ...param, description: text, defaultValue: text }],
              fields: first.fields.map((field) => ({ ...field, description: text })),
              requestBodyTemplate: { [text]: text },
            },
            ...rest,
          ],
        }));
      await write('[hidden header]', {});
      const expected = await read();
      await write('FAKE-CUSTOM-7x3q', {
        ...headers,
        'X-Tool-Key': home.tools[0].name,
        'X-Param-Key': 'search_words',
        'X-Host-Key': '127.0.0.1',
      });
      expect(await read()).toEqual(expected);
      expect(JSON.stringify(expected)).toContain('[hidden header]');
    });

    async function exportServer(
      headers: Record<string, string>,
      addTools: (first: ToolSpec, origin: string) => ToolSpec[] = () => [],
    ) {
      const received: http.IncomingHttpHeaders[] = [];
      const shop = http.createServer((req, res) => {
        received.push(req.headers);
        const [, folder, name] = req.url!.split('/');
        const value = String(req.headers[name] ?? req.headers['x-shop']);
        if (folder === 'moved') res.writeHead(302, { location: `${value.split(/[ =]/).at(-1)}:x` });
        res.end(value);
      });
      await new Promise<void>((resolve) => shop.listen(0, '127.0.0.1', resolve));
      closers.push(() => new Promise((resolve) => shop.close(resolve)));
      const origin = `http://127.0.0.1:${(shop.address() as { port: number }).port}`;
      const site = JSON.parse(JSON.stringify(home).replaceAll(web.baseUrl, origin)) as SiteBlueprint;
      const outDir = await fsp.mkdtemp(path.resolve('dist', 'export-test-'));
      closers.push(() => fsp.rm(outDir, { recursive: true, force: true }));
      const tools = [...site.tools, ...addTools(site.tools[0], origin)];
      await writePortableExportToDir({ ...site, tools, headers }, outDir);

      const stderr: string[] = [];
      const protocolErrors = vi.fn();
      const run = async (env: Record<string, string>, tool = home.tools[0].name) => {
        const client = new Client({ name: 'test', version: '1.0.0' });
        client.onerror = protocolErrors;
        const transport = new StdioClientTransport({
          command: process.execPath,
          args: [path.join(outDir, 'server.mjs')],
          env: { ...getDefaultEnvironment(), ...env },
          cwd: dataDir,
          stderr: 'pipe',
        });
        transport.stderr!.on('data', (chunk) => stderr.push(String(chunk)));
        await client.connect(transport);
        closers.unshift(() => client.close());
        return call(client, tool);
      };
      return { outDir, received, stderr, protocolErrors, run };
    }

    it('are left out or hidden by an exported server', async () => {
      const { received, run } = await exportServer({ Cookie: COOKIE, 'X-Shop': CUSTOM });
      await run({ WEB2MCP_HEADER_X_SHOP: CUSTOM });
      expect(received).toHaveLength(1);
      expect(received[0]['x-shop']).toBe(CUSTOM);
      expect(received[0]).not.toHaveProperty('cookie');

      const broken = await run({ WEB2MCP_HEADER_X_SHOP: CUSTOM, WEB2MCP_HEADER_COOKIE: 'sid=FAKE-1-7x3q\nFAKE-2-7x3q' });
      expect(broken.isError).toBe(true);
      expect(broken.answer.error).toContain('[hidden header] is an invalid header value');
      expect(broken.text).not.toContain('7x3q');
      expect(received).toHaveLength(1);
    });

    it('are not quoted by an exported server that gets them back from the site', async () => {
      const saved = {
        Authorization: 'Bearer fake-tok-123456',
        Cookie: 'theme=dark; sid=fake-sid-4411',
        'X-Api-Key': 'fake-1234',
        'X-Token': 'fake-1234-moresecret',
      };
      const names = Object.keys(saved).map((name) => name.toLowerCase());
      const { run } = await exportServer(saved, (first, origin) =>
        names.flatMap((name) => [
          { ...first, name: `json_${name}`, sourceMode: 'json_api', urlTemplate: `${origin}/echo/${name}` },
          { ...first, name: `moved_${name}`, urlTemplate: `${origin}/moved/${name}` },
        ]),
      );
      const env = Object.fromEntries(
        Object.entries(saved).map(([name, value]) => [
          `WEB2MCP_HEADER_${name.toUpperCase().replaceAll('-', '_')}`,
          value,
        ]),
      );
      for (const name of names) {
        const { answer } = await run(env, `json_${name}`);
        expect(answer).toMatchObject({ ok: false, error: 'Upstream JSON API response could not be parsed as JSON' });
        expect((await run(env, `moved_${name}`)).answer.error).toBe('Unsupported protocol "[hidden header]:"');
      }
    }, 60_000);

    it('make an exported server refuse tools whose request contained one', async () => {
      const store = 'NewYork-5th';
      const { outDir, received, run } = await exportServer({ Cookie: `store=${store}` }, (first, origin) => {
        const post = { ...first, method: 'POST' as const, sourceMode: 'json_api' as const, urlTemplate: `${origin}/api` };
        const param = { name: 'shop', type: 'string' as const, description: 'Shop', required: false, in: 'query' as const };
        return [
          { ...first, name: 'by_address', urlTemplate: `${origin}/stores/${store}` },
          { ...post, name: 'by_json_address', urlTemplate: `${origin}/api/${store}` },
          { ...post, name: 'by_body', requestBodyTemplate: { filter: { store } } },
          { ...post, name: 'by_body_key', requestBodyTemplate: { [store]: true } },
          { ...first, name: 'by_default', params: [{ ...param, defaultValue: store }] },
        ];
      });
      const refused = ['by_address', 'by_json_address', 'by_body', 'by_body_key', 'by_default'];
      const readme = await fsp.readFile(path.join(outDir, 'README.md'), 'utf8');
      const section = readme.split('## Tools to Complete')[1].split('## ')[0];
      expect([...section.matchAll(/^- `(.+)`$/gm)].map(([, name]) => name)).toEqual(refused);
      for (const name of refused) {
        const { isError, answer } = await run({}, name);
        expect(isError).toBe(true);
        expect(answer.error).toContain('saved header value');
        expect(answer.error).toContain('blueprint.json');
      }
      expect(received).toHaveLength(0);

      const blueprintFile = path.join(outDir, 'blueprint.json');
      const exported = await fsp.readFile(blueprintFile, 'utf8');
      expect(exported).not.toContain(store);
      await fsp.writeFile(blueprintFile, exported.replaceAll('[hidden header]', store));
      await run({}, 'by_address');
      expect(received).toHaveLength(1);
    }, 30_000);

    it('are read from the .env file beside an exported server', async () => {
      const saved = { Cookie: COOKIE, 'X-Shop': CUSTOM, 'X-Token': 'FAKE-TOKEN-7x3q' };
      const { outDir, received, stderr, protocolErrors, run } = await exportServer(saved);
      expect(await fsp.readdir(outDir)).not.toContain('.env');
      const filled = (await fsp.readFile(path.join(outDir, '.env.example'), 'utf8'))
        .replace('HEADER_COOKIE=', 'HEADER_COOKIE=sid=FAKE-FILE-7x3q; theme=dark')
        .replace('HEADER_X_SHOP=', 'HEADER_X_SHOP=FAKE-FILE-7x3q');
      await fsp.writeFile(path.join(outDir, '.env'), filled);
      await fsp.writeFile(path.join(dataDir, '.env'), 'WEB2MCP_HEADER_X_TOKEN=FAKE-ELSEWHERE-7x3q');

      await run({ WEB2MCP_HEADER_X_SHOP: CUSTOM });
      expect(received[0]).toMatchObject({ cookie: 'sid=FAKE-FILE-7x3q; theme=dark', 'x-shop': CUSTOM });
      expect(received[0]).not.toHaveProperty('x-token');
      await vi.waitFor(() => expect(stderr.join('')).toContain('ready'));
      const unset = stderr.join('').split('\n').filter((line) => line.includes('WEB2MCP_HEADER_'));
      expect(unset).toEqual([expect.stringContaining('WEB2MCP_HEADER_X_TOKEN is not set')]);
      expect(stderr.join('')).not.toContain('7x3q');
      expect(protocolErrors).not.toHaveBeenCalled();
    });

    it("go only to the site's own host", async () => {
      const saved = { Cookie: 'sid=FAKE-COOKIE-7x3q', 'X-Shop-Key': CUSTOM };
      await edit(() => ({ url: 'https://shop.example/', origin: 'https://shop.example', headers: saved }));
      const { baseUrl } = await connectOverHttp();
      const realFetch = globalThis.fetch;
      const post = async (route: string, body: unknown = {}) => {
        const response = await realFetch(`${baseUrl}/api/sites/${SLUG}/${route}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        expect(response.ok).toBe(true);
        return response.json();
      };
      const sent: [string, boolean, boolean][] = [];
      const lookup = vi.spyOn(dns.promises, 'lookup');
      lookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as never);
      const fetched = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const request = new Headers(init?.headers);
        const matches = Object.entries(saved).map(([name, value]) => request.get(name) === value);
        sent.push([String(input), matches[0], matches[1]]);
        if (!String(input).endsWith('/api')) return new Response('<h1>Lamp</h1>', { headers: { 'content-type': 'text/html' } });
        return Response.json([{ id: 1, title: 'Lamp' }, { id: 2, title: 'Desk' }]);
      });
      try {
        for (const [host, own] of [['https://shop.example', true], ['https://other.example', false]] as const) {
          sent.length = 0;
          const { tool } = await post('tools/from-api', { apiUrl: `${host}/api` });
          await post(`tools/${tool.name}/invoke`);
          await post('picker/snapshot', { url: `${host}/a` });
          await post('picker/preview-selector', { url: `${host}/b`, fieldSelector: 'h1' });
          expect(sent).toEqual(['/api', '/api', '/a', '/b'].map((page) => [host + page, own, own]));
        }
      } finally {
        fetched.mockRestore();
        lookup.mockRestore();
      }
    });

    it.each([
      ['another host', 'https://shop.example', 'https://other.example', false],
      ['a subdomain', 'https://shop.example', 'https://login.shop.example', false],
      ['another port', 'https://shop.example', 'https://shop.example:8443', false],
      ['http', 'https://shop.example', 'http://shop.example', false],
      ['https', 'http://shop.example', 'https://shop.example', true],
      ['www', 'https://shop.example', 'https://www.shop.example', true],
      ['the name without www', 'https://www.shop.example', 'https://shop.example', true],
    ])('after a redirect to %s', async (_name, from, to, kept) => {
      const saved = { Cookie: 'sid=FAKE-COOKIE-7x3q' };
      const cards = [1, 2, 3].map((id) => `<li class="card"><h2><a href="/item/${id}">Lamp ${id}</a></h2><p>$${id}.00</p></li>`);
      const html = `<ul>${cards.join('')}</ul>`;
      const api = { url: `${to}/api`, method: 'GET', statusCode: 200, contentType: 'application/json', itemCountHint: 2 };
      for (const useHeadless of [false, true]) {
        const sent = new Map<string, boolean>();
        const note = (url: string, headers?: HeadersInit) => sent.set(url, sent.get(url) || new Headers(headers).has('cookie'));
        const site = await discoverSite({
          url: `${from}/`,
          headers: saved,
          useHeadless,
          lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
          fetchImpl: async (input, init) => {
            const url = String(input);
            note(url, init?.headers);
            if (url === `${from}/`) return new Response(null, { status: 302, headers: { location: `${to}/` } });
            if (url === api.url) return Response.json([{ id: 1, title: 'Lamp' }, { id: 2, title: 'Desk' }]);
            return new Response(html, { headers: { 'content-type': 'text/html' } });
          },
          headlessAdapter: {
            fetchHtml: async (url, options) => {
              note(url, options.headers);
              return { html, finalUrl: url.replace(from, to), statusCode: 200, capturedApis: [{ ...api }] };
            },
          },
        });
        expect(sent.get(`${from}/`)).toBe(true);
        expect(sent.get(`${to}/item/1`)).toBe(kept);
        expect(sent.get(api.url)).toBe(useHeadless ? kept : undefined);
        expect(site.origin).toBe(to);
        expect(site.headers).toEqual(kept ? saved : undefined);
      }
    });

    it('go to the same host only when the command line refreshes a site', async () => {
      const cookies: (string | undefined)[] = [];
      const other = http.createServer((req, res) => {
        cookies.push(req.headers.cookie);
        res.writeHead(200, { 'content-type': 'text/html' }).end('<h1>Other shop</h1>');
      });
      await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve));
      closers.push(() => new Promise((resolve) => other.close(resolve)));
      const address = `http://127.0.0.1:${(other.address() as { port: number }).port}/`;
      const cli = path.resolve('dist', 'cli', 'index.js');
      const refresh = async (...target: string[]) => {
        const flags = ['--refresh', '--print-config', '--allow-localhost', '--data-dir', dataDir];
        await promisify(execFile)(process.execPath, [cli, 'mcp', ...target, ...flags]);
        return (await store.getSite(home.id))!.headers;
      };
      const saved = { Cookie: 'sid=FAKE-COOKIE-7x3q' };

      await edit(() => ({ headers: saved, slug: '127-0-0-1' }));
      await expect(refresh(address)).rejects.toMatchObject({ code: 1 });
      expect(cookies.length).toBeGreaterThan(0);
      expect(cookies.every((cookie) => cookie === undefined)).toBe(true);

      cookies.length = 0;
      await store.mutateSite(home.id, (site) => ({ ...site, slug: 'own', url: address }), {});
      expect(await refresh('own')).toEqual(saved);
      expect(cookies[0]).toBe(saved.Cookie);
    }, 45000);

    it('stay in Studio', async () => {
      await edit(() => ({ headers }));
      const { webApp, baseUrl } = await connectOverHttp();
      const response = await fetch(`${baseUrl}/api/sites/${SLUG}`);
      expect(JSON.stringify(await response.json())).toContain(CUSTOM);
      expect((await webApp.store.getSite(SLUG))!.headers).toEqual(headers);
    });
  });

  it('the command line keeps the label Changes when it refreshes a site', async () => {
    const cli = path.resolve('dist', 'cli', 'index.js');
    const flags = ['--refresh', '--print-config', '--allow-localhost', '--data-dir', dataDir];
    await edit(({ tools }) => ({ tools: tools.map((tool) => ({ ...tool, effect: 'changes' })) }));
    const old = (await load()).tools;

    for (const [slug, ...args] of [[SLUG], [SLUG, '--slug', SLUG], ['renamed', '--slug', 'renamed']]) {
      await promisify(execFile)(process.execPath, [cli, 'mcp', SLUG, ...args, ...flags]);
      const [found] = await store.listSites();
      expect(found.slug).toBe(slug);
      expect(found.tools.map(({ name }) => name)).toEqual(old.map(({ name }) => name));
      expect(found.tools.map(({ id }) => id)).not.toEqual(old.map(({ id }) => id));
      expect(found.tools.map(({ effect }) => effect)).toEqual(old.map(() => 'changes'));
    }
  }, 45000);

  it('the command line does not refresh a site under the slug of another', async () => {
    const other = { ...(await load()), id: 'site_other', slug: 'other' };
    await store.saveSite(other);
    const before = await store.listSites();
    const cli = path.resolve('dist', 'cli', 'index.js');
    const flags = ['--slug', 'other', '--refresh', '--print-config', '--allow-localhost', '--data-dir', dataDir];

    await expect(promisify(execFile)(process.execPath, [cli, 'mcp', SLUG, ...flags])).rejects.toMatchObject({
      code: 1,
      stdout: '',
      stderr: 'Error: slug "other" belongs to another site.\n',
    });
    expect(await store.listSites()).toEqual(before);
  }, 45000);

  it.each([
    ['mcp <slug>', () => ['mcp', SLUG, '--refresh', '--print-config']],
    ['mcp <url>', () => ['mcp', home.url, '--refresh', '--print-config']],
    ['discover <url>', () => ['discover', home.url]],
    ['discover <url that redirects>', () => ['discover', `${web.baseUrl}/old`]],
  ])('%s updates the site that has the slug', async (_, command) => {
    const headers = { Cookie: 'sid=FAKE-COOKIE-7x3q' };
    await edit(({ tools }) => ({ name: 'My shop', headers, tools: tools.map((tool) => ({ ...tool, effect: 'changes' })) }));
    await createSessionVault(dataDir).saveSession(home.id, { cookies: [], origins: [] });
    const before = await load();
    const cli = path.resolve('dist', 'cli', 'index.js');
    const flags = ['--slug', SLUG, '--allow-localhost', '--data-dir', dataDir];

    const { stdout, stderr } = await promisify(execFile)(process.execPath, [cli, ...command(), ...flags]);
    const [site, ...others] = await store.listSites();
    expect(others).toEqual([]);
    expect(site).toMatchObject({ id: home.id, slug: SLUG, name: 'My shop', headers });
    expect(site.tools.map(({ name, effect }) => [name, effect])).toEqual(before.tools.map(({ name }) => [name, 'changes']));
    expect(site.tools[0].id).not.toBe(before.tools[0].id);
    expect(stderr).toContain(`loaded saved session for "${home.id}"`);
    expect(stdout).not.toContain(headers.Cookie);
  }, 45000);

  it.each([
    ['mcp', '--refresh', '--print-config'],
    ['discover'],
  ])('%s <url> leaves a slug to the site at another address', async (command, ...args) => {
    const before = await store.listSites();
    const cli = path.resolve('dist', 'cli', 'index.js');
    const flags = [...args, '--slug', SLUG, '--allow-localhost', '--data-dir', dataDir];

    await expect(
      promisify(execFile)(process.execPath, [cli, command, `${web.baseUrl}/copy`, ...flags]),
    ).rejects.toMatchObject({
      code: 1,
      stdout: '',
      stderr: expect.stringContaining(`Error: slug "${SLUG}" belongs to another site.\n`),
    });
    expect(await store.listSites()).toEqual(before);
  }, 45000);

  describe('when the command line refreshes a site', () => {
    const refresh = (target = SLUG, ...args: string[]) => {
      const cli = path.resolve('dist', 'cli', 'index.js');
      const flags = ['--refresh', '--print-config', '--allow-localhost', '--data-dir', dataDir];
      return promisify(execFile)(process.execPath, [cli, 'mcp', target, ...args, ...flags]);
    };

    it('keeps what the user set, added and approved', async () => {
      const { branch } = await grower.grow(SLUG, '/cat/{slug}', 'user');
      await grower.approve(SLUG, branch.id);
      await grower.setEnabled(SLUG, branch.id, false);
      await grower.grow(SLUG, '/mix/{slug}', 'user');
      const settings = { description: 'Mine', healPolicy: 'off', agentGrowth: 'off', mcpCodeMode: true } as const;
      const [list] = home.tools;
      await edit(({ tools }) => ({
        ...settings,
        tools: [
          ...tools.map((tool) => (tool.name === list.name ? { ...tool, cacheTtlSeconds: 60 } : tool)),
          { ...list, id: 'tool_own', name: 'own', containerSelector: '.own' },
        ],
      }));
      const before = await load();

      await refresh();
      const after = await load();
      expect(after).toMatchObject(settings);
      expect(after.tree).toEqual(before.tree);
      const [fresh, ...others] = after.tools;
      expect(fresh).toMatchObject({ name: list.name, cacheTtlSeconds: 60 });
      expect(fresh.id).not.toBe(list.id);
      const isKept = ({ name }: ToolSpec) => !home.tools.some((tool) => tool.name === name);
      expect(others.filter(isKept)).toEqual(before.tools.filter(isKept));
      expect(others).toHaveLength(before.tools.length - 1);
    }, 45000);

    it('adds new findings as a version that can be rolled back', async () => {
      await edit(() => ({ description: 'Mine' }));
      const before = await load();
      const html = redesignedList('Shop', [1, 2, 3, 4, 5, 6]).replace('<nav>', '<nav><a href="/fresh">Fresh</a>');
      web.overrides.set('/', { html });

      await refresh();
      const after = await load();
      expect(after.version).toBe(before.version + 1);
      expect(after.createdAt).toBe(before.createdAt);
      expect(after.tools[0].containerSelector).not.toBe(before.tools[0].containerSelector);
      const [root] = before.tree!;
      expect(after.tree).toEqual([
        ...before.tree!,
        expect.objectContaining({ pattern: '/fresh', parentId: root.id, state: 'unexplored' }),
      ]);

      const { blueprint } = (await store.rollbackSite(SLUG, before.version))!;
      expect(blueprint).toMatchObject({ tools: before.tools, tree: before.tree, version: after.version + 1 });
      expect((await store.getRevision(home.id, after.version))!.blueprint.tools).toEqual(after.tools);
    }, 45000);

    it('can be rolled back on a site that an older refresh reset to version 1', async () => {
      await edit(() => ({ description: 'Mine' }));
      const { version } = await load();
      const reset = { ...(await load()), version: 1, description: 'Reset', createdAt: new Date().toISOString() };
      await store.saveSite(reset);

      await refresh();
      const after = await load();
      expect(after.version).toBe(version + 2);
      expect((await store.getRevision(home.id, after.version))!.blueprint.tools).toEqual(after.tools);

      const { blueprint } = (await store.rollbackSite(SLUG, version + 1))!;
      expect(blueprint).toMatchObject({ description: 'Reset', tools: reset.tools });
      expect((await store.getRevision(home.id, version))!.blueprint.description).toBe('Mine');
    }, 45000);

    it('never takes the name of a tool on another branch', async () => {
      const { branch } = await grower.grow(SLUG, '/cat/{slug}', 'user');
      await grower.approve(SLUG, branch.id);
      const { name } = home.tools[0];
      await edit(({ tools }) => ({
        tools: tools.filter((tool) => tool.name !== name).map((tool) => (tool.branchId ? { ...tool, name } : tool)),
      }));
      const grown = (await load()).tools.filter(({ branchId }) => branchId);

      for (let round = 0; round < 2; round++) {
        await refresh();
        const { tools } = await load();
        expect(tools.filter(({ branchId }) => branchId)).toEqual(grown);
        expect(tools.map((tool) => tool.name).sort()).toEqual(
          [...home.tools.map((tool) => tool.name), `${name}_2`].sort(),
        );
      }
    }, 45000);

    it('keeps dismissed suggestions dismissed and adds new ones', async () => {
      const responses = { 200: { content: { 'application/json': { schema: { type: 'array', items: {} } } } } };
      const paths = { '/api/lamps': { get: { responses } }, '/api/desks': { get: { responses } } };
      web.overrides.set('/openapi.json', { type: 'application/json', html: JSON.stringify({ openapi: '3.0.3', paths }) });
      const dismissed: CapturedApiEndpoint = {
        url: `${web.baseUrl}/api/lamps`,
        method: 'GET',
        statusCode: 0,
        contentType: 'application/json',
        source: 'published',
        dismissed: true,
      };
      await edit(() => ({ capturedApis: [dismissed] }));

      await refresh();
      expect((await load()).capturedApis).toEqual([
        dismissed,
        expect.objectContaining({ url: `${web.baseUrl}/api/desks`, source: 'published' }),
      ]);
    }, 45000);

    it('keeps a change made in Studio while the page is being read', async () => {
      let isRenamed = false;
      const slow = http.createServer(async (req, res) => {
        if (req.url === '/' && !isRenamed) {
          isRenamed = true;
          await store.mutateSite('slow', (site) => ({ ...site, name: 'Renamed', healPolicy: 'off' }), {});
        }
        res.writeHead(200, { 'content-type': 'text/html' }).end('<h1>Slow shop</h1>');
      });
      await new Promise<void>((resolve) => slow.listen(0, '127.0.0.1', resolve));
      closers.push(() => new Promise((resolve) => slow.close(resolve)));
      const origin = `http://127.0.0.1:${(slow.address() as { port: number }).port}`;
      await store.saveSite({ ...home, id: 'site_slow', slug: 'slow', url: `${origin}/`, origin });

      await refresh('slow');
      expect(await store.getSite('slow')).toMatchObject({ name: 'Renamed', healPolicy: 'off', version: 3 });
    }, 45000);

    it.each([
      ['a login page', '/members', `redirected to a login page. "${SLUG}" was not changed. Run "web2mcp login ${SLUG}"`],
      ['another host', '/away', `redirected to localhost:`],
    ])('changes nothing when the page leads to %s', async (_, address, message) => {
      await edit(() => ({ url: web.baseUrl + address, headers: { Cookie: 'sid=FAKE-COOKIE-7x3q' } }));
      const before = await store.listSites();
      await expect(refresh()).rejects.toMatchObject({ code: 1, stdout: '', stderr: expect.stringContaining(message) });
      expect(await store.listSites()).toEqual(before);
    }, 45000);

    it('keeps another page of the same host apart', async () => {
      await edit(() => ({ slug: '127-0-0-1', name: 'My shop' }));
      const before = await store.getSite(home.id);
      const copy = `${web.baseUrl}/copy`;
      await expect(refresh(copy)).rejects.toMatchObject({
        code: 1,
        stdout: '',
        stderr: expect.stringContaining(`Error: "127-0-0-1" is saved for ${home.url}. Add --slug <name>`),
      });
      expect(await store.listSites()).toEqual([before]);

      await refresh(copy, '--slug', 'copy');
      const { id, name, version } = (await store.getSite('copy'))!;
      expect(name).not.toBe('My shop');
      await refresh(copy);
      expect(await store.getSite('copy')).toMatchObject({ id, version: version + 1 });
      expect(await store.getSite(home.id)).toEqual(before);
      expect(await store.listSites()).toHaveLength(2);
    }, 45000);

    it('says what it did and how to go back', async () => {
      const [list] = home.tools;
      await edit(({ tools }) => ({ url: `${web.baseUrl}/old`, tools: [...tools.slice(0, 1), { ...list, id: 'tool_gone', name: 'gone' }] }));
      const { version } = await load();
      await store.mutateSite(SLUG, (site) => ({ ...site, status: 'healthy' }), { createRevision: false });

      const { stderr } = await refresh();
      const added = home.tools.slice(1).map(({ name }) => name).join(', ');
      expect(stderr).toContain(
        [
          `[web2mcp] refreshed "${SLUG}" to version ${version + 2}. Studio can roll it back to version ${version}.`,
          `[web2mcp]   new address: ${home.url}`,
          `[web2mcp]   replaced: ${list.name}`,
          `[web2mcp]   added: ${added}`,
          '[web2mcp]   not found again, kept: gone',
          '',
        ].join('\n'),
      );
    }, 45000);

    async function openStudio() {
      const { baseUrl } = await connectOverHttp();
      const tools = `${baseUrl}/api/sites/${SLUG}/tools`;
      const send = async (address: string, init: RequestInit) => expect((await fetch(address, init)).ok).toBe(true);
      return {
        save: (tool: ToolSpec) =>
          send(tools, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(tool) }),
        remove: ({ name }: ToolSpec) => send(`${tools}/${name}`, { method: 'DELETE' }),
      };
    }

    it.each([
      ['edited', () => home.tools],
      ['added', () => home.tools.slice(1)],
    ])('leaves a tool alone that the user %s', async (_, before) => {
      const [list] = home.tools;
      await edit(() => ({ tools: before() }));
      await (await openStudio()).save({ ...list, description: 'Mine' });

      const { stderr } = await refresh();
      expect((await load()).tools.find(({ name }) => name === list.name)).toMatchObject({ id: list.id, description: 'Mine' });
      expect(stderr).toContain(`[web2mcp]   kept as you left them: ${list.name}\n`);
    }, 45000);

    it('still replaces tools with only another cache time or label', async () => {
      const studio = await openStudio();
      for (const tool of home.tools) await studio.save({ ...tool, cacheTtlSeconds: 60, effect: 'changes' });

      const { stderr } = await refresh();
      const names = home.tools.map(({ name }) => name);
      expect(stderr).toContain(`[web2mcp]   replaced: ${names.join(', ')}\n`);
      expect((await load()).tools).toEqual(
        names.map((name) => expect.objectContaining({ name, cacheTtlSeconds: 60, effect: 'changes' })),
      );
    }, 45000);

    it('never brings back tools that the user renamed or deleted', async () => {
      const [list, other] = home.tools;
      const studio = await openStudio();
      await studio.save({ ...list, name: 'products' });
      await studio.remove(other);
      const names = (await load()).tools.map(({ name }) => name);

      for (let round = 0; round < 2; round++) {
        const { stderr } = await refresh();
        expect(stderr).toContain(`[web2mcp]   left out, as you renamed or deleted them: ${list.name}, ${other.name}\n`);
        expect((await load()).tools.map(({ name }) => name)).toEqual(names);
      }
    }, 45000);

    it('maps a site from before the tree', async () => {
      await edit(() => ({ tree: undefined }));
      await refresh();
      expect((await load()).tree!.map(({ pattern }) => pattern)).toEqual(home.tree!.map(({ pattern }) => pattern));
    }, 45000);
  });

  it('syncSiteTools follows approvals and switches', async () => {
    const { client, listChanged, sync } = await connect();
    const { branch } = await grower.grow(SLUG, '/cat/{slug}', 'user');
    const initial = await toolNames(client);
    await sync();
    expect(await toolNames(client)).toEqual(initial);
    expect(listChanged).not.toHaveBeenCalled();

    await grower.approve(SLUG, branch.id);
    await sync();
    expect(await toolNames(client)).toEqual([...initial, 'list_cat']);
    expect(listChanged).toHaveBeenCalledTimes(1);

    await edit(({ tools }) => ({
      tools: tools.map((tool) =>
        tool.name === 'list_cat'
          ? { ...tool, description: 'Edited', params: tool.params.map((param) => ({ ...param, name: 'letter' })) }
          : tool,
      ),
    }));
    await sync();
    const edited = (await client.listTools()).tools.find(({ name }) => name === 'list_cat')!;
    expect(edited.description).toBe(`Edited. ${TRUST_NOTE}`);
    expect(Object.keys(edited.inputSchema.properties!)).toContain('letter');
    expect(listChanged).toHaveBeenCalledTimes(2);

    await grower.setEnabled(SLUG, branch.id, false);
    await sync();
    expect(await toolNames(client)).toEqual(initial);
    expect(listChanged).toHaveBeenCalledTimes(3);
  });

  it('a session keeps its mode when the site changes mode', async () => {
    const { client, sync } = await connect();
    const before = await toolNames(client);
    await edit(() => ({ mcpCodeMode: true }));
    await sync();
    expect(await toolNames(client)).toEqual(before);
  });

  it('refuses a tool switched off or removed in an open session', async () => {
    const { branch } = await grower.grow(SLUG, '/cat/{slug}', 'user');
    await grower.approve(SLUG, branch.id);
    const { client } = await connect();
    web.requests.clear();
    const refused = {
      isError: true,
      answer: { ok: false, toolName: 'list_cat', error: 'Tool "list_cat" was switched off or removed' },
    };
    await grower.setEnabled(SLUG, branch.id, false);
    expect(await call(client, 'list_cat', { slug: 'a' })).toMatchObject(refused);
    await grower.remove(SLUG, branch.id);
    expect(await call(client, 'list_cat', { slug: 'a' })).toMatchObject(refused);
    expect(web.total()).toBe(0);
  });

  it('spec and health show live tools only and no proposals', async () => {
    const { client } = await connect();
    await explore(client, '/item/{slug}');
    const { branch } = await grower.grow(SLUG, '/cat/{slug}', 'user');
    await grower.approve(SLUG, branch.id);
    await grower.setEnabled(SLUG, branch.id, false);
    const spec = await readJson(client, 'spec');
    expect(spec.tools).toEqual(home.tools);
    expect(spec).not.toHaveProperty('tree');
    expect(spec).not.toHaveProperty('published');
    expect((await readJson(client, 'health')).toolCount).toBe(home.tools.length);
  });

  it('agents neither see nor start a script search', async () => {
    const api = { url: `${web.baseUrl}/api/found`, method: 'GET', statusCode: 0, contentType: 'application/json' };
    await edit(() => ({
      capturedApis: [{ ...api, source: 'script' as const }, { ...api, source: 'script' as const, dismissed: true as const }],
      scripts: { searchedAt: '', files: 3, skippedFiles: 0, unusedApis: 1, otherHosts: [{ host: 'cdn.test', files: 1 }] },
    }));
    const { client } = await connect();
    const spec = await readJson(client, 'spec');
    expect(spec).not.toHaveProperty('scripts');
    expect(JSON.stringify(spec)).not.toContain('/api/found');
    const { tools } = await client.listTools();
    expect(JSON.stringify(tools)).not.toMatch(/\bscripts?\b|api\/found/i);
  });

  it('leaves out a pending repair that was never stored', async () => {
    const healEvent = { id: 'heal_1', status: 'pending', diffs: [] };
    const result = { ok: false, healed: false, data: [], healEvent } as unknown as ExecutionResult;
    const executeToolFn = vi.fn(async () => result);
    const { client } = await connect({ executeToolFn });
    const [{ name }] = home.tools;
    expect((await call(client, name)).answer).not.toHaveProperty('healEvent');
    result.pendingHealEvent = result.healEvent;
    expect((await call(client, name)).answer).toMatchObject({ pendingHealEventId: 'heal_1', healEvent });
  });

  async function connectOverHttp(overrides: CreateAppOptions = {}) {
    const webApp = createApp({ store, allowLocalhost: true, startWatchdog: false, apiToken: '', ...overrides });
    const server = http.createServer(webApp.app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const client = new Client({ name: 'test', version: '1.0.0' });
    const listChanged = countListChanges(client);
    closers.push(async () => {
      await client.close();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await webApp.close();
    });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp/${SLUG}`)));
    return { webApp, baseUrl, client, listChanged };
  }

  it('tells HTTP clients with an open stream to list tools again', async () => {
    const { webApp, client, listChanged } = await connectOverHttp();
    expect(await toolNames(client)).toEqual([...home.tools.map((tool) => tool.name), 'explore_page']);
    await vi.waitFor(() => expect(webApp.notificationHub.getConnectedCount(SLUG)).toBe(1));
    await webApp.grower.setEnabled(SLUG, home.tree![0].id, false);
    await vi.waitFor(() => expect(listChanged).toHaveBeenCalledTimes(1));
    expect(await toolNames(client)).toEqual(['explore_page']);
  });

  it('explore_page over HTTP never opens a switched-off branch', async () => {
    await edit(({ tree }) => ({
      agentGrowth: 'auto',
      tree: tree!.map((branch) => {
        if (branch.pattern === '/item/{slug}') return { ...branch, enabled: false };
        if (branch.pattern !== '/cat/{slug}') return branch;
        return { ...branch, enabled: false, state: 'failed' as const, exploredAt: '2020-01-01T00:00:00.000Z' };
      }),
    }));
    const before = await load();
    const { client } = await connectOverHttp();
    for (const [pattern, page, state] of [
      ['/item/{slug}', '/item/3', 'unexplored'],
      ['/cat/{slug}', '/cat/b', 'failed'],
    ]) {
      for (const requested of [pattern, `${web.baseUrl}${page}`]) {
        const { isError, answer } = await explore(client, requested);
        expect(isError).toBe(false);
        expect(answer).toEqual({ branch: pattern, state, note: expect.stringContaining('switched') });
      }
    }
    expect(web.total()).toBe(0);
    expect(await load()).toEqual(before);
  });

  async function connectOverStdio() {
    const moduleUrl = (file: string) => pathToFileURL(path.resolve('dist', 'server', file)).href;
    const script = `
      import { runStdioMcp } from ${JSON.stringify(moduleUrl('mcp/stdioRunner.js'))};
      import { createBlueprintStore } from ${JSON.stringify(moduleUrl('store/blueprintStore.js'))};
      const store = createBlueprintStore(${JSON.stringify(dataDir)});
      await runStdioMcp('${SLUG}', store, { syncIntervalMs: 50 });
    `;
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--input-type=module', '-e', script],
      stderr: 'pipe',
    });
    const output = { stderr: '' };
    transport.stderr!.on('data', (chunk) => (output.stderr += chunk));
    const client = new Client({ name: 'test', version: '1.0.0' });
    const protocolErrors = vi.fn();
    client.onerror = protocolErrors;
    const listChanged = countListChanges(client);
    await client.connect(transport);
    closers.push(() => client.close());
    return { client, listChanged, protocolErrors, output };
  }

  it('a stdio server picks up a tool approved by another process', async () => {
    await edit(() => ({ agentGrowth: 'auto' }));
    await createSessionVault(dataDir).saveSession(home.id, { cookies: [], origins: [] });
    const { client, listChanged, protocolErrors, output } = await connectOverStdio();
    const { answer } = await explore(client, '/cat/{slug}');
    expect(answer).toMatchObject({ state: 'pending', tools: ['list_cat'] });
    const before = await toolNames(client);
    expect(before).not.toContain('list_cat');

    const sitesFile = path.join(dataDir, 'sites.json');
    const saved = await fsp.readFile(sitesFile, 'utf8');
    await fsp.writeFile(sitesFile, '[]');
    await new Promise((resolve) => setTimeout(resolve, 300));
    await fsp.writeFile(sitesFile, 'broken');
    await vi.waitFor(() => expect(output.stderr).toContain('could not reload'), 5000);
    expect(await toolNames(client)).toEqual(before);
    expect(listChanged).not.toHaveBeenCalled();
    await fsp.writeFile(sitesFile, saved);

    await grower.approve(SLUG, findBranch((await load()).tree!, '/cat/{slug}')!.id);
    await vi.waitFor(() => expect(listChanged).toHaveBeenCalled(), 5000);
    expect(await toolNames(client)).toEqual([...before, 'list_cat']);
    expect((await call(client, 'list_cat', { slug: 'c' })).answer).toMatchObject({ ok: true, itemCount: 6 });
    expect(protocolErrors).not.toHaveBeenCalled();
  });

  const invoke = async (baseUrl: string, address: string, body: unknown) => {
    const response = await fetch(`${baseUrl}/api/${address}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };

  describe('with addresses that perform an action', () => {
    const REFUSED = 'This address performs an action, so it was not opened';
    const pathTool = (name: string, address: string, defaultValue = 'a'): ToolSpec => ({
      ...home.tools.find(({ kind }) => kind === 'collection')!,
      id: `tool_${name}`,
      name,
      urlTemplate: web.baseUrl + address,
      params: [
        { name: 'slug', type: 'string', description: '', required: false, defaultValue, in: 'path' },
        ...['q', 'category', 'action'].map((key) => ({
          name: key,
          type: 'string' as const,
          description: '',
          required: false,
          in: 'query' as const,
          queryParamName: key,
        })),
      ],
    });
    const detail = () => home.tools.find(({ params }) => params.some((param) => param.in === 'url'))!.name;

    async function openAll() {
      await edit(({ tools }) => ({
        tools: [
          ...tools,
          pathTool('open_account', '/account/{slug}'),
          pathTool('open_register', '/register/{slug}'),
          pathTool('open_logout', '/account/{slug}', 'logout'),
        ],
      }));
      const { client, baseUrl } = await connectOverHttp();
      const codeMode = (await connect({ codeMode: true })).client;
      const inCode = async (name: string, params: object) =>
        (await call(codeMode, 'execute_code', { code: `return site.${name}(${JSON.stringify(params)})` })).answer.result;
      return { client, baseUrl, inCode };
    }

    it('refuses them everywhere before anything is sent', async () => {
      const { client, baseUrl, inCode } = await openAll();
      const before = await load();
      const typed = [
        ...['logout', 'Delete', 'logout.php', 'delete/5', 'sign-out', 'log%6Fut'].map((slug) => ({ slug })),
        { action: 'delete' },
        { action: 'logout' },
      ].map((params) => ['open_account', params] as const);
      const addresses = ['/logout', '/delete/5', '/item/%64elete', '/x/logout.php?a=1', '/#/logout', '/item?action=delete&id=5'].map(
        (address) => [detail(), { url: web.baseUrl + address }] as const,
      );
      for (const [name, params] of [...typed, ...addresses]) {
        const answers = [
          (await call(client, name, params)).answer,
          await inCode(name, params),
          (await invoke(baseUrl, `v1/${SLUG}/${name}`, params)).body,
          (await invoke(baseUrl, `sites/${SLUG}/tools/${name}/invoke`, { params })).body,
        ];
        for (const answer of answers) expect(answer, JSON.stringify(params)).toMatchObject({ ok: false, error: REFUSED });
      }
      expect(await invoke(baseUrl, `v1/${SLUG}/open_account`, { slug: 'logout' })).toMatchObject({
        status: 403,
        body: { errorKind: 'invalid_input' },
      });
      expect(web.total()).toBe(0);
      expect(await load()).toEqual(before);
    });

    it('refuses one that was found by a query', async () => {
      const page = await (await fetch(web.baseUrl)).text();
      web.overrides.set('/', { html: page.replaceAll('/item/5"', '/delete/5"') });
      web.requests.clear();
      const { client } = await openAll();
      const { answer } = await call(client, detail(), { query: 'Item number 5' });
      expect(answer).toMatchObject({ ok: false, error: REFUSED });
      expect(Object.fromEntries(web.requests)).toEqual({ '/': 1 });
    });

    it('opens addresses and inputs that only contain such a word', async () => {
      const { client, baseUrl } = await openAll();
      const allowed: [string, Record<string, string>, string][] = [
        ['open_account', { slug: 'vote-2026-results' }, '/account/vote-2026-results'],
        ['open_account', { slug: 'flag-of-france' }, '/account/flag-of-france'],
        ['open_account', { slug: 'Cancel_culture' }, '/account/Cancel_culture'],
        ['open_account', { slug: 'clearwater' }, '/account/clearwater'],
        ...['install', 'archive', 'release'].map((slug): [string, Record<string, string>, string] => [
          'open_account',
          { slug },
          `/account/${slug}`,
        ]),
        ...['/docs/install', '/archive', '/software/release', '/blog/update/x', '/item/5#reply'].map(
          (address): [string, Record<string, string>, string] => [
            detail(),
            { url: web.baseUrl + address },
            address.split('#')[0],
          ],
        ),
        ['open_account', { q: 'delete' }, '/account/a'],
        ['open_account', { category: 'register' }, '/account/a'],
        ['open_account', { action: 'view' }, '/account/a'],
        ['open_register', { slug: 'b' }, '/register/b'],
        ['open_logout', {}, '/account/logout'],
        [detail(), { url: `${web.baseUrl}/archive/2024/flag-of-france` }, '/archive/2024/flag-of-france'],
        [detail(), { url: `${web.baseUrl}/item/5?q=delete` }, '/item/5'],
      ];
      for (const [name, params, address] of allowed) {
        for (const run of [() => call(client, name, params), () => invoke(baseUrl, `v1/${SLUG}/${name}`, params)]) {
          web.requests.clear();
          await run();
          expect(web.requests.get(address), JSON.stringify(params)).toBeGreaterThan(0);
        }
      }
    });
  });

  describe('with robots rules that were never read', () => {
    const NOT_READ = "The site's robots.txt could not be read. Agents can try again after an hour.";
    const detail = () => home.tools.find(({ params }) => params.some((param) => param.in === 'url'))!.name;
    const open = (client: Client, address: string) => call(client, detail(), { url: web.baseUrl + address });
    const robotsReads = () => web.requests.get('/robots.txt') ?? 0;

    beforeEach(async () => {
      await store.updateSettings({ respectRobots: true });
      await edit(() => ({ published: undefined }));
      web.overrides.set('/robots.txt', { html: 'User-agent: *\nDisallow: /cat/', type: 'text/plain' });
    });

    it('reads them once for parallel calls of agents and keeps them', async () => {
      const { client } = await connect();
      const other = (await connect({ codeMode: true })).client;
      const code = `return site.${detail()}({ url: '${web.baseUrl}/cat/c' })`;
      const answers = await Promise.all([
        open(client, '/cat/a').then(({ answer }) => answer),
        open(client, '/cat/b').then(({ answer }) => answer),
        call(other, 'execute_code', { code }).then(({ answer }) => answer.result),
      ]);
      for (const answer of answers) expect(answer).toMatchObject({ ok: false, error: expect.stringContaining('asks robots not to open') });
      expect(Object.fromEntries(web.requests)).toEqual({ '/robots.txt': 1 });
      expect((await load()).published).toEqual({ robotsReadAt: expect.any(String), rules: [{ allow: false, path: '/cat/' }] });
      await open(client, '/item/3');
      expect(web.requests.get('/item/3')).toBe(1);
      expect(robotsReads()).toBe(1);
    });

    it('reads them when discovery could not', async () => {
      await edit(() => ({ published: { robotsReadAt: new Date(0).toISOString(), readAt: new Date().toISOString(), rules: [] } }));
      const { client } = await connect();
      expect((await open(client, '/cat/a')).answer.error).toContain('asks robots not to open');
      expect(Object.fromEntries(web.requests)).toEqual({ '/robots.txt': 1 });
    });

    it('refuses for an hour when they cannot be read', async () => {
      let clock = Date.now();
      const { executeToolFn } = options;
      const slow = createSiteGrower({ store, discoverSiteFn: discoverSite, executeToolFn, pauseMs: 0, now: () => clock });
      web.overrides.set('/robots.txt', { status: 503 });
      const { client } = await connect({ grower: slow });
      const before = await load();
      for (const { isError, answer } of [
        ...(await Promise.all([open(client, '/item/3'), open(client, '/item/4')])),
        await open(client, '/item/3'),
      ]) {
        expect(isError).toBe(true);
        expect(answer).toMatchObject({ ok: false, error: NOT_READ });
      }
      expect(Object.fromEntries(web.requests)).toEqual({ '/robots.txt': 1 });
      expect(await load()).toEqual(before);

      web.overrides.delete('/robots.txt');
      clock += 3_600_001;
      await open(client, '/item/3');
      expect(Object.fromEntries(web.requests)).toEqual({ '/robots.txt': 2, '/item/3': 1 });
    });

    it('asks for nothing with the setting off, and nothing for the user', async () => {
      const { client, webApp, baseUrl } = await connectOverHttp();
      const params = { url: `${web.baseUrl}/cat/a` };
      await invoke(baseUrl, `v1/${SLUG}/${detail()}`, params);
      await invoke(baseUrl, `sites/${SLUG}/tools/${detail()}/invoke`, { params });
      await invoke(baseUrl, `sites/${SLUG}/check`, {});
      await webApp.grower.grow(SLUG, '/cat/{slug}', 'user');
      expect(web.requests.get('/cat/a')).toBeGreaterThan(2);
      await store.updateSettings({ respectRobots: false });
      await open(client, '/cat/b');
      expect(web.requests.get('/cat/b')).toBe(1);
      expect(robotsReads()).toBe(0);
    });

    it('reads them once in a stdio server too', async () => {
      const { client } = await connectOverStdio();
      const answers = await Promise.all([open(client, '/cat/a'), open(client, '/cat/b')]);
      for (const { answer } of answers) expect(answer.error).toContain('asks robots not to open');
      expect(Object.fromEntries(web.requests)).toEqual({ '/robots.txt': 1 });
      expect((await load()).published?.rules).toEqual([{ allow: false, path: '/cat/' }]);
    });
  });
});
