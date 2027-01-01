import fsp from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { effectOf } from '../src/shared/requests.js';
import type { ActionStep, FieldRecipe, SiteBlueprint, ToolSpec } from '../src/shared/types.js';
import { createApp, createDefaultToolExecutor } from '../src/server/app.js';
import { getHeadlessEnvironmentStatus, type FetchOptions } from '../src/server/discovery/fetcher.js';
import { runActionTool } from '../src/server/discovery/actionRunner.js';
import { closeHeadlessBrowser } from '../src/server/discovery/headlessBrowser.js';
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
import { startOrderSite, type OrderSite } from './helpers/orderSite.js';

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
    expect(responseCache.size()).toBe(0);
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

    it('leaves the status of a site alone when an approved call succeeds or is repaired', async () => {
      const { fetchOptions, approval } = visits({ '/api': { body: ITEMS } });
      const list = listTool('list', { effect: 'changes' });
      const broken = { status: 'broken', lastError: 'It moved' } as const;
      const blueprint = await store.saveSite({ ...site(list, apiTool('api', { effect: 'changes' })), ...broken });
      for (const toolName of ['list', 'api']) {
        expect(await executeTool({ blueprint, toolName, store, fetchOptions, approval })).toMatchObject({ ok: true });
        expect(await store.getSite('shop')).toMatchObject(broken);
      }

      const moved = { ...list, containerSelector: 'article', containerFallbackSelectors: ['li'] };
      const repair = { blueprint, tool: moved, html: LIST, url: SHOP, triggerReason: 'moved', store };
      expect(await healToolOnHtml(repair)).toMatchObject({ healed: true });
      expect(await store.getSite('shop')).toMatchObject(broken);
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

    it.each([
      ['its id', { slug: 'other' }, {}],
      ['its name', { id: 'site_2' }, {}],
      ['the command line', { id: 'site_2', slug: 'other' }, { replaces: 'site_shop' }],
    ])('keeps the label when a site found again replaces the one with %s', async (_, found, options) => {
      const labelled = [listTool('order', { effect: 'changes' }), listTool('list'), listTool('send', { kind: 'action' })];
      await store.saveSite(site(...labelled));
      const again = ['order', 'list', 'send'].map((name) => listTool(name, { id: `new_${name}` }));
      const { tools } = await store.saveSite({ ...site(...again), ...found }, options);
      expect(tools.map(effectOf)).toEqual(['changes', 'reads', 'changes']);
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

    describe.skipIf(!getHeadlessEnvironmentStatus().ready)('an approved click', { timeout: 30_000 }, () => {
      let shop: OrderSite;

      beforeEach(async () => {
        shop = await startOrderSite();
      });

      afterEach(() => shop.close());
      afterAll(closeHeadlessBrowser, 30_000);

      interface Run extends Partial<ToolSpec> {
        answer?: string;
        note?: string;
        healPolicy?: SiteBlueprint['healPolicy'];
        timeoutMs?: number;
        approved?: boolean;
      }

      async function run({ answer = '', note = 'Ada', healPolicy, timeoutMs = 20_000, approved = true, ...extra }: Run = {}) {
        const blueprint = await store.saveSite({
          ...site({ ...shop.tool, urlTemplate: `${shop.url}/order?answer=${answer}`, ...extra }),
          url: shop.url,
          origin: shop.url,
          allowLocalhost: true,
          healPolicy,
          status: 'broken',
          lastError: 'It moved',
        });
        const onAct = vi.fn();
        const result = await executeTool({
          blueprint,
          toolName: 'place_order',
          params: { note },
          store,
          fetchOptions: { timeoutMs },
          ...(approved ? { approval: { onAct } } : {}),
        });
        const saved = (await store.getSite('shop'))!;
        return {
          result,
          text: (result.data as { text?: string } | null)?.text,
          acts: onAct.mock.calls.length,
          saved,
          clicks: saved.tools[0].actionSteps!.at(-1)!.selector,
          events: await store.listHealEvents({ siteId: saved.id }),
        };
      }

      const withClick = (click: Partial<ActionStep>): ActionStep[] => {
        const [fill, send] = shop.tool.actionSteps!;
        return [fill, { ...send, ...click }];
      };
      const once = [{ note: 'Ada' }];
      const moved = 'Used "#place-order" because "#send" was gone.';

      it("follows the redirect to the site's answer", async () => {
        const { result, text, acts } = await run();
        expect(result).toMatchObject({ ok: true, url: `${shop.url}/thanks` });
        expect(result.note).toBeUndefined();
        expect(text).toBe('Thank you, Ada');
        expect(acts).toBe(1);
        expect(shop.orders).toEqual(once);
      });

      it('loads the page again when the answer is a place on it', async () => {
        const { result, text } = await run({ answer: 'hash' });
        expect(result).toMatchObject({ ok: true, url: `${shop.url}/order?answer=hash#done` });
        expect(text).toContain('Orders: 1');
        expect(shop.orders).toEqual(once);
      });

      it('sends the form on after a 307', async () => {
        const { result } = await run({ answer: '307' });
        expect(result).toMatchObject({ ok: true, url: `${shop.url}/thanks` });
        expect(shop.orders).toEqual(once);
      });

      it.each(['500', 'fetch 500', 'frame 500', 'moving 500'])('reports an error answer (%s)', async (answer) => {
        const { result } = await run({ answer });
        expect(result).toMatchObject({ ok: false, error: expect.stringContaining('HTTP 500') });
        expect(shop.orders).toEqual(once);
      });

      it('keeps the error of a page that moves on', async () => {
        const { result } = await run({ answer: 'link 500' });
        expect(result).toMatchObject({ ok: false, error: 'The site answered with HTTP 500' });
      });

      it('waits for the answer to an order when the page opens another one first', async () => {
        const { result } = await run({ answer: 'overtaken' });
        expect(result).toMatchObject({ ok: true, url: `${shop.url}/thanks` });
        expect(shop.orders).toEqual(once);
      });

      it('reports the error page of an order that the page did not wait for', async () => {
        const { result } = await run({ answer: 'overtaken broken' });
        expect(result).toMatchObject({ ok: false, error: 'The site answered with HTTP 500' });
        expect(shop.orders).toEqual(once);
      });

      it('names the asked address when no page opened', async () => {
        const urlTemplate = `${shop.url}/loop`;
        const { result, acts } = await run({ urlTemplate });
        expect(result).toMatchObject({ ok: false, url: urlTemplate, error: expect.stringContaining('redirects') });
        expect(acts).toBe(0);
      });

      it.each(['never', 'fetch never'])('gives up when the site does not answer (%s)', async (answer) => {
        const { result } = await run({ answer, timeoutMs: 8000 });
        expect(result).toMatchObject({ ok: false, error: expect.stringContaining('The site did not answer') });
        expect(shop.orders).toEqual(once);
      });

      it.each(['late', 'token', 'quick'])('waits for an order the page sends late (%s)', async (answer) => {
        const { result } = await run({ answer });
        expect(result).toMatchObject({ ok: true, url: `${shop.url}/thanks` });
        expect(shop.orders).toEqual(once);
      });

      it('says when it saw nothing sent', async () => {
        const { result } = await run({ answer: 'nothing' });
        expect(result).toMatchObject({
          ok: false,
          error: 'web2mcp did not see the website send anything after the last step.',
        });
        expect(shop.orders).toEqual([]);
      });

      it('waits for the answer when choosing from a list sends the order', async () => {
        const [fill] = shop.tool.actionSteps!;
        const { result } = await run({
          answer: 'list never',
          timeoutMs: 8000,
          actionSteps: [fill, { type: 'select', selector: 'select', value: '2' }],
        });
        expect(result).toMatchObject({ ok: false, error: expect.stringContaining('The site did not answer') });
        expect(shop.orders).toEqual(once);
      });

      it.each([
        { answer: 'list cut', error: 'The site did not answer' },
        { answer: 'list 404', error: 'The site answered with HTTP 404' },
      ])('reports a failed choice from a list before the next step ($answer)', async ({ answer, error }) => {
        const [fill, send] = shop.tool.actionSteps!;
        const { result } = await run({
          answer,
          actionSteps: [fill, { type: 'select', selector: 'select', value: '2' }, send],
        });
        expect(result).toMatchObject({ ok: false, error });
      });

      it('does not take a login page for an answer', async () => {
        const { result } = await run({ answer: 'login' });
        expect(result).toMatchObject({ ok: false, errorKind: 'auth_expired' });
        expect(shop.orders).toEqual(once);
      });

      it('says when the page after the order does not open', async () => {
        const { result } = await run({ answer: 'cut' });
        expect(result).toMatchObject({ ok: false, error: 'The page with the answer did not open.', statusCode: 0 });
        expect(shop.orders).toEqual(once);
      });

      it('goes on when only a beacon and another site fail', async () => {
        expect((await run({ answer: 'aside' })).result.ok).toBe(true);
        expect(shop.orders).toEqual(once);
      });

      it('sends an order once when it ends before the answer', async () => {
        const send = (note: string) =>
          runActionTool({
            url: `${shop.url}/order?answer=fetch never`,
            steps: shop.tool.actionSteps!,
            params: { note },
            allowLocalhost: true,
          });
        for (let round = 0; round < 6; round++) {
          await Promise.all(Array.from({ length: 10 }, (_, at) => send(`${round}-${at}`)));
        }
        await wait(1000);
        const notes = shop.orders.map(({ note }) => note);
        expect(notes.length).toBeGreaterThan(30);
        expect(notes).toEqual([...new Set(notes)]);
      }, 120_000);

      it('closes the page of an open order before the browser', async () => {
        await closeHeadlessBrowser();
        const launch = chromium.launch.bind(chromium);
        let pagesAtClose: number | undefined;
        const launching = vi.spyOn(chromium, 'launch').mockImplementationOnce(async (options) => {
          const browser = await launch(options);
          const close = browser.close.bind(browser);
          browser.close = () => {
            pagesAtClose = browser.contexts().flatMap((context) => context.pages()).length;
            return close();
          };
          return browser;
        });
        const running = run({ answer: 'fetch never' });
        await vi.waitFor(() => expect(shop.orders).toEqual(once), 15_000);
        await closeHeadlessBrowser();
        launching.mockRestore();
        expect(pagesAtClose).toBe(0);
        expect((await running).result.ok).toBe(false);
        expect(shop.orders).toEqual(once);
      }, 120_000);

      it('does not let a hang-up signal close the browser', async () => {
        const running = run({ answer: 'fetch never' });
        await vi.waitFor(() => expect(shop.orders).toEqual(once), 15_000);
        process.emit('SIGHUP');
        await wait(1000);
        shop.release();
        expect((await running).result.ok).toBe(true);
        expect(shop.orders).toEqual(once);
      });

      it('follows the click, not a redirect from before it', async () => {
        const { result } = await run({ answer: 'moved' });
        expect(result).toMatchObject({ ok: true, url: `${shop.url}/thanks` });
        expect(shop.orders).toEqual(once);
      });

      it.each(['never', 'thanks never'])('waits for an answer slower than the click (%s)', async (answer) => {
        const running = run({ answer, actionSteps: withClick({ timeoutMs: 1500 }) });
        await vi.waitFor(() => expect(shop.orders).toEqual(once), 15_000);
        await wait(3000);
        shop.release();
        expect((await running).result).toMatchObject({ ok: true, url: `${shop.url}/thanks` });
        expect(shop.orders).toEqual(once);
      });

      it('reports a dropped connection', async () => {
        const { result } = await run({ answer: 'drop' });
        expect(result).toMatchObject({
          ok: false,
          error: 'The site did not answer',
          statusCode: 0,
          url: `${shop.url}/order?answer=drop`,
        });
        expect(shop.orders).toEqual(once);
      });

      it("does not take the page's words for a click", async () => {
        const { result } = await run({ answer: 'covered', actionSteps: withClick({ timeoutMs: 1500 }) });
        expect(result.ok).toBe(false);
        expect(shop.orders).toEqual([]);
      });

      it("does not pass the form's values on", async () => {
        await run({ answer: 'frame' });
        expect(shop.orders).toEqual(once);
      });

      it('finds a moved button once, and saves it', async () => {
        const { result, clicks, saved } = await run({ actionSteps: withClick({ selector: '#send' }) });
        expect(result).toMatchObject({ ok: true, healed: true, note: moved });
        expect(clicks).toBe('#place-order');
        expect(saved).toMatchObject({ status: 'broken', lastError: 'It moved' });
        expect(shop.orders).toEqual(once);
      });

      const thanks = { containerSelector: 'body', fields: [field('title', { selector: 'p' })] };
      const gone = field('more', { selector: '#gone' });
      it.each<{ saving: string } & Run>([
        { saving: 'a button', answer: 'fetch json' },
        { saving: 'a button and its answer', ...thanks },
        { saving: 'a proposed button and its answer', ...thanks, healPolicy: 'propose' },
        { saving: 'a field that is gone', ...thanks, fields: [...thanks.fields, gone] },
      ])('saves nothing that was typed with the repair of $saving', async ({ saving, ...order }) => {
        const { result, events } = await run({ ...order, note: 'SECRET-42', actionSteps: withClick({ selector: '#send' }) });
        expect(JSON.stringify(result)).toContain('SECRET-42');
        expect(events).not.toEqual([]);
        const files = await fsp.readdir(dataDir, { recursive: true, withFileTypes: true });
        for (const file of files.filter((entry) => entry.isFile())) {
          expect(await fsp.readFile(path.join(file.parentPath, file.name), 'utf8')).not.toContain('SECRET-42');
        }
      });

      it.each([
        { page: '/cut', values: { in: 'query' }, step: 'wait', acts: 1, error: expect.any(String) },
        { page: '/broken', values: { in: 'query' }, step: 'wait', acts: 1, error: 'The site answered with HTTP 500' },
        { page: '/thanks', values: { in: 'query' }, step: 'click', acts: 1, error: expect.stringContaining('#gone') },
        { page: '/cut', values: {}, step: 'wait', acts: 0, error: expect.any(String) },
      ] as const)('acts by opening an address with a value ($page, $values)', async ({ page, values, step, acts, error }) => {
        const [note] = shop.tool.params;
        const opened = await run({
          urlTemplate: shop.url + page,
          params: [{ ...note, ...values }],
          actionSteps: [{ type: step, selector: step === 'click' ? '#gone' : undefined, timeoutMs: 500 }],
        });
        expect(opened).toMatchObject({ acts, result: { ok: false, error } });
      });

      it('accepts an order with a value in its address when its page opens with an error code', async () => {
        const [note] = shop.tool.params;
        const { result, acts } = await run({ answer: 'page 404', params: [{ ...note, in: 'query' }] });
        expect(result).toMatchObject({ ok: true, url: `${shop.url}/thanks` });
        expect(acts).toBe(1);
        expect(shop.orders).toEqual(once);
      });

      it('proposes the repair after sending', async () => {
        const { result, text, clicks, events } = await run({
          actionSteps: withClick({ selector: '#send' }),
          healPolicy: 'propose',
        });
        expect(result).toMatchObject({ ok: true, note: moved });
        expect(result.error).toBeUndefined();
        expect(text).toBe('Thank you, Ada');
        expect(clicks).toBe('#send');
        expect(events).toMatchObject([{ status: 'pending', diffs: [{ after: '#place-order' }] }]);
        expect(shop.orders).toEqual(once);
      });

      it('says what it clicked with repairs off', async () => {
        const { result, clicks, events } = await run({
          actionSteps: withClick({ selector: '#send' }),
          healPolicy: 'off',
        });
        expect(result).toMatchObject({ ok: true, note: moved });
        expect(clicks).toBe('#send');
        expect(events).toEqual([]);
        expect(shop.orders).toEqual(once);
      });

      it('saves no repair when the site refuses', async () => {
        const { result, clicks, events } = await run({
          answer: '500',
          actionSteps: withClick({ selector: '#send' }),
        });
        expect(result).toMatchObject({ ok: false, note: moved });
        expect(clicks).toBe('#send');
        expect(events).toEqual([]);
        expect(shop.orders).toEqual(once);
      });

      it('says what it clicked when the answer is on a blocked address', async () => {
        const { result } = await run({ answer: 'blocked', actionSteps: withClick({ selector: '#send' }) });
        expect(result).toMatchObject({ ok: false, errorKind: 'invalid_input', note: moved });
        expect(shop.orders).toEqual(once);
      });

      it('says what it clicked for a step without a selector', async () => {
        const { result } = await run({ actionSteps: withClick({ selector: undefined }) });
        expect(result).toMatchObject({ ok: true, note: 'Used "#place-order".' });
      });

      it('stops when no button matches', async () => {
        const steps = withClick({ selector: '#cancel', description: 'Cancel subscription' });
        const filled = await run({ actionSteps: steps });
        expect([filled.result.ok, filled.acts]).toEqual([false, 1]);
        const untouched = await run({ actionSteps: steps.slice(1) });
        expect([untouched.result.ok, untouched.acts]).toEqual([false, 0]);
        expect(shop.orders).toEqual([]);
      });

      it('shortens a long answer', async () => {
        const { text } = await run({ note: 'a'.repeat(3000) });
        expect(text).toHaveLength(2000);
      });

      it('leaves the status of the site alone when it reads the answer', async () => {
        const { result, saved } = await run({ containerSelector: 'body', fields: [field('title', { selector: 'p' })] });
        expect(result).toMatchObject({ ok: true, data: [{ title: 'Thank you, Ada' }] });
        expect(saved).toMatchObject({ status: 'broken', lastError: 'It moved' });
      });

      it.each([
        { answer: 'confirm', asked: 'Sure? '.repeat(50).slice(0, 200) },
        { answer: 'prompt', asked: 'How many lamps?' },
      ])('reports a question it answered no ($answer)', async ({ answer, asked }) => {
        const { result } = await run({ answer });
        expect(result).toMatchObject({ ok: false, error: `The page asked "${asked}" and web2mcp answered no.` });
        expect(shop.orders).toEqual([]);
      });

      it.each(['alert', 'leaving'])('goes on when the page only tells it something (%s)', async (answer) => {
        const { result } = await run({ answer });
        expect(result).toMatchObject({ ok: true, url: `${shop.url}/thanks` });
        expect(shop.orders).toEqual(once);
      });

      it.each(['window', 'blank'])('reports a new window it cannot read (%s)', async (answer) => {
        const { result } = await run({ answer });
        expect(result).toMatchObject({
          ok: false,
          error: 'The answer opened in a new window, which web2mcp cannot read.',
        });
        expect(shop.orders).toEqual(once);
      });

      it('lets actions that only read ask questions and open windows', async () => {
        const reading = { effect: 'reads', approved: false } as const;
        expect((await run({ ...reading, answer: 'confirm' })).result.ok).toBe(true);
        expect((await run({ ...reading, answer: 'blank' })).result.ok).toBe(true);
        expect(shop.orders).toEqual(once);
      });

      it('keeps the status of the page when an action that only reads gets no answer', async () => {
        const { result } = await run({ effect: 'reads', approved: false, answer: 'drop' });
        expect(result).toMatchObject({ ok: false, statusCode: 200 });
      });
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
          await store.deleteSite('shop');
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

          const saved = await post('', { tool: { ...placeOrder, effect: 'reads' } });
          expect(await saved.json()).toMatchObject({ tool: { effect: 'reads' } });
          expect((await store.getSite('shop'))!.tools).toMatchObject([{ effect: 'reads' }]);
        } finally {
          await web.close();
        }
      });
    });
  });
});
