import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { effectOf, requestMessage } from '../src/shared/requests.js';
import type { ActionRequest, ExecutionResult, FieldRecipe, StudioEvent } from '../src/shared/types.js';
import { createApp, createDefaultToolExecutor, type CreateAppOptions, type UnlatchApp } from '../src/server/app.js';
import { getHeadlessEnvironmentStatus } from '../src/server/discovery/fetcher.js';
import { closeHeadlessBrowser } from '../src/server/discovery/headlessBrowser.js';
import type { McpToolExecutor } from '../src/server/mcp/mcpServerFactory.js';
import { createRequestDesk } from '../src/server/requests/requestDesk.js';
import { createBlueprintStore, type BlueprintStore } from '../src/server/store/blueprintStore.js';
import { startOrderSite, type OrderSite } from './helpers/orderSite.js';

const INVOKE = '/api/sites/shop/tools/place_order/invoke';

describe('requests over HTTP and on the command line', () => {
  let dataDir: string;
  let store: BlueprintStore;
  let shop: OrderSite;
  let web: UnlatchApp | undefined;
  let server: http.Server;
  let origin: string;
  const execute = vi.fn<McpToolExecutor>();

  const saveShop = (urlTemplate = shop.tool.urlTemplate) =>
    store.saveSite({
      id: 'site_shop',
      slug: 'shop',
      name: 'Lamp shop',
      url: shop.url,
      origin: shop.url,
      description: '',
      status: 'healthy',
      version: 1,
      allowLocalhost: true,
      tools: [{ ...shop.tool, urlTemplate }],
      createdAt: '2026-12-31T00:00:00.000Z',
      updatedAt: '2026-12-31T00:00:00.000Z',
    });

  const start = async (options: CreateAppOptions = {}) => {
    web = createApp({ store, apiToken: '', ...options });
    server = http.createServer(web.app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return web;
  };

  const call = async (method: string, address: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(origin + address, {
      method,
      headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : undefined };
  };

  const otherProcess = () => createRequestDesk({ store: createBlueprintStore(dataDir), executeToolFn: execute });
  const propose = async (note: string) =>
    otherProcess().propose((await store.getSite('shop'))!, 'place_order', { note }, { origin: 'Claude' });

  beforeEach(async () => {
    dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'unlatch-requests-'));
    store = createBlueprintStore(dataDir);
    shop = await startOrderSite();
    await saveShop();
    execute.mockReset().mockImplementation(async (_site, _tool, _params, options) => {
      options!.approval!.onAct();
      return { ok: true, url: `${shop.url}/thanks` } as ExecutionResult;
    });
  });

  afterEach(async () => {
    if (web) {
      await web.close();
      await new Promise((resolve) => server.close(resolve));
      web = undefined;
    }
    await shop.close();
    await fsp.rm(dataDir, { recursive: true, force: true, maxRetries: 3 });
  });

  it.each([
    ['REST', '/api/v1/shop/place_order', { note: 'Ada' }],
    ['Studio', INVOKE, { params: { note: 'Ada' } }],
  ])('asks first (%s)', async (from, address, body) => {
    await start({ executeToolFn: execute });
    const asked = await call('POST', address, body);
    expect(asked).toMatchObject({
      status: 202,
      body: { request: { state: 'waiting', origin: from, values: [{ name: 'note', value: 'Ada' }] } },
    });
    const { request, message, statusUrl } = asked.body;
    expect(message).toBe(`Nothing has been sent. The user must open unlatch and answer request ${request.id} there.`);
    expect(await call('GET', statusUrl)).toEqual({ status: 200, body: { request, message } });
    expect(execute).not.toHaveBeenCalled();

    expect(await call('POST', `${statusUrl}/send`)).toMatchObject({
      status: 202,
      body: {
        request: { state: 'sending', answeredIn: 'studio' },
        message: 'The user said yes and it is being sent.',
      },
    });
    await vi.waitFor(async () => expect((await call('GET', statusUrl)).body.request.state).toBe('accepted'), 5000);
    expect(execute).toHaveBeenCalledOnce();
  });

  it('never gives an action the label "Reads" of the tool it replaces', async () => {
    await start({ executeToolFn: execute });
    const list = { ...shop.tool, kind: 'collection' };
    for (const [tool, effect] of [
      [{ ...shop.tool, effect: 'reads' }, 'reads'],
      [shop.tool, 'changes'],
      [{ ...shop.tool, effect: 'reads' }, 'reads'],
      [shop.tool, 'changes'],
      [{ ...list, effect: 'changes' }, 'changes'],
      [list, 'changes'],
    ] as const) {
      const { body } = await call('POST', '/api/sites/shop/tools', { tool });
      const saved = (await store.getSite('shop'))!.tools;
      expect([body.tool, ...saved].map(effectOf)).toEqual([effect, effect]);
    }
  });

  it('never loses "Changes" when a tool is replaced without a label', async () => {
    await start({ executeToolFn: execute });
    const list = { ...shop.tool, kind: 'collection' as const, actionSteps: undefined };
    const replace = async (tool: unknown) =>
      effectOf((await call('POST', '/api/sites/shop/tools', { tool })).body.tool);
    expect(await replace(list)).toBe('changes');

    const reads = { ...list, id: 'tool_list', name: 'list' };
    await store.mutateSite('shop', (site) => ({ ...site, tools: [reads] }), {});
    expect(await replace({ ...shop.tool, id: reads.id })).toBe('changes');
  });

  it('refuses a new tool under a taken name and changes nothing', async () => {
    await start({ executeToolFn: execute });
    const before = await store.getSite('shop');

    expect(await call('POST', '/api/sites/shop/tools', { tool: { ...shop.tool, id: 'custom-place_order-1' } })).toEqual({
      status: 409,
      body: { error: 'Another tool is already named "place_order".' },
    });
    expect(await store.getSite('shop')).toEqual(before);
  });

  it('refuses a changed tool that gives two fields one name', async () => {
    await start({ executeToolFn: execute });
    const fingerprint = { valueType: 'text', lengthMin: 0, lengthMax: 9, lengthAvg: 2, semanticTokens: [], preferredTags: [], attributeHints: [], structuralDepth: 1, sampleValues: [] } as FieldRecipe['fingerprint'];
    const field: FieldRecipe = { name: 'size', description: 'Size', strategy: 'css', selector: 'b', fallbackSelectors: [], valueType: 'text', required: false, fingerprint };
    const tool = { ...shop.tool, fields: [field, { ...field, selector: 'i' }] };

    expect(await call('POST', '/api/sites/shop/tools', { tool })).toEqual({
      status: 400,
      body: { error: 'Two fields are named "size". Give each field a name of its own.' },
    });
    await store.mutateSite('shop', (site) => ({ ...site, tools: [tool] }), {});
    expect((await call('POST', '/api/sites/shop/tools', { tool: { ...tool, cacheTtlSeconds: 60 } })).status).toBe(200);
  });

  it('refuses a tool with the id of one tool and the name of another', async () => {
    await start({ executeToolFn: execute });
    await store.mutateSite('shop', (site) => ({
      ...site,
      tools: [{ ...shop.tool, id: 'tool_list', name: 'list' }, shop.tool],
    }), {});
    const before = await store.getSite('shop');

    expect(await call('POST', '/api/sites/shop/tools', { tool: { ...shop.tool, name: 'list' } })).toEqual({
      status: 409,
      body: { error: 'Another tool is already named "list".' },
    });
    expect(await store.getSite('shop')).toEqual(before);
  });

  it('lets only the user answer', async () => {
    const { id } = await propose('Ada');
    await start({ executeToolFn: execute, apiToken: 'secret' });
    const token = { authorization: 'Bearer secret' };
    for (const [method, address] of [
      ['POST', `/api/requests/${id}/send`],
      ['POST', `/api/requests/${id}/decline`],
      ['DELETE', '/api/requests'],
      ['GET', '/api/requests'],
      ['GET', `/api/requests/${id}`],
    ]) {
      for (const foreign of ['https://evil.example', 'null']) {
        expect((await call(method, address, undefined, { ...token, origin: foreign })).status).toBe(403);
      }
      expect((await call(method, address)).status).toBe(401);
      expect((await call(method, address, undefined, { authorization: 'Bearer wrong' })).status).toBe(401);
    }
    expect((await call('GET', `/api/requests/${id}`, undefined, token)).body.request.state).toBe('waiting');
    expect((await call('POST', `/api/requests/${id}/send`, undefined, { ...token, origin })).status).toBe(202);
  });

  it('says why a request was refused', async () => {
    await start({ executeToolFn: execute });
    expect(await call('POST', INVOKE, { params: {} })).toEqual({
      status: 400,
      body: { ok: false, error: 'Missing: note' },
    });
    for (const [method, address] of [
      ['GET', ''],
      ['POST', '/send'],
      ['POST', '/decline'],
    ]) {
      expect(await call(method, `/api/requests/999999${address}`)).toEqual({
        status: 404,
        body: { error: 'Request 999999 not found' },
      });
    }
    const asked = [];
    for (const note of ['1', '2', '3', '4', '5', '6']) asked.push(await call('POST', INVOKE, { params: { note } }));
    expect(asked.map(({ status }) => status)).toEqual([202, 202, 202, 202, 202, 429]);

    const address = `/api/requests/${asked[0].body.request.id}`;
    expect(await call('POST', `${address}/decline`)).toMatchObject({
      status: 202,
      body: { request: { state: 'declined' } },
    });
    expect((await call('POST', `${address}/send`)).status).toBe(409);
    expect(await call('DELETE', '/api/requests')).toEqual({ status: 204, body: undefined });
    const { requests } = (await call('GET', '/api/requests')).body as { requests: ActionRequest[] };
    expect(requests.map(({ values }) => values[0].value)).toEqual(['5', '4', '3', '2']);
    expect(execute).not.toHaveBeenCalled();
  });

  it('announces requests from other processes, without their values', async () => {
    const old = await propose('MARKER-1');
    const onRequestWaiting = vi.fn<(request: ActionRequest) => void>();
    const events: StudioEvent[] = [];
    const { eventBus, close } = await start({ executeToolFn: execute, onRequestWaiting });
    vi.spyOn(eventBus, 'emit').mockImplementation((event) => void events.push(event));
    await vi.waitFor(() => expect(onRequestWaiting).toHaveBeenCalled(), 5000);
    events.length = 0;

    const { id } = await propose('MARKER-2');
    await vi.waitFor(() => expect(events).toHaveLength(1), 5000);
    await otherProcess().answer(id, 'decline', 'ai_app');
    await vi.waitFor(() => expect(events).toHaveLength(2), 5000);
    expect(events).toMatchObject([
      { type: 'request_waiting', siteSlug: 'shop', toolName: 'place_order', data: { requestId: id, state: 'waiting' } },
      { type: 'request_updated', data: { requestId: id, state: 'declined' } },
    ]);
    expect(JSON.stringify(events)).not.toContain('MARKER');

    await close();
    await propose('MARKER-3');
    await wait(1500);
    expect(onRequestWaiting.mock.calls.map(([request]) => request.id)).toEqual([old.id, id]);
  });

  describe.skipIf(!getHeadlessEnvironmentStatus().ready)('with a real order', () => {
    afterAll(closeHeadlessBrowser, 30_000);

    it('finishes sending before it closes', async () => {
      await saveShop(`${shop.url}/order?answer=never`);
      const { requests, close } = await start();
      const { body } = await call('POST', '/api/v1/shop/place_order', { note: 'Ada' });
      await call('POST', `${body.statusUrl}/send`);
      await vi.waitFor(() => expect(shop.orders).toEqual([{ note: 'Ada' }]), 15_000);
      const signalHandlers = () => process.listenerCount('SIGINT') + process.listenerCount('SIGTERM');
      const whileSending = signalHandlers();
      const closing = close();
      await wait(300);
      shop.release();
      await closing;
      expect(await requests.get(body.request.id)).toMatchObject({
        state: 'accepted',
        answerUrl: `${shop.url}/thanks`,
      });
      expect(shop.orders).toHaveLength(1);
      expect(whileSending).toBe(signalHandlers());
    }, 60_000);

    it('waits for the answer on the command line', async () => {
      const desk = createRequestDesk({ store, executeToolFn: createDefaultToolExecutor(store) });
      const invoke = (...args: string[]) =>
        new Promise<{ code: number; out: string; err: string }>((resolve) =>
          execFile(
            process.execPath,
            ['--import', 'tsx', 'src/cli/index.ts', 'invoke', 'shop', 'place_order', ...args],
            { env: { ...process.env, UNLATCH_DATA_DIR: dataDir } },
            (error, out, err) => resolve({ code: Number(error?.code ?? 0), out, err }),
          ),
        );
      const answered = async (answer: 'send' | 'decline') => {
        const run = invoke('{"note":"Ada"}');
        const waiting = await vi.waitFor(async () => {
          const open = (await desk.list()).find(({ state }) => state === 'waiting');
          expect(open).toBeDefined();
          return open!;
        }, 40_000);
        await desk.answer(waiting.id, answer, 'studio');
        const { code, out, err } = await run;
        expect(err).toContain(`answer request ${waiting.id}`);
        const request = JSON.parse(out);
        expect(err).toContain(requestMessage(request));
        return { code, request };
      };

      expect(await answered('decline')).toMatchObject({
        code: 2,
        request: { state: 'declined', origin: 'Command line' },
      });
      expect(shop.orders).toEqual([]);
      expect(await answered('send')).toMatchObject({
        code: 0,
        request: { state: 'accepted', data: { text: 'Thank you, Ada' } },
      });
      expect(shop.orders).toEqual([{ note: 'Ada' }]);

      const dry = await invoke('{"note":"Eve"}', '--dry-run');
      expect({ code: dry.code, result: JSON.parse(dry.out) }).toMatchObject({
        code: 2,
        result: { errorKind: 'needs_approval' },
      });
      expect(await invoke()).toMatchObject({ code: 1, out: '', err: expect.stringContaining('Missing: note') });
      expect(await desk.list()).toHaveLength(2);
    }, 120_000);
  });
});
