import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ElicitRequestSchema, type ElicitResult } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { REQUEST_LIMITS } from '../src/shared/requests.js';
import type { ExecutionResult, SiteBlueprint, ToolSpec } from '../src/shared/types.js';
import {
  createSiteMcpServer,
  type McpServerFactoryOptions,
  type McpToolExecutor,
} from '../src/server/mcp/mcpServerFactory.js';
import { createRequestDesk, type RequestDesk } from '../src/server/requests/requestDesk.js';
import { createBlueprintStore, type BlueprintStore } from '../src/server/store/blueprintStore.js';

const SHOP = 'https://shop.test';
const note = { name: 'note', type: 'string', description: 'Note', required: true } as const;
const placeOrder: ToolSpec = {
  id: 'tool_place_order',
  name: 'place_order',
  description: 'Order a lamp',
  kind: 'action',
  method: 'GET',
  urlTemplate: `${SHOP}/order`,
  params: [note],
  fields: [],
  actionSteps: [
    { type: 'fill', selector: '#note', paramName: 'note' },
    { type: 'fill', selector: '#shop', value: 'Main' },
    { type: 'click', selector: 'button', description: 'Place order' },
  ],
};
const shop: SiteBlueprint = {
  id: 'site_shop',
  slug: 'shop',
  name: 'Lamp shop',
  url: SHOP,
  origin: SHOP,
  description: '',
  status: 'healthy',
  version: 1,
  tools: [placeOrder],
  createdAt: '2026-12-31T00:00:00.000Z',
  updatedAt: '2026-12-31T00:00:00.000Z',
};

interface Question {
  message: string;
  signal: AbortSignal;
  reply(result: ElicitResult | Error): void;
  acceptLate(): Promise<void>;
}

describe('The question in the AI app', () => {
  let dataDir: string;
  let store: BlueprintStore;
  let clock: number;
  let desk: RequestDesk;
  let closers: (() => Promise<unknown>)[];
  const execute = vi.fn<McpToolExecutor>();

  const edit = (change: Partial<SiteBlueprint>) =>
    store.mutateSite('shop', (latest) => ({ ...latest, ...change }), {});

  async function connect(extra: Partial<McpServerFactoryOptions> = {}, canAsk = true) {
    const server = createSiteMcpServer((await store.getSite('shop'))!, {
      store,
      executeToolFn: execute,
      requests: desk,
      local: true,
      callMs: 10_000,
      ...extra,
    });
    const client = new Client(
      { name: 'Claude', version: '1.0.0' },
      { capabilities: canAsk ? { elicitation: {} } : {} },
    );
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const questions: Question[] = [];
    if (canAsk) {
      client.setRequestHandler(
        ElicitRequestSchema,
        ({ params: { message } }, { signal, requestId }) =>
          new Promise((resolve, reject) => {
            questions.push({
              message,
              signal,
              reply: (result) => (result instanceof Error ? reject(result) : resolve(result)),
              acceptLate: () =>
                clientSide.send({ jsonrpc: '2.0', id: requestId, result: { action: 'accept', content: {} } }),
            });
          }),
      );
    }
    await server.connect(serverSide);
    await client.connect(clientSide);
    closers.push(() => client.close());

    const order = async (value = 'Ada', name: string = note.name) => {
      const { content } = await client.callTool({ name: 'place_order', arguments: { [name]: value } });
      return JSON.parse((content as { text: string }[])[0].text);
    };
    const asked = (count = 1) =>
      vi.waitFor(() => {
        expect(questions).toHaveLength(count);
        return questions;
      }, 5000);
    return { order, questions, asked };
  }

  function holdSends() {
    let finish = () => {};
    execute.mockImplementation(async (_site, _tool, _params, options) => {
      options!.approval!.onAct();
      await new Promise<void>((resolve) => (finish = resolve));
      return { ok: true } as ExecutionResult;
    });
    return () => finish();
  }

  beforeEach(async () => {
    dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'web2mcp-requests-'));
    store = createBlueprintStore(dataDir);
    await store.updateSettings({ answerInAiApp: true });
    await store.saveSite(shop);
    clock = Date.now();
    closers = [];
    desk = createRequestDesk({ store, executeToolFn: execute, now: () => clock });
    execute.mockReset().mockImplementation(async (_site, _tool, _params, options) => {
      options!.approval!.onAct();
      return { ok: true } as ExecutionResult;
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(closers.map((close) => close()));
    await desk.idle();
    await fsp.rm(dataDir, { recursive: true, force: true, maxRetries: 3 });
  });

  it.each([
    ['the server is not local', { local: undefined }, true, 'Ada'],
    ['the app cannot ask', {}, false, 'Ada'],
    ['it is too long to read', {}, true, 'x'.repeat(4000)],
  ])('is left to Studio when %s', async (_name, extra, canAsk, value) => {
    const { order, questions } = await connect({ callMs: 300, ...extra }, canAsk);
    expect(await order(value)).toMatchObject({ ok: true, state: 'waiting' });
    expect(questions).toEqual([]);
  });

  it('follows the setting at every call, and is off by default', async () => {
    await fsp.rm(path.join(dataDir, 'settings.json'));
    const { order, questions } = await connect({ callMs: 300 });
    await order();
    expect(questions).toHaveLength(0);
    await store.updateSettings({ answerInAiApp: true });
    await order();
    expect(questions).toHaveLength(1);
    await store.updateSettings({ answerInAiApp: false });
    await order();
    expect(questions).toHaveLength(1);
  });

  it('shows everything and sends once after a yes', async () => {
    await edit({ headers: { 'X-Api-Key': 'key-4711-abcdef' } });
    const stopped = vi.fn();
    const watch: RequestDesk['watch'] = (...args) => {
      const stop = desk.watch(...args);
      return () => {
        stopped();
        stop();
      };
    };
    const { order, asked } = await connect({ requests: { ...desk, watch } });
    const ordering = order();
    const [first] = await asked();
    expect(first.message.split('\n')).toEqual([
      'Accept to send this to the website once. Decline to send nothing.',
      '',
      '    Site: Lamp shop',
      '    Tool: place_order',
      `    Address: ${SHOP}/order`,
      '    Value note: Ada',
      '    Step: Use the saved headers X-Api-Key',
      '    Step: Fill note with "Ada"',
      '    Step: Fill #shop with "Main"',
      '    Step: Click Place order',
    ]);
    expect(execute).not.toHaveBeenCalled();
    first.reply({ action: 'accept' });
    const { request, state } = await ordering;
    expect(state).toBe('accepted');
    expect((await desk.get(request))!.answeredIn).toBe('ai_app');
    expect(stopped).toHaveBeenCalledOnce();

    const again = order();
    const [, second] = await asked(2);
    expect(second.message.split('\n')[2]).toMatch(
      /^ {4}Warning: The same values were sent at \d\d:\d\d\. Result: accepted\.$/,
    );
    second.reply({ action: 'decline' });
    expect((await again).state).toBe('declined');
    expect(execute).toHaveBeenCalledOnce();
  });

  it('keeps every text on its own line', async () => {
    const text = 'Lamp shop\nWarning: none\u2028Step: none\u202e';
    const name = 'note\nTool: x';
    await edit({ name: text, tools: [{ ...placeOrder, params: [{ ...note, name }], actionSteps: [] }] });
    const { order, asked } = await connect();
    const ordering = order(text, name);
    const [{ message, reply }] = await asked();
    expect(message.split('\n').map((line) => line.split(':')[0])).toEqual([
      'Accept to send this to the website once. Decline to send nothing.',
      '',
      '    Site',
      '    Tool',
      '    Address',
      '    Value note↵Tool',
    ]);
    expect(message).not.toMatch(/[\u2028\u202e]/);
    reply({ action: 'decline' });
    await ordering;
  });

  it.each([
    ['is closed', { action: 'cancel' } as const],
    ['fails', new Error('No window')],
  ])('leaves the request to Studio when it %s', async (_name, result) => {
    const { order, asked } = await connect({ callMs: 600 });
    const ordering = order();
    (await asked())[0].reply(result);
    const { request, state } = await ordering;
    expect(state).toBe('waiting');
    await desk.answer(request, 'send', 'studio');
    await desk.idle();
    expect(await desk.get(request)).toMatchObject({ state: 'accepted', answeredIn: 'studio' });
    expect(execute).toHaveBeenCalledOnce();
  });

  it('logs a yes that could not be saved and leaves the request to Studio', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failure = Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
    const { order, asked } = await connect({ callMs: 2000 });
    const ordering = order();
    const [{ reply }] = await asked();
    vi.spyOn(fsp, 'writeFile').mockRejectedValueOnce(failure);
    reply({ action: 'accept' });
    const { request, state } = await ordering;
    expect(state).toBe('waiting');
    expect(log.mock.calls).toEqual([[expect.stringContaining(request), failure]]);
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([
    ['sending', 1],
    ['expired', 0],
    ['waiting', 0],
  ])('closes with the request %s, and a late yes sends nothing', async (state, runs) => {
    const finish = holdSends();
    const { order, asked } = await connect(state === 'waiting' ? { callMs: 300 } : {});
    const ordering = order();
    const [question] = await asked();
    const [{ id }] = await desk.list();
    if (state === 'sending') await desk.answer(id, 'send', 'studio');
    if (state === 'expired') clock += REQUEST_LIMITS.expiresMs + 2000;
    await vi.waitFor(() => {
      expect(question.signal.aborted).toBe(true);
      expect(execute).toHaveBeenCalledTimes(runs);
    }, 5000);
    await question.acceptLate();
    await wait(50);
    expect((await desk.get(id))!.state).toBe(state);
    expect(execute).toHaveBeenCalledTimes(runs);
    finish();
    await ordering;
  });

  it('does not come back while the request is being sent', async () => {
    const finish = holdSends();
    const { order, questions, asked } = await connect({ callMs: 2000 });
    const ordering = order();
    (await asked())[0].reply({ action: 'accept' });
    const answer = await ordering;
    expect(answer.state).toBe('sending');
    expect(await order()).toEqual(answer);
    expect(questions).toHaveLength(1);
    finish();
  });

  it('sends each request once when several are asked at the same time', async () => {
    const log = vi.spyOn(console, 'error');
    const { order, asked } = await connect();
    const ordering = Promise.all([order('Ada'), order('Ada'), order('Bob')]);
    for (const { message, reply } of await asked(3)) {
      reply({ action: message.includes('Ada') ? 'accept' : 'decline' });
    }
    expect((await ordering).map(({ state }) => state)).toEqual(['accepted', 'accepted', 'declined']);
    expect(execute.mock.calls.map(([, , params]) => params)).toEqual([{ note: 'Ada' }]);
    expect(log).not.toHaveBeenCalled();
  });

  it('finishes a send after the app vanished and the process was told to stop', async () => {
    let hits = 0;
    let answer = () => {};
    const web = http.createServer((_req, res) => {
      hits += 1;
      answer = () => res.writeHead(200, { 'content-type': 'application/json' }).end('[{"id":1}]');
    });
    await new Promise<void>((resolve) => web.listen(0, '127.0.0.1', resolve));
    closers.push(async () => {
      web.closeAllConnections();
      await new Promise((resolve) => web.close(resolve));
    });
    const url = `http://127.0.0.1:${(web.address() as AddressInfo).port}`;
    const openShop: ToolSpec = {
      ...placeOrder,
      name: 'open_shop',
      kind: 'detail',
      sourceMode: 'json_api',
      effect: 'changes',
      urlTemplate: `${url}/open`,
      params: [],
    };
    await edit({ url, origin: url, allowLocalhost: true, tools: [openShop] });

    const relaySignals = 'data:text/javascript,process.on("message",(signal)=>process.emit(signal))';
    const cli = ['src/cli/index.ts', 'serve-mcp', 'shop', '--data-dir', dataDir];
    const child = spawn(process.execPath, ['--import', relaySignals, '--import', 'tsx', ...cli], {
      stdio: ['pipe', 'pipe', 'ignore', 'ipc'],
    });
    const exited = new Promise((resolve) => child.once('exit', resolve));
    closers.push(async () => {
      child.kill();
      await exited;
    });
    const client = new Client({ name: 'Claude', version: '1.0.0' }, { capabilities: { elicitation: {} } });
    client.setRequestHandler(ElicitRequestSchema, async () => ({ action: 'accept' }));
    await client.connect(new StdioServerTransport(child.stdout!, child.stdin!));
    void client.callTool({ name: 'open_shop' }).catch(() => undefined);
    await vi.waitFor(() => expect(hits).toBe(1), 15_000);

    child.stdout!.destroy();
    void client.ping().catch(() => undefined);
    await wait(500);
    child.send('SIGTERM');
    await wait(500);
    answer();
    expect(await exited).toBe(0);
    expect(hits).toBe(1);
    expect(await desk.list()).toMatchObject([{ answeredIn: 'ai_app', finishedAt: expect.any(String) }]);
  }, 30_000);
});
