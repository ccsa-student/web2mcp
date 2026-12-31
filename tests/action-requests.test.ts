import fsp from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { effectOf } from '../src/shared/requests.js';
import type { FieldRecipe, SiteBlueprint, ToolSpec } from '../src/shared/types.js';
import { createApp, createDefaultToolExecutor } from '../src/server/app.js';
import type { FetchOptions } from '../src/server/discovery/fetcher.js';
import {
  checkSiteHealth,
  createToolResponseCache,
  executeTool,
  healToolOnHtml,
  type ExecuteToolOptions,
} from '../src/server/healing/healingEngine.js';
import { executeCodeModeScript } from '../src/server/mcp/codeModeSandbox.js';
import type { McpToolExecutor } from '../src/server/mcp/mcpServerFactory.js';
import { createStdioToolExecutor } from '../src/server/mcp/stdioRunner.js';
import { createBlueprintStore, type BlueprintStore } from '../src/server/store/blueprintStore.js';
import { createWatchdogScheduler } from '../src/server/watchdog/scheduler.js';

const SHOP = 'https://shop.test';

const field = (name: string, extra: Partial<FieldRecipe>): FieldRecipe => ({
  name,
  description: name,
  strategy: 'css',
  selector: '',
  fallbackSelectors: [],
  valueType: 'text',
  required: true,
  fingerprint: {
    valueType: 'text',
    lengthMin: 1,
    lengthMax: 200,
    lengthAvg: 10,
    semanticTokens: [],
    preferredTags: [],
    attributeHints: [],
    structuralDepth: 1,
    sampleValues: [],
  },
  ...extra,
});

const tool = (name: string, extra: Partial<ToolSpec> = {}): ToolSpec => ({
  id: `tool_${name}`,
  name,
  description: name,
  kind: 'collection',
  method: 'GET',
  urlTemplate: `${SHOP}/${name}`,
  params: [],
  fields: [],
  ...extra,
});

const listTool = (name: string, extra: Partial<ToolSpec> = {}) =>
  tool(name, {
    containerSelector: 'li',
    paginationSelector: 'a.next',
    fields: [
      field('title', { selector: 'a' }),
      field('url', { selector: 'a', strategy: 'attribute', attribute: 'href', valueType: 'url' }),
    ],
    ...extra,
  });

const apiTool = (name: string, extra: Partial<ToolSpec> = {}) =>
  tool(name, {
    sourceMode: 'json_api',
    itemsJsonPath: 'items',
    fields: [field('title', { strategy: 'json_api', jsonPath: 'title' })],
    ...extra,
  });

const detail = tool('detail', {
  kind: 'detail',
  sourceCollectionTool: 'list',
  params: [{ name: 'url', type: 'string', description: 'Address', required: false, in: 'url' }],
  fields: [field('title', { selector: 'a' })],
});

const placeOrder = tool('place_order', {
  kind: 'action',
  actionSteps: [{ type: 'click', selector: 'button' }],
});

const site = (...tools: ToolSpec[]): SiteBlueprint => ({
  id: 'site_shop',
  slug: 'shop',
  name: 'Shop',
  url: SHOP,
  origin: SHOP,
  description: 'Shop',
  status: 'healthy',
  version: 1,
  tools,
  createdAt: '2026-12-31T00:00:00.000Z',
  updatedAt: '2026-12-31T00:00:00.000Z',
});

const LIST = `<ul>${['Lamp', 'Desk', 'Chair']
  .map((name) => `<li><a href="/item/${name}">${name}</a></li>`)
  .join('')}</ul><a class="next" href="?page=2">Next</a>`;
const ITEMS = { items: [{ title: 'Lamp' }, { title: 'Desk' }] };

type Answers = Record<string, { status?: number; body?: unknown }>;

function visits(answers: Answers = {}) {
  const log: string[] = [];
  const fetchOptions: Partial<FetchOptions> = {
    maxRetries: 2,
    retryDelayMs: 0,
    lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
    fetchImpl: (async (address: string) => {
      const { pathname, search } = new URL(address);
      log.push(pathname + search);
      const { status = 200, body = LIST } = answers[pathname] ?? {};
      return typeof body === 'string'
        ? new Response(body, { status, headers: { 'content-type': 'text/html' } })
        : Response.json(body, { status });
    }) as typeof fetch,
    headlessAdapter: {
      fetchHtml: async (address) => {
        log.push(`browser ${new URL(address).pathname}`);
        throw new Error('The browser failed');
      },
    },
  };
  return { log, fetchOptions, approval: { onAct: () => void log.push('act') } };
}

describe('tools that change a site', () => {
  it('labels tools by what they do', () => {
    expect(effectOf({ kind: 'action' })).toBe('changes');
    expect(effectOf({ kind: 'action', effect: 'reads' })).toBe('reads');
    expect(effectOf({ kind: 'collection' })).toBe('reads');
    expect(effectOf({ kind: 'collection', effect: 'changes' })).toBe('changes');
  });

  it.each([placeOrder, apiTool('place_order', { effect: 'changes' })])(
    'runs nothing without a yes ($kind)',
    async (changing) => {
      const { log, fetchOptions } = visits();
      fetchOptions.lookupImpl = async () => {
        log.push('lookup');
        throw new Error('No such address');
      };
      for (const options of [{}, { dryRun: true }]) {
        const result = await executeTool({
          blueprint: site(changing),
          toolName: 'place_order',
          fetchOptions,
          ...options,
        });
        expect(result).toMatchObject({
          ok: false,
          errorKind: 'needs_approval',
          error: `"place_order" changes the site, so it needs the user's yes. Call it as a normal tool, not from code or a check.`,
        });
      }
      expect(log).toEqual([]);
    },
  );

  it.each([
    { effect: 'changes', ok: false, seen: ['/api'] },
    { effect: 'reads', ok: true, seen: ['/api', '/list'] },
  ] as const)('falls back only to a tool that reads ($effect)', async ({ effect, ok, seen }) => {
    const { log, fetchOptions } = visits({ '/api': { status: 403, body: {} } });
    const blueprint = site(apiTool('api', { fallbackToolName: 'list' }), listTool('list', { effect }));
    expect((await executeTool({ blueprint, toolName: 'api', fetchOptions })).ok).toBe(ok);
    expect(log).toEqual(seen);
  });

  it.each([
    { effect: 'reads', seen: ['/list', 'act', '/item/Desk'] },
    { effect: 'changes', seen: [] },
  ] as const)('does not lend a yes to the list behind a detail page ($effect)', async ({ effect, seen }) => {
    const { log, fetchOptions, approval } = visits();
    await executeTool({
      blueprint: site({ ...detail, effect: 'changes' }, listTool('list', { effect })),
      toolName: 'detail',
      params: { query: 'Desk' },
      fetchOptions,
      approval,
    });
    expect(log).toEqual(seen);
  });

  const search = listTool('order', {
    kind: 'search',
    params: [{ name: 'query', type: 'string', description: 'Words', required: true, in: 'query' }],
  });
  const paged = apiTool('order', { jsonPagination: { mode: 'page', paramName: 'page' } });

  it.each<{ when: string; order: ToolSpec; answer?: Answers[string]; params?: ExecuteToolOptions['params']; seen?: string }>([
    { when: 'an API fails', order: apiTool('order', { method: 'POST' }), answer: { status: 500, body: {} } },
    { when: 'an API is gone', order: apiTool('order'), answer: { status: 404, body: {} } },
    { when: 'an API refuses', order: apiTool('order', { fallbackToolName: 'list' }), answer: { status: 403, body: {} } },
    { when: 'an API has more pages', order: paged, answer: { body: ITEMS }, params: { maxPages: 3 } },
    { when: 'a list has more pages', order: listTool('order'), params: { maxPages: 3 } },
    { when: 'a search finds nothing', order: search, answer: { body: '<p>None</p>' }, params: { query: 'sofa' }, seen: '/order?query=sofa' },
    { when: 'the browser fails', order: listTool('order', { useHeadless: true }) },
  ])('sends an approved call once when $when', async ({ order, answer = {}, params, seen = '/order' }) => {
    const run = async (effect: ToolSpec['effect'], approved: boolean) => {
      const { log, fetchOptions, approval } = visits({ '/order': answer });
      await executeTool({
        blueprint: site({ ...order, effect }, listTool('list')),
        toolName: 'order',
        params,
        fetchOptions,
        ...(approved ? { approval } : {}),
      });
      return log;
    };
    expect((await run('reads', false)).length).toBeGreaterThan(1);
    expect(await run('changes', true)).toEqual(['act', seen]);
  });

  it('does not answer an approved call from the cache', async () => {
    const { log, fetchOptions, approval } = visits();
    const blueprint = site(listTool('order', { effect: 'changes', cacheTtlSeconds: 60 }));
    const responseCache = createToolResponseCache();
    for (let call = 0; call < 2; call++) {
      expect(
        await executeTool({ blueprint, toolName: 'order', fetchOptions, approval, responseCache }),
      ).toMatchObject({ ok: true });
    }
    expect(log).toEqual(['act', '/order', 'act', '/order']);
  });

  describe('with saved sites', () => {
    let dataDir: string;
    let store: BlueprintStore;

    beforeEach(async () => {
      dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'web2mcp-requests-'));
      store = createBlueprintStore(dataDir);
    });

    afterEach(() => fsp.rm(dataDir, { recursive: true, force: true }));

    async function check(blueprint: SiteBlueprint) {
      const { log, fetchOptions } = visits();
      const saved = await store.saveSite(blueprint);
      const executeToolFn: McpToolExecutor = (latest, toolName, params) =>
        executeTool({ blueprint: latest, toolName, params, fetchOptions });
      const watchdog = createWatchdogScheduler({ store, executeToolFn, pauseMs: 0 });
      const results = [
        await watchdog.checkSite(saved, { full: true }),
        await checkSiteHealth({ blueprint: saved, store, fetchOptions }),
      ];
      return { log, results };
    }

    it('leaves changing tools out of checks', async () => {
      const { log, results } = await check(site(listTool('list'), placeOrder));
      for (const { status, toolResults } of results) {
        expect(status).toBe('healthy');
        expect(toolResults.map(({ toolName }) => toolName)).toEqual(['list']);
      }
      expect(log).toEqual(['/list', '/list']);
    });

    it('keeps the status of a site with nothing to check', async () => {
      const { results } = await check({ ...site(placeOrder), status: 'broken', lastError: 'It moved' });
      for (const result of results) expect(result).toMatchObject({ status: 'broken', toolResults: [] });
      expect(await store.getSite('shop')).toMatchObject({ status: 'broken', lastError: 'It moved' });
    });

    it('leaves the status of a site alone when an approved call fails', async () => {
      const { fetchOptions, approval } = visits({ '/order': { status: 500, body: {} } });
      for (const order of [listTool('order', { effect: 'changes' }), apiTool('order', { effect: 'changes' })]) {
        const blueprint = await store.saveSite(site(order));
        const result = await executeTool({ blueprint, toolName: 'order', store, fetchOptions, approval });
        expect(result).toMatchObject({ ok: false, statusCode: 500 });
        expect(await store.getSite('shop')).toMatchObject({ status: 'healthy' });
      }

      const order = listTool('order', { kind: 'action' });
      const blueprint = await store.saveSite(site(order));
      const repair = { blueprint, tool: order, html: '<p>Gone</p>', url: SHOP, triggerReason: 'moved', store };
      expect(await healToolOnHtml(repair)).toMatchObject({ healed: false });
      expect(await store.getSite('shop')).toMatchObject({ status: 'healthy' });
    });

    it('keeps the label when an old repair is approved', async () => {
      await store.saveSite(site(listTool('order', { effect: 'changes' })));
      await store.appendHealEvent({
        id: 'heal_1',
        siteId: 'site_shop',
        toolName: 'order',
        timestamp: '2026-12-31T00:00:00.000Z',
        status: 'pending',
        confidence: 1,
        fromVersion: 1,
        triggerReason: 'moved',
        diffs: [],
        attempts: [],
        durationMs: 1,
        proposedTool: listTool('order', { containerSelector: 'article' }),
      });
      const { site: repaired } = await store.approvePendingHeal('shop', 'heal_1');
      expect(repaired.tools).toMatchObject([{ containerSelector: 'article', effect: 'changes' }]);
    });

    it.each<{ restored: Partial<ToolSpec>; current?: Partial<ToolSpec>; effect: string }>([
      { restored: { effect: 'reads' }, current: { effect: 'changes' }, effect: 'changes' },
      { restored: { effect: 'reads' }, current: { kind: 'action' }, effect: 'changes' },
      { restored: { effect: 'changes' }, current: { effect: 'reads' }, effect: 'changes' },
      { restored: { kind: 'action' }, current: { kind: 'action', effect: 'reads' }, effect: 'changes' },
      { restored: { effect: 'reads' }, current: { effect: 'reads' }, effect: 'reads' },
      { restored: { effect: 'reads' }, effect: 'reads' },
    ])('rolls $current back to $restored as $effect', async ({ restored, current, effect }) => {
      const { version } = await store.saveSite(site(listTool('order', restored)));
      const tools = current ? [listTool('order', { ...current, containerSelector: 'article' })] : [];
      await store.mutateSite('shop', (latest) => ({ ...latest, tools }), {});
      const [order] = (await store.rollbackSite('shop', version))!.blueprint.tools;
      expect(order.containerSelector).toBe('li');
      expect(effectOf(order)).toBe(effect);
    });

    describe('and a local server', () => {
      let server: http.Server;
      let origin: string;

      const serve = async (handler: http.RequestListener) => {
        server = http.createServer(handler);
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      };

      afterEach(() => new Promise((resolve) => server.close(resolve)));

      const localSite = (...tools: ToolSpec[]): SiteBlueprint => ({
        ...site(...tools.map((each) => ({ ...each, urlTemplate: `${origin}/${each.name}` }))),
        url: origin,
        origin,
        allowLocalhost: true,
      });

      it.each([
        ['app', createDefaultToolExecutor],
        ['stdio', createStdioToolExecutor],
      ] as const)('passes a yes through the %s executor', async (_, createExecutor) => {
        let received = 0;
        await serve((_req, res) => {
          received++;
          res.writeHead(500).end();
        });
        const local = localSite(apiTool('order', { method: 'POST', effect: 'changes' }));
        const execute = createExecutor(store);
        expect(await execute(local, 'order', {})).toMatchObject({ errorKind: 'needs_approval' });
        expect(received).toBe(0);

        let acts = 0;
        expect(await execute(local, 'order', {}, { approval: { onAct: () => acts++ } })).toMatchObject({
          statusCode: 500,
        });
        expect([acts, received]).toEqual([1, 1]);
      });

      const code = 'await site.list({}); return await site.order({});';
      it.each<{
        when: string;
        relabelled: string;
        seen: string;
        run: (local: SiteBlueprint, execute: McpToolExecutor) => Promise<unknown>;
      }>([
        {
          when: 'between two calls of a script',
          relabelled: 'order',
          seen: '/list',
          run: (blueprint, executeToolFn) => executeCodeModeScript({ blueprint, executeToolFn, code }),
        },
        {
          when: 'before a fallback',
          relabelled: 'list',
          seen: '/api',
          run: (local, execute) => execute(local, 'api', {}),
        },
        {
          when: 'before a fallback in a dry run',
          relabelled: 'list',
          seen: '/api',
          run: (local, execute) => execute(local, 'api', {}, { dryRun: true }),
        },
        {
          when: 'while the list behind it loads',
          relabelled: 'detail',
          seen: '/list',
          run: (local, execute) => execute(local, 'detail', { query: 'Desk' }),
        },
      ])('does not run a tool set to Changes $when', async ({ relabelled, seen, run }) => {
        const received: string[] = [];
        await serve(async (req, res) => {
          received.push(req.url!);
          await store.mutateSite(
            'shop',
            (latest) => ({
              ...latest,
              tools: latest.tools.map((each) => (each.name === relabelled ? { ...each, effect: 'changes' } : each)),
            }),
            {},
          );
          res.writeHead(req.url === '/api' ? 403 : 200, { 'content-type': 'text/html' }).end(LIST);
        });
        for (const createExecutor of [createDefaultToolExecutor, createStdioToolExecutor]) {
          received.length = 0;
          const local = await store.saveSite(
            localSite(listTool('list'), listTool('order'), detail, apiTool('api', { fallbackToolName: 'list' })),
          );
          await run(local, createExecutor(store));
          expect(received).toEqual([seen]);
        }
      });

      it('saves the label and refuses a dry run over HTTP', async () => {
        await store.saveSite(site(placeOrder));
        const web = createApp({ store, startWatchdog: false });
        try {
          await serve(web.app);
          const post = (route: string, body: unknown) =>
            fetch(`${origin}/api/sites/shop/tools${route}`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(body),
            });

          const refused = await post('/place_order/invoke', { dryRun: true });
          expect(refused.status).toBe(409);
          expect(await refused.json()).toMatchObject({ errorKind: 'needs_approval' });

          for (const sent of [{ ...placeOrder, effect: 'reads' }, placeOrder]) {
            const saved = await post('', { tool: sent });
            expect(await saved.json()).toMatchObject({ tool: { effect: 'reads' } });
            expect((await store.getSite('shop'))!.tools).toMatchObject([{ effect: 'reads' }]);
          }
        } finally {
          await web.close();
        }
      });
    });
  });
});
