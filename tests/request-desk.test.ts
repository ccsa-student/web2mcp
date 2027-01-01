import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { REQUEST_LIMITS, requestMessage } from '../src/shared/requests.js';
import type { ExecutionResult, SiteBlueprint, ToolSpec } from '../src/shared/types.js';
import { createDefaultToolExecutor } from '../src/server/app.js';
import { getHeadlessEnvironmentStatus } from '../src/server/discovery/fetcher.js';
import { closeHeadlessBrowser } from '../src/server/discovery/headlessBrowser.js';
import type { McpToolExecutor } from '../src/server/mcp/mcpServerFactory.js';
import { createStdioToolExecutor } from '../src/server/mcp/stdioRunner.js';
import { createRequestDesk, type RequestDesk } from '../src/server/requests/requestDesk.js';
import { createBlueprintStore, type BlueprintStore } from '../src/server/store/blueprintStore.js';
import { startOrderSite, type OrderSite } from './helpers/orderSite.js';

const SHOP = 'https://shop.test';
const from = { origin: 'Claude' };
const done = { ok: true, url: `${SHOP}/thanks`, data: { text: 'Thank you' } } as ExecutionResult;

const order: ToolSpec = {
  id: 'tool_place_order',
  name: 'place_order',
  description: 'Order a lamp',
  kind: 'action',
  method: 'GET',
  urlTemplate: `${SHOP}/order`,
  params: [
    { name: 'note', type: 'string', description: 'Note', required: true },
    { name: 'amount', type: 'number', description: 'Amount', required: false, defaultValue: 2 },
    { name: 'gift', type: 'boolean', description: 'Gift', required: false },
  ],
  fields: [],
  actionSteps: [
    { type: 'fill', selector: '[name="note"]', paramName: 'note' },
    { type: 'wait', timeoutMs: 1 },
    { type: 'fill', selector: '#shop', value: 'Main' },
    { type: 'select', selector: '#amount', paramName: 'amount' },
    { type: 'click', selector: '#place-order', description: 'Place order' },
  ],
};
const [note] = order.params;
const fewerSteps = { ...order, actionSteps: order.actionSteps!.slice(1) };
const otherAddress = { ...order, urlTemplate: `${SHOP}/other` };

const siteWith = (tool: ToolSpec, extra: Partial<SiteBlueprint> = {}): SiteBlueprint => ({
  id: 'site_shop',
  slug: 'shop',
  name: 'Shop',
  url: SHOP,
  origin: SHOP,
  description: '',
  status: 'healthy',
  version: 1,
  tools: [tool],
  createdAt: '2026-12-31T00:00:00.000Z',
  updatedAt: '2026-12-31T00:00:00.000Z',
  ...extra,
});

describe('request desk', () => {
  let dir: string;
  let store: BlueprintStore;
  let clock: number;
  let site: SiteBlueprint;
  let execute: Mock<McpToolExecutor>;
  let desk: RequestDesk;

  const makeDesk = (executeToolFn: McpToolExecutor = execute) =>
    createRequestDesk({ store, executeToolFn, now: () => clock });
  const propose = (params: Record<string, unknown> = { note: 'Ada' }) =>
    desk.propose(site, 'place_order', params, from);
  const send = async (id: string) => {
    await desk.answer(id, 'send', 'studio');
    await desk.idle();
    return (await desk.get(id))!;
  };
  const runs = (end: () => ExecutionResult | Promise<ExecutionResult>, acts = true) =>
    execute.mockImplementation(async (_site, _tool, _params, options) => {
      if (acts) options!.approval!.onAct();
      return end();
    });
  const holdRun = (result: ExecutionResult) => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    runs(() => held.then(() => result));
    return release;
  };

  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'web2mcp-desk-'));
    store = createBlueprintStore(dir);
    clock = Date.now();
    site = await store.saveSite(siteWith(order));
    execute = vi.fn();
    runs(() => done);
    desk = makeDesk();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await desk.idle();
    await fsp.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });

  it('shows exactly what it sends', async () => {
    const request = await propose({ note: 'Ada', gift: null, secret: 'x' });
    expect(request).toMatchObject({
      state: 'waiting',
      url: `${SHOP}/order`,
      origin: 'Claude',
      values: [
        { name: 'note', value: 'Ada' },
        { name: 'amount', value: '2' },
      ],
      steps: [
        'Fill note with "Ada"',
        'Fill #shop with "Main"',
        'Choose "2" for amount',
        'Click Place order',
      ],
    });
    expect(request).not.toHaveProperty('params');
    expect(request).not.toHaveProperty('recipe');
    expect(execute).not.toHaveBeenCalled();

    await send(request.id);
    expect(execute.mock.calls.map(([, , params]) => params)).toEqual([{ note: 'Ada', amount: 2 }]);
  });

  it.each([
    [{ description: '', paramName: 'note' }, 'Click #place-order'],
    [{ description: 'Place order', paramName: 'note' }, 'Click Place order'],
  ])('names the button of %j', async (click, expected) => {
    site = siteWith({ ...order, actionSteps: [{ type: 'click', selector: '#place-order', ...click }] });
    expect((await propose()).steps).toEqual([expected]);
  });

  it('shows characters nobody can see, and sends them unchanged', async () => {
    const text = 'Ada\nBob\u200b\u202e ❤️';
    const { id, values, steps } = await propose({ note: text });
    expect(values[0].value).toBe('Ada↵Bob[U+200B][U+202E] ❤️');
    expect(steps[0]).toBe('Fill note with "Ada↵Bob[U+200B][U+202E] ❤️"');
    await send(id);
    expect(execute.mock.calls[0][2].note).toBe(text);
  });

  it('shows the body of an API call', async () => {
    site = siteWith({
      ...order,
      kind: 'collection',
      effect: 'changes',
      sourceMode: 'json_api',
      method: 'POST',
      requestBodyTemplate: { shop: 'Main' },
      params: [{ ...note, in: 'body' }],
      actionSteps: undefined,
    });
    expect((await propose()).steps).toEqual(['Send {"shop":"Main","note":"Ada"}']);
  });

  it('names the saved headers that go along, never their values', async () => {
    const headers = { Authorization: 'Bearer s3cr3t-t0ken-1', 'X-Shop': 'main-street' };
    site = siteWith(order, { headers });
    const request = await propose();
    expect(request.steps[0]).toBe('Use the saved headers Authorization, X-Shop');
    expect(JSON.stringify(request)).not.toMatch(/s3cr3t|main-street/);

    site = siteWith({ ...order, urlTemplate: 'https://elsewhere.test/order' }, { headers });
    expect((await propose()).steps[0]).toBe('Fill note with "Ada"');
  });

  it.each([
    [{}, 'Missing: note'],
    [{ note: 5 }, '"note" must be a string'],
    [{ note: 'Ada', amount: '3' }, '"amount" must be a number'],
    [{ note: 'Ada', amount: Infinity }, '"amount" must be a number'],
  ])('refuses %j', async (params, message) => {
    await expect(propose(params)).rejects.toMatchObject({ statusCode: 400, message });
    expect(await desk.list()).toEqual([]);
  });

  it('refuses a page looked up after the yes', async () => {
    site = siteWith({
      ...order,
      kind: 'detail',
      effect: 'changes',
      params: [
        { ...note, name: 'query', required: false },
        { ...note, name: 'url', required: false, in: 'url' },
      ],
      actionSteps: undefined,
    });
    await expect(propose({ query: 'Lamp' })).rejects.toMatchObject({ statusCode: 400 });
    expect(await propose({ url: `${SHOP}/lamp` })).toMatchObject({ url: `${SHOP}/lamp` });
  });

  it('refuses an address it may not open', async () => {
    site = siteWith({ ...order, urlTemplate: `${SHOP}/{note}`, params: [{ ...note, in: 'path' }] });
    await expect(propose({ note: '..' })).rejects.toMatchObject({ statusCode: 400 });

    const checkUrl = vi.fn(() => {
      throw new Error('robots.txt');
    });
    await expect(
      desk.propose(site, 'place_order', { note: 'a b' }, { ...from, checkUrl }),
    ).rejects.toThrow('robots.txt');
    expect(checkUrl).toHaveBeenCalledWith(`${SHOP}/a%20b`);
    expect(await desk.list()).toEqual([]);
  });

  it('asks once for the same values', async () => {
    const [{ id }, second] = await Promise.all([propose(), propose()]);
    expect(second.id).toBe(id);

    const release = holdRun(done);
    await desk.answer(id, 'send', 'studio');
    expect(await propose()).toMatchObject({ id, state: 'sending' });
    site = siteWith(fewerSteps);
    expect(await propose()).toMatchObject({ id, state: 'sending' });
    release();
    await desk.idle();
    expect((await propose()).id).not.toBe(id);
  });

  it('asks for each of two tools with the same values', async () => {
    site = siteWith(order, { tools: [order, { ...order, id: 'tool_book', name: 'book' }] });
    const { id } = await propose();
    const other = await desk.propose(site, 'book', { note: 'Ada' }, from);
    expect(other).toMatchObject({ toolName: 'book', state: 'waiting' });
    expect(other.id).not.toBe(id);
    await send(id);
    expect((await desk.get(other.id))!.state).toBe('waiting');
  });

  it('asks anew when the tool changed', async () => {
    const { id } = await propose();
    site = siteWith(otherAddress);
    expect((await propose()).id).not.toBe(id);
  });

  it('lets five wait per site', async () => {
    const first = await propose({ note: '1' });
    for (const text of ['2', '3', '4', '5']) await propose({ note: text });
    await expect(propose({ note: '6' })).rejects.toMatchObject({ statusCode: 429 });
    expect((await propose({ note: '1' })).id).toBe(first.id);
    expect(
      await desk.propose({ ...site, id: 'site_other' }, 'place_order', { note: '6' }, from),
    ).toMatchObject({ state: 'waiting' });

    await desk.answer(first.id, 'decline', 'studio');
    expect(await propose({ note: '6' })).toMatchObject({ state: 'waiting' });
  });

  it.each([
    [true, 'accepted'],
    [false, 'unclear'],
  ])('warns about a repeat for 10 minutes, ok: %s', async (ok, state) => {
    runs(() => ({ ...done, ok }));
    const { id } = await propose();
    await send(id);
    site = siteWith(fewerSteps);
    const time = new Date(clock).toTimeString().slice(0, 5);
    const again = await propose();
    expect(again.warning).toBe(`The same values were sent at ${time}. Result: ${state}.`);
    expect((await propose({ note: 'Bob' })).warning).toBeUndefined();

    await desk.answer(again.id, 'decline', 'studio');
    clock += REQUEST_LIMITS.repeatMs + 1;
    expect((await propose()).warning).toBeUndefined();
  });

  it('does not warn when nothing was sent', async () => {
    runs(() => ({ ...done, ok: false }), false);
    await send((await propose()).id);
    expect((await propose()).warning).toBeUndefined();
  });

  it('sends nothing without a valid yes', async () => {
    const { id } = await propose();
    expect(await desk.answer(id, 'decline', 'ai_app')).toMatchObject({
      state: 'declined',
      answeredIn: 'ai_app',
    });
    await expect(desk.answer(id, 'send', 'studio')).rejects.toMatchObject({ statusCode: 409 });
    await expect(desk.answer('999999', 'send', 'studio')).rejects.toMatchObject({ statusCode: 404 });

    const late = await propose();
    clock += REQUEST_LIMITS.expiresMs;
    await expect(desk.answer(late.id, 'send', 'studio')).rejects.toMatchObject({ statusCode: 409 });
    await desk.idle();
    expect(execute).not.toHaveBeenCalled();
  });

  const fail = () => ({ ...done, ok: false, error: 'No' });
  const crash = () => {
    throw new Error('No');
  };
  it.each([
    ['not_sent', 'a failure before', false, fail],
    ['unclear', 'a failure after', true, fail],
    ['not_sent', 'an error before', false, crash],
    ['unclear', 'an error after', true, crash],
  ])('says %s for %s the first step', async (state, _name, acts, end) => {
    runs(end, acts);
    expect(await send((await propose()).id)).toMatchObject({ state, error: 'No' });
    expect(execute).toHaveBeenCalledOnce();
  });

  const changed = 'The tool or its site changed after you were asked';
  const gone = 'The tool no longer exists';
  const branch = {
    id: 'branch',
    pattern: '/',
    depth: 0,
    samples: [],
    linkCount: 0,
    state: 'live' as const,
    enabled: false,
  };
  const twoOfOneName = siteWith(order, {
    tools: [{ ...otherAddress, id: 'tool_old', branchId: branch.id }, order],
    tree: [{ ...branch, id: 'root', enabled: true }, { ...branch, parentId: 'root' }],
  });
  it.each<[string, string, SiteBlueprint | undefined]>([
    ['its steps change', changed, siteWith(fewerSteps)],
    ['its address changes', changed, siteWith(otherAddress)],
    ['its inputs change', changed, siteWith({ ...order, params: [note] })],
    ['its body changes', changed, siteWith({ ...order, requestBodyTemplate: { shop: 'Main' } })],
    ['its kind of call changes', changed, siteWith({ ...order, isGraphql: true })],
    ['the tool is removed', gone, siteWith(order, { tools: [] })],
    [
      'its branch is switched off',
      gone,
      siteWith({ ...order, branchId: branch.id }, { tree: [branch] }),
    ],
    ['a switched-off tool takes its name', gone, twoOfOneName],
    ['the site is deleted', gone, undefined],
  ])('sends nothing after %s', async (_name, error, edited) => {
    const { id } = await propose();
    await (edited ? store.saveSite(edited) : store.deleteSite(site.id));
    const request = await send(id);
    expect(request).toMatchObject({ state: 'not_sent', error });
    expect(requestMessage(request)).toBe(`Nothing was sent: ${error}`);
    expect(execute).not.toHaveBeenCalled();
  });

  it('refuses a name that a switched-off tool has too', async () => {
    site = twoOfOneName;
    await expect(propose()).rejects.toMatchObject({ statusCode: 404 });
  });

  const headers = { 'X-Shop': 'main-street' };
  it.each<[string, Partial<SiteBlueprint>, Partial<SiteBlueprint>, string]>([
    ['is added', {}, { headers }, 'not_sent'],
    ['is replaced', { headers }, { headers: { Authorization: 'main-street' } }, 'not_sent'],
    ['is removed', { headers }, {}, 'not_sent'],
    ['now goes along', { headers, origin: 'https://elsewhere.test' }, { headers }, 'not_sent'],
    ['has a new value', { headers }, { headers: { 'X-Shop': 'side-street' } }, 'accepted'],
  ])('when a saved header %s', async (_name, before, after, state) => {
    site = await store.saveSite(siteWith(order, before));
    const { id } = await propose();
    await store.saveSite(siteWith(order, after));
    expect(await send(id)).toMatchObject({ state });
    expect(execute).toHaveBeenCalledTimes(state === 'accepted' ? 1 : 0);
  });

  it('still sends when only the order of the keys changed', async () => {
    const { id } = await propose();
    const params = order.params.map(({ name, ...rest }) => ({ ...rest, name }));
    await store.saveSite(siteWith({ ...order, params }));
    expect(await send(id)).toMatchObject({ state: 'accepted' });
  });

  it('does not start late', async () => {
    execute.mockImplementation(async (_site, _tool, _params, options) => {
      clock += REQUEST_LIMITS.sendingMs;
      options!.approval!.onAct();
      return done;
    });
    expect(await send((await propose()).id)).toMatchObject({
      state: 'not_sent',
      error: 'It took too long to start',
    });
  });

  it('does not wait forever for a site that hangs', async () => {
    holdRun(done);
    const { id } = await propose();
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      await desk.answer(id, 'send', 'studio');
      await vi.waitFor(() => expect(execute).toHaveBeenCalled());
      vi.advanceTimersByTime(REQUEST_LIMITS.sendingMs);
      await desk.idle();
    } finally {
      vi.useRealTimers();
    }
  });

  it('stays unclear when the result cannot be saved', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { rename } = fsp;
    vi.spyOn(fsp, 'rename').mockImplementation(async (source, target) => {
      if (String(target).endsWith('result.json')) throw Object.assign(new Error(), { code: 'ENOSPC' });
      return rename(source, target);
    });
    const { id } = await propose();
    expect(await send(id)).toMatchObject({ state: 'sending' });
    expect(log).toHaveBeenCalledOnce();
    clock += REQUEST_LIMITS.sendingMs;
    expect(await desk.get(id)).toMatchObject({ state: 'unclear' });
    expect(execute).toHaveBeenCalledOnce();
  });

  it('hides saved headers', async () => {
    site = await store.saveSite(siteWith(order, { headers: { authorization: 'Bearer s3cr3t-t0ken-1' } }));
    runs(() => ({ ...done, data: { text: 'Hi s3cr3t-t0ken-1' } }));
    expect((await send((await propose()).id)).data).toEqual({ text: 'Hi [hidden header]' });
    runs(() => {
      throw new Error('bad s3cr3t-t0ken-1');
    });
    expect((await send((await propose({ note: 'Bob' })).id)).error).toBe('bad [hidden header]');
  });

  it('waits for an answer from another process', async () => {
    const { id } = await propose();
    expect(await desk.waitFor(id, 100)).toMatchObject({ state: 'waiting' });
    const waiting = desk.waitFor(id, 60_000);
    await makeDesk().answer(id, 'send', 'ai_app');
    expect(await waiting).toMatchObject({ state: 'accepted', answeredIn: 'ai_app' });
    await expect(desk.waitFor('999999', 1)).rejects.toMatchObject({ statusCode: 404 });
  });

  it('waits no longer when the clock is set back', async () => {
    const { id } = await propose();
    const waiting = desk.waitFor(id, 300);
    vi.spyOn(Date, 'now').mockReturnValue(0);
    expect(await waiting).toMatchObject({ state: 'waiting' });
  }, 3000);

  it('goes on watching after a listener failed', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const seen: string[] = [];
    const stop = desk.watch(({ id }) => {
      seen.push(id);
      if (seen.length === 1) throw new Error('No');
    }, 10);
    const first = await propose({ note: '1' });
    await vi.waitFor(() => expect(seen).toEqual([first.id]));
    const second = await propose({ note: '2' });
    await vi.waitFor(() => expect(seen).toEqual([first.id, second.id]));
    expect(log).toHaveBeenCalledOnce();
    stop();
  });

  it('reports changes to other processes', async () => {
    await send((await propose({ note: 'old' })).id);
    const open = await propose({ note: 'open' });
    const release = holdRun({ ...done, ok: false });
    const seen: string[] = [];
    const sees = (...expected: string[]) =>
      vi.waitFor(() => expect(seen).toEqual(expected), { timeout: 4000 });
    const other = makeDesk();
    const stop = other.watch(({ id, state, finishedAt }) => {
      seen.push(`${id === open.id ? 'open' : 'next'} ${state}${finishedAt ? ' with result' : ''}`);
    }, 10);
    const story = ['open waiting', 'open sending', 'open unclear', 'open unclear with result'];

    await sees(story[0]);
    await desk.answer(open.id, 'send', 'studio');
    await sees(...story.slice(0, 2));
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2));
    clock += REQUEST_LIMITS.sendingMs;
    await sees(...story.slice(0, 3));
    release();
    await sees(...story);
    const next = await propose({ note: 'next' });
    await sees(...story, 'next waiting');

    stop();
    other.watch(({ id }) => seen.push(id), 10)();
    await desk.answer(next.id, 'decline', 'studio');
    await wait(100);
    expect(seen).toEqual([...story, 'next waiting']);
  }, 20_000);

  describe.skipIf(!getHeadlessEnvironmentStatus().ready)('with a real site', { timeout: 30_000 }, () => {
    let shop: OrderSite;

    beforeEach(async () => {
      shop = await startOrderSite();
    });
    afterEach(() => shop.close());
    afterAll(closeHeadlessBrowser, 30_000);

    const ask = async (
      tool: Partial<ToolSpec> = {},
      createExecutor: (store: BlueprintStore) => McpToolExecutor = createDefaultToolExecutor,
    ) => {
      const { url } = shop;
      site = await store.saveSite(
        siteWith({ ...shop.tool, ...tool }, { url, origin: url, allowLocalhost: true }),
      );
      desk = makeDesk(createExecutor(store));
      return (await propose()).id;
    };

    it('sends one order for two yeses', async () => {
      const id = await ask();
      const other = makeDesk(createDefaultToolExecutor(store));
      const answers = await Promise.allSettled([
        desk.answer(id, 'send', 'studio'),
        other.answer(id, 'send', 'ai_app'),
      ]);
      await Promise.all([desk.idle(), other.idle()]);
      expect(answers.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(shop.orders).toEqual([{ note: 'Ada' }]);
      expect(await desk.get(id)).toMatchObject({ state: 'accepted', answerUrl: `${shop.url}/thanks` });
    });

    it('reports a site that does not answer', async () => {
      const id = await ask({ urlTemplate: `${shop.url}/order?answer=drop` });
      expect(await send(id)).toMatchObject({ state: 'unclear' });
      expect(shop.orders).toEqual([{ note: 'Ada' }]);
    });

    it.each([
      ['app', createDefaultToolExecutor],
      ['stdio', createStdioToolExecutor],
    ] as const)('waits longer for an answer than for a page (%s)', async (_name, createExecutor) => {
      await store.updateSettings({ defaultTimeoutMs: 3000 });
      const sending = send(await ask({ urlTemplate: `${shop.url}/order?answer=never` }, createExecutor));
      await vi.waitFor(() => expect(shop.orders).toHaveLength(1), 15_000);
      await wait(4000);
      shop.release();
      expect(await sending).toMatchObject({ state: 'accepted' });
    });

    it('says what it used instead, and still warns after that repair', async () => {
      const [fill, click] = shop.tool.actionSteps!;
      const id = await ask({ actionSteps: [fill, { ...click, selector: '#send' }] });
      expect(await send(id)).toMatchObject({
        state: 'accepted',
        note: 'Used "#place-order" because "#send" was gone.',
      });
      expect(shop.orders).toEqual([{ note: 'Ada' }]);
      site = (await store.getSite(site.id))!;
      expect((await propose()).warning).toContain('Result: accepted.');
    });
  });
});
