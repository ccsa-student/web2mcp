import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import * as cheerio from 'cheerio';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { createDefaultToolExecutor } from '../src/server/app.js';
import { UnsafeUrlError } from '../src/server/discovery/fetcher.js';
import { executeTool, type ExecuteToolOptions } from '../src/server/healing/healingEngine.js';
import { findsKnown, NOTHING_FOUND_RE, pageText, pickKnown } from '../src/server/healing/knownItem.js';
import type { McpToolExecutor } from '../src/server/mcp/mcpServerFactory.js';
import { createBlueprintStore } from '../src/server/store/blueprintStore.js';
import { createWatchdogScheduler } from '../src/server/watchdog/scheduler.js';
import type { FieldRecipe, SiteBlueprint, ToolParam, ToolSpec } from '../src/shared/types.js';
import { loadExport } from './helpers/exportedServer.js';

const ORIGIN = 'https://shop.example';
const NOW = '2026-12-31T12:00:00.000Z';
const ITEMS = ['Oak Lamp', 'Pine Desk', 'Marble Chair', 'Glass Vase', 'Wool Rug', 'Marble Bowl', 'Clay Pot', 'Iron Hook'];
const POSTS = ['Working with large files', 'Our partnership with Acme', 'Getting started with hooks', 'Teams', 'Release notes', 'Open roles'];
const LOGOUT_ITEMS = ['Logout Lamp', 'Logout Desk', 'Oak Chair', 'Glass Vase', 'Wool Rug'];
const NEW_ITEMS = ['Cedar Shelf', 'Copper Kettle', 'Copper Pan', 'Linen Towel', 'Cork Mat'];
const LOOKS = { old: ['card', 'title', 'price'], new: ['tile', 'heading', 'cost'], half: ['card', 'heading', 'cost'] };
const ARRIVALS = '<p>Have a look at our new arrivals</p>';
const NONE = '<p>No results for your search</p>';
const TEST = ['/', '/find?q=Marble'];
const UNREAD = 'No item could be read from the answer, so this may not mean that nothing matches.';
const BROKEN =
  'The search gave no results because the tool can no longer read them: a test search for an item that the site has did not work either.';
const REAL = { ok: true, data: [], trust: { certainty: 'high' } };
const UNSURE = { ok: true, data: [], trust: { certainty: 'medium', reasons: [UNREAD] } };
const FAILED = { ok: false, error: BROKEN, trust: { certainty: 'low' } };

type Look = keyof typeof LOOKS;
type Answer = string | { to: string };
type Pages = (url: URL, body?: string) => Answer;

const roots: string[] = [];
afterAll(() => Promise.all(roots.map((root) => fs.rm(root, { recursive: true, force: true }))));
afterEach(() => vi.useRealTimers());

const shell = (body: string) => `<html><body><main><h1>Shop</h1>${body}<p>Open every day of the week</p></main></body></html>`;
const priceOf = (index: number) => `$${20 + index}.50`;
const cards = (items: string[], look: Look = 'old') => {
  const [card, title, price] = LOOKS[look];
  return items
    .map((item, index) => `<div class="${card}"><h3 class="${title}">${item}</h3><span class="${price}">${priceOf(index)}</span></div>`)
    .join('');
};
const matching = (items: string[], word: string | null) => items.filter((item) => item.toLowerCase().includes((word ?? '').toLowerCase()));

interface Shop {
  items?: string[];
  listed?: string[];
  look?: Look;
  find?: (word: string | null, found: string) => Answer;
  extra?: string;
}

const shop =
  ({ items = ITEMS, listed = items, look = 'old', find, extra = '' }: Shop = {}): Pages =>
  (url) => {
    if (url.pathname === '/') return shell(cards(listed) + extra);
    const word = url.pathname.startsWith('/find/') ? decodeURIComponent(url.pathname.slice(6)) : url.searchParams.get('q');
    const found = cards(matching(items, word), look);
    const answer = find ? find(word, found) : found;
    return typeof answer === 'string' ? shell(answer + extra) : answer;
  };

const field = (name: string, valueType: FieldRecipe['valueType'], samples: string[], rest: Partial<FieldRecipe> = {}): FieldRecipe => ({
  name,
  description: '',
  strategy: 'css',
  selector: `.${name}`,
  jsonPath: name,
  fallbackSelectors: [],
  valueType,
  required: true,
  fingerprint: {
    valueType,
    lengthMin: 3,
    lengthMax: 30,
    lengthAvg: 10,
    semanticTokens: [name],
    preferredTags: [],
    attributeHints: [],
    structuralDepth: 1,
    sampleValues: samples,
  },
  ...rest,
});

const fieldsOf = (items: string[]) => [
  field('title', 'text', items.slice(0, 5)),
  field('price', 'price', items.slice(0, 5).map((_, index) => priceOf(index))),
];

const tool = (name: string, rest: Partial<ToolSpec> = {}, items = ITEMS): ToolSpec => ({
  id: `tool_${name}`,
  name,
  description: '',
  kind: 'collection',
  method: 'GET',
  urlTemplate: `${ORIGIN}/`,
  containerSelector: '.card',
  params: [],
  fields: fieldsOf(items),
  minItems: 1,
  baselineSampleCount: 8,
  ...rest,
});

const input = (name: string, rest: Partial<ToolParam> = {}): ToolParam => ({
  name,
  type: 'string',
  description: '',
  required: false,
  in: 'query',
  defaultValue: '',
  ...rest,
});
const keyword = input('keyword', { queryParamName: 'q' });
const word = input('keyword', { queryParamName: 'q', required: true, defaultValue: undefined });

const search = (rest: Partial<ToolSpec> = {}, items = ITEMS) =>
  tool('search', { kind: 'search', urlTemplate: `${ORIGIN}/find`, params: [keyword], ...rest }, items);
const find = (rest: Partial<ToolSpec> = {}, items = ITEMS) => search({ id: 'tool_find', name: 'find', params: [word], ...rest }, items);
const listProducts = (rest: Partial<ToolSpec> = {}, items = ITEMS) => tool('list_products', rest, items);

let sites = 0;
const siteWith = (tools: ToolSpec[], rest: Partial<SiteBlueprint> = {}): SiteBlueprint => {
  sites += 1;
  return {
    id: `site_empty_${sites}`,
    slug: `shop-${sites}`,
    name: 'Shop',
    url: `${ORIGIN}/`,
    origin: ORIGIN,
    description: '',
    status: 'healthy',
    version: 1,
    tools,
    createdAt: NOW,
    updatedAt: NOW,
    ...rest,
  };
};

const typeOf = (text: string) => (text.startsWith('{') ? 'application/json' : 'text/html');
const addressOf = (url: URL) => decodeURIComponent(url.pathname) + url.search;

async function openStore() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'unlatch-empty-'));
  roots.push(root);
  return createBlueprintStore(root);
}

async function inApp(site: SiteBlueprint, pages: Pages) {
  const store = await openStore();
  await store.saveSite(site);
  const log: string[] = [];
  let current = pages;
  const fetchOptions = {
    maxRetries: 0,
    lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
    fetchImpl: async (address: unknown, init?: { body?: unknown }) => {
      const url = new URL(String(address));
      log.push(addressOf(url));
      const answer = current(url, init?.body as string | undefined);
      return typeof answer === 'string'
        ? new Response(answer, { headers: { 'content-type': typeOf(answer) } })
        : new Response(null, { status: 302, headers: { location: answer.to } });
    },
  };
  const saved = async () => (await store.getSite(site.id))!;
  const run = async (toolName: string, params: Record<string, unknown>, rest: Partial<ExecuteToolOptions> = {}) =>
    executeTool({
      blueprint: await saved(),
      toolName,
      params,
      store,
      ...rest,
      fetchOptions: { ...fetchOptions, ...rest.fetchOptions },
    });
  const executeToolFn: McpToolExecutor = async (blueprint, toolName, params, opts) =>
    executeTool({
      blueprint,
      toolName,
      params,
      store,
      autoHeal: opts?.autoHeal ?? true,
      dryRun: opts?.dryRun,
      skipCache: opts?.skipCache,
      testSearch: opts?.testSearch,
      fetchOptions: { ...fetchOptions, checkUrl: opts?.checkUrl },
    });
  const check = async () =>
    createWatchdogScheduler({ store, executeToolFn, pauseMs: 0 }).checkSite(await saved(), { full: true });
  return { run, check, log, saved, serve: (next: Pages) => (current = next) };
}

async function exported(site: SiteBlueprint, pages: Pages) {
  const log: string[] = [];
  const copy = loadExport(site, async (address, options) => {
    let url = new URL(address);
    log.push(addressOf(url));
    let answer = pages(url, options?.body);
    if (typeof answer !== 'string') {
      url = new URL(answer.to, url);
      log.push(addressOf(url));
      answer = pages(url) as string;
    }
    return { ok: true, statusCode: 200, url: url.href, body: answer };
  });
  const run = (toolName: string, params: Record<string, unknown>) =>
    copy.executeTool(
      copy.blueprint.tools.findIndex((each: ToolSpec) => each.name === toolName),
      params,
    );
  return { run, log };
}

const onSale =
  (lacking: RegExp, price = '<del class="was">$40.00</del><span class="sale">$12.50</span>', items = ITEMS): Pages =>
  (url) => {
    const word = url.pathname === '/' ? null : url.searchParams.get('q');
    const found = matching(items, word).map((item) =>
      lacking.test(item) ? `<div class="card"><h3 class="title">${item}</h3>${price}</div>` : cards([item]),
    );
    return shell(found.join(''));
  };

const both = () => [listProducts(), search()];
const titlesOf = (result: { data: unknown }) => (result.data as { title: string }[]).map(({ title }) => title);

describe('the item that a test search asks for', () => {
  it('is named by a word that two titles share', () => {
    expect(pickKnown(ITEMS)).toEqual({ word: 'Marble', titles: ['marble chair', 'marble bowl'] });
    expect(pickKnown(['Refrigerator', 'Red Lamp', 'Blue Lamp', 'Oak Desk'])?.word).toBe('Lamp');
    expect(pickKnown(['青い椅子', '赤い椅子'])?.word).toBe('青い');
    expect(pickKnown(['Read more', 'Read more', 'Read more'])).toBeUndefined();
    expect(pickKnown(['12', '$40'])).toBeUndefined();
  });

  it.each<[string, string[], string]>([
    ['a blog', POSTS, 'partnership'],
    ['recipes', ['Pasta with Lemon', 'Soup with Ginger', 'Green Curry', 'Plum Jam'], 'Ginger'],
    ['German news', ['Tipps für Eltern', 'Neues für Kinder', 'Am Meer', 'Im Wald'], 'Eltern'],
    ['titles in capitals', ['The Art Of Go', 'The End Of An Era'], 'Art'],
    ['Japanese', ['秋の庭', '冬の空'], '秋'],
  ])('is not a filler word in the titles of %s', (_, titles, expected) => {
    expect(pickKnown(titles)?.word).toBe(expected);
  });

  it('is not looked for in titles of fillers only', () => {
    expect(pickKnown(['How to do it', 'What is this', 'Für die da'])).toBeUndefined();
  });

  it.each(['0 results', 'No products were found', 'Keine Treffer'])('knows that "%s" says nothing was found', (text) => {
    expect(NOTHING_FOUND_RE.test(text)).toBe(true);
  });

  it.each(['10 results', 'No more results'])('knows that "%s" does not', (text) => {
    expect(NOTHING_FOUND_RE.test(text)).toBe(false);
  });

  it('is not looked for where no results are shown', () => {
    const $ = cheerio.load(
      '<body><p>Seen</p><div hidden>one</div><template>two</template><div class="box d-none">three</div><footer>four</footer></body>',
    );
    expect(pageText($).trim()).toBe('Seen');
  });

  it('counts only when most rows hold the word', () => {
    const known = { word: 'Marble', titles: ['marble chair'] };
    const rows = (titles: string[]) => titles.map((title) => ({ title }));
    expect(findsKnown(rows(['Pine Desk', 'Marble Chair', 'Marble Bowl']), known)).toBe(true);
    expect(findsKnown(rows(['Marble Chair', 'Oak Lamp', 'Clay Pot', 'Iron Hook']), known)).toBe(false);
  });
});

describe.each([
  ['the app', inApp],
  ['an exported server', exported],
])('%s tells an empty search from a broken one', (_, start) => {
  it('trusts an empty result after one test search, remembered for ten minutes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { run, log } = await start(siteWith(both()), shop());
    const at = async (minute: number) => {
      vi.setSystemTime(new Date(NOW).getTime() + minute * 60_000);
      log.length = 0;
      expect(await run('search', { keyword: 'sofa' })).toMatchObject(REAL);
      return [...log];
    };
    expect(await at(0)).toEqual(['/find?q=sofa', ...TEST]);
    expect(await at(6)).toEqual(['/find?q=sofa']);
    expect(await at(11)).toEqual(['/find?q=sofa', ...TEST]);
  });

  it.each<[string, Shop]>([
    ['nothing else', {}],
    ['a hidden "nothing found"', { find: (_, found) => found || '<div class="d-none">No results found</div>' }],
    ['a shown "nothing found"', { find: (_, found) => found || '<p>No results found</p>' }],
    ['"no more results" on every page', { extra: '<p>No more results</p>' }],
  ])('repairs a redesigned search, with %s', async (__, options) => {
    const { run } = await start(siteWith(both()), shop({ look: 'new', ...options }));
    expect(await run('search', { keyword: 'sofa' })).toMatchObject({ ok: true, data: [], healed: true });
    const lamp = await run('search', { keyword: 'lamp' });
    expect(titlesOf(lamp)).toEqual(['Oak Lamp']);
    expect(lamp).toMatchObject({ ok: true, healed: false });
  });

  it('asks for a word of the list of today', async () => {
    const { run, log } = await start(siteWith(both()), shop({ items: NEW_ITEMS, look: 'new' }));
    expect(await run('search', { keyword: 'sofa' })).toMatchObject({ ok: true, data: [], healed: true });
    expect(log).toContain('/find?q=Copper');
  });

  it('repairs a search that gives one item', async () => {
    const items = ITEMS.filter((item) => item !== 'Marble Bowl');
    const { run } = await start(siteWith(both()), shop({ items, look: 'new' }));
    expect(await run('search', { keyword: 'sofa' })).toMatchObject({ ok: true, data: [], healed: true });
    expect(titlesOf(await run('search', { keyword: 'lamp' }))).toEqual(['Oak Lamp']);
  });

  it('does not take other rows for the results', async () => {
    const pages = shop({
      listed: ['Oak Lamp', 'Pine Desk'],
      look: 'new',
      find: (asked) => cards(asked === 'Lamp' ? ['Oak Lamp'] : asked ? [] : ITEMS.slice(2), 'new'),
    });
    const { run } = await start(siteWith(both()), pages);
    expect(await run('search', { keyword: 'sofa' })).toMatchObject({ ...FAILED, healed: false });
  });

  it.each<[string, string[], string]>([
    ['new arrivals', ITEMS.slice(1, 5), ARRIVALS],
    ['"nothing found"', ['Marble Chair', 'Glass Vase', 'Wool Rug', 'Iron Hook'], NONE],
  ])('does not take a block under %s for the results', async (__, block, lead) => {
    const { run } = await start(siteWith(both()), shop({ look: 'new', find: () => lead + cards(block, 'new') }));
    expect(await run('search', { keyword: 'sofa' })).toMatchObject({ ...FAILED, healed: false });
  });

  it('fails a broken search that it may not repair', async () => {
    const { run, log } = await start(siteWith(both(), { healPolicy: 'off' }), shop({ look: 'new' }));
    expect(await run('search', { keyword: 'lamp' })).toMatchObject(FAILED);
    expect(await run('search', { keyword: 'sofa' })).toMatchObject(FAILED);
    expect(log).toEqual(['/find?q=lamp', ...TEST, '/find?q=sofa']);
  });

  it('fails a search whose rows lost their titles', async () => {
    const { run } = await start(siteWith(both(), { healPolicy: 'off' }), shop({ look: 'half' }));
    expect(await run('search', { keyword: 'sofa' })).toMatchObject(FAILED);
  });

  it('tests with the list that shows the same items', async () => {
    const posts = tool('list_posts', { urlTemplate: `${ORIGIN}/posts` }, ['Winter News']);
    const { run, log } = await start(siteWith([posts, ...both()]), shop());
    expect(await run('search', { keyword: 'sofa' })).toMatchObject(REAL);
    expect(log).toEqual(['/find?q=sofa', ...TEST]);
  });

  const blog = () => siteWith([listProducts({}, POSTS), search({}, POSTS)]);
  const ignoringWith = (look: Look) =>
    shop({ items: POSTS, look, find: (asked, found) => (asked?.toLowerCase() === 'with' ? '' : found) });

  it('tests a search that ignores filler words with a word that it does not ignore', async () => {
    const well = await start(blog(), ignoringWith('old'));
    expect(await well.run('search', { keyword: 'sofa' })).toMatchObject(REAL);
    const redesigned = await start(blog(), ignoringWith('new'));
    expect(await redesigned.run('search', { keyword: 'teams' })).toMatchObject({ ok: true, healed: true });
    expect(titlesOf(await redesigned.run('search', { keyword: 'teams' }))).toEqual(['Teams']);
  });

  it('runs one test for empty searches that come at the same time', async () => {
    const { run, log } = await start(siteWith(both()), shop());
    const results = await Promise.all(['sofa', 'bed', 'door', 'sink', 'tile'].map((keyword) => run('search', { keyword })));
    for (const result of results) expect(result).toMatchObject(REAL);
    expect(log).toHaveLength(7);
  });

  it('is not certain without an input for a word', async () => {
    const category = search({ params: [input('category')] });
    const { run, log } = await start(siteWith([listProducts(), category]), shop({ find: () => ARRIVALS }));
    expect(await run('search', { category: 'sofa' })).toMatchObject(UNSURE);
    expect(log).toHaveLength(1);
  });

  it.each([NONE, ARRIVALS])('is not certain when the test search finds nothing either: %s', async (body) => {
    const { run } = await start(siteWith(both()), shop({ find: () => body }));
    expect(await run('search', { keyword: 'sofa' })).toMatchObject(UNSURE);
  });

  it('does not test after the site went to another page', async () => {
    const pages = shop();
    const { run, log } = await start(siteWith(both()), (url) =>
      url.pathname === '/find' ? { to: `${ORIGIN}/p/oak-lamp` } : url.pathname.startsWith('/p/') ? shell('<h2>About it</h2>') : pages(url),
    );
    expect(await run('search', { keyword: 'oak' })).toMatchObject(UNSURE);
    expect(log).toEqual(['/find?q=oak', '/p/oak-lamp']);
  });

  const filtered = () => search({ urlTemplate: `${ORIGIN}/`, params: [input('query', { in: 'filter', defaultValue: undefined })] });

  it('repairs a redesigned page that is filtered here', async () => {
    const { run, log } = await start(siteWith([filtered()]), () => shell(cards(ITEMS, 'new')));
    const result = await run('search', { query: 'lamp' });
    expect(result).toMatchObject({ ok: true, healed: true });
    expect(titlesOf(result)).toEqual(['Oak Lamp']);
    expect(log).toHaveLength(1);
  });

  it('is not certain of a page filtered here that says nothing was found', async () => {
    const { run, log } = await start(siteWith([filtered()]), () => shell(NONE));
    expect(await run('search', { query: 'lamp' })).toMatchObject(UNSURE);
    expect(log).toHaveLength(1);
  });

  const rows = matching(ITEMS, '').map((title, index) => ({ title, price: priceOf(index) }));
  const data =
    (key: string): Pages =>
    (url, body) => {
      const asked = url.searchParams.get('q') ?? (body ? (JSON.parse(body) as { q?: string }).q : undefined) ?? '';
      const found = rows.filter(({ title }) => title.toLowerCase().includes(asked.toLowerCase()));
      return JSON.stringify({ [key]: found, tips: [{ text: 'Open every day' }] });
    };
  it.each<[string, Partial<ToolSpec>]>([
    ['an optional word', { params: [input('q', { defaultValue: undefined })] }],
    ['a required word', { params: [input('q', { required: true, defaultValue: undefined })] }],
    ['a word in the body', { method: 'POST', params: [input('q', { in: 'body', defaultValue: 'marble' })] }],
  ])('tests a JSON list with %s', async (__, rest) => {
    const site = () =>
      siteWith([
        tool('read', {
          sourceMode: 'json_api',
          urlTemplate: `${ORIGIN}/api`,
          itemsJsonPath: '$.items',
          containerSelector: undefined,
          ...rest,
        }),
      ]);
    const well = await start(site(), data('items'));
    expect(await well.run('read', { q: 'sofa' })).toMatchObject(REAL);
    expect(well.log).toHaveLength(1);
    const renamed = await start(site(), data('records'));
    expect(await renamed.run('read', { q: 'sofa' })).toMatchObject({ ok: true, data: [], healed: true });
    expect(titlesOf(await renamed.run('read', { q: 'lamp' }))).toEqual(['Oak Lamp']);
  });
});

describe.each([
  ['the app', inApp],
  ['an exported server', exported],
])('%s with items that lack a value', (_, start) => {
  it.each<[string, () => ToolSpec[], Pages]>([
    ['every item of a word is on sale', both, onSale(/Marble/)],
    ['the word is from saved samples', () => [search()], onSale(/Marble/)],
    ['the word is from saved samples and the price is a text', () => [search()], onSale(/Marble/, '<span class="price">Ask us</span>')],
    [
      'a required word mostly finds items on sale',
      () => [listProducts(), find()],
      onSale(/Marble (Bowl|Tray)/, undefined, [...ITEMS, 'Marble Tray']),
    ],
  ])('leaves a healthy search alone when %s', async (__, tools, pages) => {
    const { run } = await start(siteWith(tools()), pages);
    const name = tools().at(-1)!.name;
    for (const keyword of ['sofa', 'door']) {
      expect(await run(name, { keyword })).toMatchObject({ ...REAL, healed: false });
    }
    expect(await run(name, { keyword: 'lamp' })).toMatchObject({ ok: true, healed: false, data: [{ price: '$20.50' }] });
  });

  it('does not say again that it repaired the search', async () => {
    const { run } = await start(siteWith(both()), shop({ look: 'new' }));
    expect(await run('search', { keyword: 'sofa' })).toMatchObject({ ok: true, healed: true });
    expect(await run('search', { keyword: 'door' })).toMatchObject({ ...REAL, healed: false });
  });
});

describe('the app with an empty search', () => {
  it('saves the repair of a search on a branch of the site', async () => {
    const { run, saved } = await inApp(siteWith([listProducts(), search({ branchId: 'b1' })]), shop({ look: 'new' }));
    expect(await run('search', { keyword: 'sofa' })).toMatchObject({ ok: true, data: [], healed: true });
    expect((await saved()).tools[1].containerSelector).not.toBe('.card');
  });

  it('asks before it saves the repair', async () => {
    const { run, saved } = await inApp(siteWith(both(), { healPolicy: 'propose' }), shop({ look: 'new' }));
    const result = await run('search', { keyword: 'sofa' });
    expect(result).toMatchObject({ ...FAILED, pendingHealEvent: { status: 'pending' } });
    expect((await saved()).tools[1].containerSelector).toBe('.card');
  });

  it('does not remember a test search that was not allowed', async () => {
    const { run } = await inApp(siteWith(both()), shop());
    const refusing = {
      fetchOptions: {
        checkUrl: (url: string) => {
          if (url.includes('Marble')) throw new UnsafeUrlError('not allowed');
        },
      },
    };
    expect(await run('search', { keyword: 'sofa' }, refusing)).toMatchObject(UNSURE);
    expect(await run('search', { keyword: 'sofa' })).toMatchObject(REAL);
  });

  it('reads the page when a data address stopped giving its list', async () => {
    const read = tool('read', {
      sourceMode: 'json_api',
      urlTemplate: `${ORIGIN}/api`,
      itemsJsonPath: '$.items',
      containerSelector: undefined,
      params: [keyword],
      fallbackToolName: 'search',
    });
    const pages = shop();
    const { run } = await inApp(siteWith([read, ...both()]), (url) =>
      url.pathname === '/api' ? JSON.stringify({ tips: [{ text: 'Open every day' }] }) : pages(url),
    );
    const result = await run('read', { keyword: 'lamp' });
    expect(result).toMatchObject({ ok: true, fallbackUsed: true });
    expect(titlesOf(result)).toEqual(['Oak Lamp']);
  });
});

describe('a health check of a search', () => {
  it('tests every search with a word that gives results', async () => {
    const { check, log } = await inApp(siteWith([...both(), find()]), shop());
    expect(await check()).toMatchObject({ status: 'healthy' });
    expect(log).toEqual(['/', '/find', ...TEST, ...TEST]);
  });

  it.each<[string, () => ToolSpec[], Pages]>([
    ['every item of a word is on sale', both, onSale(/Marble/)],
    ['the word is from saved samples', () => [search()], onSale(/Marble/)],
  ])('is healthy and changes nothing when %s', async (__, tools, pages) => {
    const { check, saved } = await inApp(siteWith(tools()), pages);
    for (const round of [1, 2]) {
      expect([round, (await check()).status]).toEqual([round, 'healthy']);
    }
    expect((await saved()).version).toBe(1);
    expect((await saved()).tools).toEqual(tools());
  });

  it('is healthy for a search that ignores filler words', async () => {
    const pages = shop({ items: POSTS, find: (asked, found) => (asked?.toLowerCase() === 'with' ? '' : found) });
    const { check } = await inApp(siteWith([listProducts({}, POSTS), search({}, POSTS)]), pages);
    expect(await check()).toMatchObject({ status: 'healthy' });
  });

  it('never asks for a word that would do something', async () => {
    const path_ = find({
      urlTemplate: `${ORIGIN}/find/{keyword}`,
      params: [input('keyword', { in: 'path', required: true, defaultValue: undefined })],
    }, LOGOUT_ITEMS);
    const { check, log, saved } = await inApp(siteWith([listProducts({}, LOGOUT_ITEMS), path_]), shop({ items: LOGOUT_ITEMS }));
    const result = await check();
    expect(result.status).toBe('healthy');
    expect(result.toolResults.map(({ toolName }) => toolName)).toEqual(['list_products']);
    expect(log).toEqual(['/', '/']);
    expect((await saved()).tools[1]).toEqual(path_);
  });

  it('takes a word of the list of today', async () => {
    const { check, log } = await inApp(siteWith(both()), shop({ items: NEW_ITEMS }));
    expect(await check()).toMatchObject({ status: 'healthy' });
    expect(log).toContain('/find?q=Copper');
  });

  it('repairs a redesigned search with a required word', async () => {
    const { check, run } = await inApp(siteWith([listProducts(), find()]), shop({ look: 'new' }));
    expect(await check()).toMatchObject({ status: 'healed' });
    expect(titlesOf(await run('find', { keyword: 'lamp' }))).toEqual(['Oak Lamp']);
  });

  it('reports a redesigned search that it may not repair', async () => {
    const { check } = await inApp(siteWith([listProducts(), find()], { healPolicy: 'off' }), shop({ look: 'new' }));
    const result = await check();
    expect(result.status).toBe('degraded');
    expect(result.toolResults[1]).toMatchObject({ toolName: 'find', ok: false, error: BROKEN });
  });

  it('tests anew in every round', async () => {
    const { check, serve } = await inApp(siteWith(both(), { healPolicy: 'off' }), shop());
    expect((await check()).status).toBe('healthy');
    serve(shop({ look: 'new' }));
    expect((await check()).status).toBe('degraded');
    serve(shop());
    expect((await check()).status).toBe('healthy');
  });

  it.each([ARRIVALS, NONE])('warns when the known word gives nothing: %s', async (body) => {
    const pages = shop({ find: (asked, found) => (asked ? body : found) });
    const { check } = await inApp(siteWith(both()), pages);
    for (const round of [1, 2]) {
      const result = await check();
      expect([round, result.status]).toEqual([round, 'degraded']);
      expect(result.toolResults[1].warning).toContain('"Marble"');
    }
  });

  it('is content with a page that shows items only for a word', async () => {
    const pages = shop({ find: (asked, found) => (asked ? found : ARRIVALS) });
    const { check, log } = await inApp(siteWith(both()), pages);
    expect(await check()).toMatchObject({ status: 'healthy' });
    expect(log).toEqual(['/', '/find', ...TEST]);
  });

  it('tests through the executor of the app', async () => {
    const pages = shop();
    const log: string[] = [];
    const server = http.createServer((request, response) => {
      const url = new URL(request.url!, 'http://local');
      log.push(addressOf(url));
      response.setHeader('content-type', 'text/html');
      response.end(pages(url) as string);
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const store = await openStore();
    const site = await store.saveSite(
      siteWith([listProducts({ urlTemplate: `${origin}/` }), find({ urlTemplate: `${origin}/find` })], {
        url: `${origin}/`,
        origin,
        allowLocalhost: true,
      }),
    );
    const executeToolFn = createDefaultToolExecutor(store, true);
    const result = await createWatchdogScheduler({ store, executeToolFn, pauseMs: 0 }).checkSite(site, { full: true });
    server.closeAllConnections();
    server.close();
    expect(result.status).toBe('healthy');
    expect(log).toEqual(['/', ...TEST]);
  });
});
