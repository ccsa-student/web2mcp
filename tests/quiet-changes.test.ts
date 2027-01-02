import fsp from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, createDefaultToolExecutor } from '../src/server/app.js';
import { discoverSite } from '../src/server/discovery/discoverSite.js';
import { checkSiteHealth, executeTool, type ExecuteToolOptions } from '../src/server/healing/healingEngine.js';
import { createToolResponseCache } from '../src/server/healing/responseCache.js';
import { createSiteMcpServer } from '../src/server/mcp/mcpServerFactory.js';
import { createBlueprintStore, type BlueprintStore } from '../src/server/store/blueprintStore.js';
import { createWatchdogScheduler } from '../src/server/watchdog/scheduler.js';
import type { ExecutionResult, FieldRecipe, SiteBlueprint, ToolSpec } from '../src/shared/types.js';

const NAMES = [
  'Oak Lamp', 'Pine Desk', 'Steel Chair', 'Glass Vase', 'Wool Rug', 'Clay Pot', 'Brass Bell', 'Linen Sheet', 'Cork Mat', 'Iron Hook',
  'Jute Bag', 'Silk Scarf', 'Felt Hat', 'Maple Bowl', 'Slate Tile', 'Bronze Cup', 'Cedar Box', 'Cotton Towel', 'Marble Tray', 'Copper Pan',
  'Birch Stool', 'Velvet Pillow', 'Rattan Basket', 'Ceramic Mug',
];
const ALL = Array.from({ length: 20 }, (_, at) => at);
const usd = (amount: number) => `$${amount.toFixed(2)}`;
const kr = (amount: number) => `${Math.round(amount)} kr`;

interface Look {
  items?: number[];
  card?: (at: number) => string;
  title?: (name: string) => string;
  price?: (amount: number, at: number) => string;
  rating?: (rating: string, at: number) => string;
  extra?: string;
}
const shop = ({ items = ALL, card = () => 'product-card', title = (name) => name, price, rating, extra = '' }: Look = {}) => `<!doctype html>
<html><head><title>Shop</title></head><body><header><nav><a href="/about">About</a></nav></header><main><h1>All products</h1><div class="grid">${items
  .map((at) => {
    const name = at < NAMES.length ? NAMES[at] : `${NAMES[at % NAMES.length]} ${at}`;
    const [amount, stars] = [20 + at * 3.5, (3 + (at % 20) / 10).toFixed(1)];
    return `<div class="${card(at)}"><h3 class="name"><a href="/p/${name.toLowerCase().replaceAll(' ', '-')}">${title(name)}</a></h3>${
      price?.(amount, at) ?? `<span class="price">${usd(amount)}</span>`
    }${at % 3 ? (rating?.(stars, at) ?? `<div class="rating">${stars}</div>`) : ''}<p class="brand">${['Nord', 'Alba', 'Kiso'][at % 3]} Home</p></div>`;
  })
  .join('')}${extra}</div></main></body></html>`;
const adverts = (count: number) =>
  Array.from(
    { length: count },
    (_, at) =>
      `<div class="promo"><h3 class="name"><a href="/ad/${at}">Offer ${at}</a></h3><span class="price">$${at + 5}.00</span><div class="rating">4.${at}</div><p class="brand">Partner ${at}</p></div>`,
  ).join('');
const priced = (shown: number, rest = '', money = usd) => (amount: number) =>
  `<span class="price">${money(amount * shown)}</span>${rest.replace('OLD', money(amount))}`;
const retitled: Look = {
  title: () => 'Shop now',
  price: (amount, at) => `<h4 class="label">${NAMES[at]}</h4><span class="price">${usd(amount)}</span>`,
};

let page = '';
let origin = '';
const dirs: string[] = [];
const server = http.createServer((req, res) => {
  const isJson = page.startsWith('{');
  if (req.url === '/api') res.statusCode = 403;
  res.setHeader('content-type', isJson ? 'application/json' : 'text/html');
  res.end(req.url === '/robots.txt' ? '' : page);
});

beforeAll(async () => {
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.close();
  await Promise.all(dirs.map((dir) => fsp.rm(dir, { recursive: true, force: true })));
});
beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-31T12:00:00Z') }));
afterEach(() => void vi.useRealTimers());

interface Shop {
  store: BlueprintStore;
  tool: ToolSpec;
  site: () => Promise<SiteBlueprint>;
  run: (html: string, options?: Partial<ExecuteToolOptions>) => Promise<ExecutionResult<Record<string, string>[]>>;
}

async function opened(blueprint: SiteBlueprint, kind = 'collection'): Promise<Shop> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'unlatch-quiet-'));
  dirs.push(dir);
  const store = createBlueprintStore(dir);
  const { id, tools } = await store.saveSite(blueprint);
  const tool = tools.find((each) => each.kind === kind)!;
  const site = async () => (await store.getSite(id))!;
  return {
    store,
    tool,
    site,
    run: async (html, options) => {
      page = html;
      vi.setSystemTime(Date.now() + 2 * 60 * 60 * 1000);
      const result = await executeTool({ blueprint: await site(), toolName: tool.name, store, allowLocalhost: true, disableLlm: true, ...options });
      return result as ExecutionResult<Record<string, string>[]>;
    },
  };
}

async function openShop(html = shop(), rest: Partial<SiteBlueprint> = {}, kind?: string): Promise<Shop> {
  page = html;
  const found = await discoverSite({ url: `${origin}/`, name: 'Shop', allowLocalhost: true, useHeadless: false, readPublished: false });
  return opened({ ...found, ...rest }, kind);
}

const soldOut = (every: number): Look => ({
  price: (amount, at) =>
    at % every ? `<span class="price">${usd(amount)}</span>` : `<span class="price">Sold out</span><s class="last">${usd(amount)}</s>`,
});

const milder = (share: number): Look => ({
  price: (amount, at) =>
    at % 5 < 2
      ? `<span class="price">${usd(amount * share)}</span><s class="was">${usd(amount)}</s><small class="low">${usd(amount * 0.7)}</small>`
      : `<span class="price">${usd(amount)}</span>`,
});

const POSTS = [
  'Harbour bridge opens after nine years', 'Council votes on new tram line', 'Old mill becomes a library',
  'Rain breaks the summer record', 'School wins robotics prize', 'Market hall gets a new roof', 'Ferry timetable changes in May',
];
const newsPage = (main: string) => `<!doctype html><html><head><title>News</title></head><body><main>${main}</main></body></html>`;
const earlier = (newest: number, entry: (at: number) => string) => [1, 2, 3, 4, 5].map((day) => `<li class="post">${entry(newest + day)}</li>`).join('');
const linked = (at: number) => `<a href="/a/${at}">${POSTS[at] ?? 'An older story'}</a>`;
const frontPage = (newest: number) =>
  newsPage(
    `<article class="hero"><h1>${linked(newest)}</h1><p class="lead">${'Lead text about '.repeat(5)}${POSTS[newest]}</p></article><section><h2>Earlier</h2><ul>${earlier(newest, linked)}</ul></section>`,
  );
const latestArticle = (newest: number) =>
  newsPage(
    `<article><h1>${POSTS[newest]}</h1><p class="by">By Ann Lee</p><div class="body"><p>${'Text of the day. '.repeat(20)}</p></div></article><p class="prev">Yesterday: ${linked(newest + 1)}</p>`,
  );
const dealOfTheDay = (newest: number) =>
  newsPage(
    `<section class="deal"><h1>${POSTS[newest]}</h1><span class="price">$${20 + newest}.00</span><p>${'A fine thing for the home. '.repeat(4)}</p></section><section><h2>Earlier deals</h2><ul>${earlier(newest, (at) => POSTS[at] ?? 'An older deal')}</ul></section>`,
  );

describe('ordinary change raises no alarm', () => {
  it.each<[string, string, string]>([
    ['a sale with crossed-out prices', shop(), shop({ price: priced(0.8, '<s class="was">OLD</s>') })],
    ['the end of a sale', shop({ price: priced(0.8, '<s class="was">OLD</s>') }), shop()],
    [
      'a sale that shows both prices in new places',
      shop(),
      shop({ price: (amount, at) => (at % 4 ? `<span class="price">${usd(amount)}</span>` : `<b class="now">${usd(amount * 0.8)}</b><i class="old">${usd(amount)}</i>`) }),
    ],
    ['a sale in a currency that is read as text', shop({ price: priced(1, '', kr) }), shop({ price: priced(0.8, '<s class="was">OLD</s>', kr) })],
    ['higher prices', shop(), shop({ price: priced(1.1) })],
    [
      'a column with the price of the day before',
      shop({ price: priced(1, '<i class="before">$1.00</i>') }),
      shop({ price: priced(1.1, '<i class="before">OLD</i>') }),
    ],
    ['sold-out items', shop(), shop({ price: (amount, at) => (at % 3 ? `<span class="price">${usd(amount)}</span>` : '<span class="stock">Sold out</span>') })],
    ['every third item sold out, the old price kept beside the note', shop(), shop(soldOut(3))],
    ['only three items today, and some adverts', shop(), shop({ items: [1, 2, 3], extra: '<div class="advert"><p>Buy now</p></div>'.repeat(4) })],
    ['three items today, and new adverts built like them', shop(), shop({ items: [1, 2, 3], extra: adverts(3) })],
    ['twelve items today, and new adverts built like them', shop(), shop({ items: ALL.slice(0, 12), extra: adverts(2) })],
    [
      'fewer items, three of which stand in a box of their own',
      shop(),
      shop({ items: [...ALL.slice(0, 10), 17, 18, 19], card: (at) => (at < 10 ? 'product-card' : 'featured') }),
    ],
    [
      'three items today, and many new adverts, two of them for items that it gave before',
      shop(),
      shop({ items: [1, 2, 3, 18, 19], card: (at) => (at < 4 ? 'product-card' : 'promo'), extra: adverts(15) }),
    ],
    ['only new items', shop(), shop({ items: ALL.map((at) => at + 24) })],
    ['no ratings any more', shop(), shop({ rating: () => '' })],
    ['a badge in some titles', shop(), shop({ title: (name) => (NAMES.indexOf(name) % 3 ? name : `<em>New</em> <span>${name}</span>`) })],
    [
      'the end of a badge in some titles',
      shop({ title: (name) => (NAMES.indexOf(name) % 3 ? name : `<em>New</em> <span>${name}</span>`) }),
      shop(),
    ],
    ['longer titles', shop(), shop({ title: (name) => `${name} 2027` })],
    [
      'a sale with the old price under a class for the regular one, in a part of the list',
      shop(),
      shop({
        price: (amount, at) =>
          at % 10 < 6
            ? `<span class="price">${usd(amount)}</span>`
            : `<span class="regular-price">${usd(amount)}</span>${at % 10 === 9 ? `<span class="sale-price">${usd(amount * 0.8)}</span>` : ''}`,
      }),
    ],
    ['a sale that gets milder, beside the lowest price', shop(milder(0.7)), shop(milder(0.85))],
  ])('%s', async (_, before, after) => {
    const { run, site } = await openShop(before);
    await run(before);
    const result = await run(after);
    expect(result).toMatchObject({ ok: true, healed: false, validation: { issues: [] } });
    expect(result).not.toHaveProperty('warning');
    expect(await site()).toMatchObject({ status: 'healthy', version: 1 });
  });

  const discovered = (html: string) => openShop(html, {}, 'detail');
  const written = () => opened(siteWith({ kind: 'detail', fields: [recipe('title', { selector: 'h1' })] }), 'detail');
  it.each<[string, (newest: number) => string, (html: string) => Promise<Shop>]>([
    ['a new post on a front page, the earlier one now in the linked list', frontPage, discovered],
    ['a new latest article, with a link to the one before', latestArticle, discovered],
    ['a new deal of the day, the one before among the earlier deals', dealOfTheDay, written],
  ])('%s', async (_, pageOf, open) => {
    const { run, site } = await open(pageOf(1));
    await run(pageOf(1));
    const result = await run(pageOf(0));
    expect(result).toMatchObject({ ok: true, healed: false, validation: { issues: [] } });
    expect(result).not.toHaveProperty('warning');
    expect(JSON.stringify(result.data)).toContain(POSTS[0]);
    expect((await site()).status).toBe('healthy');
  });

  it('fewer items, and others than before in the sponsored boxes that were always there', async () => {
    const { run, site, store, tool } = await openShop();
    const narrow = { ...tool, containerSelector: '.product-card' };
    await store.mutateSite((await site()).id, (latest) => ({ ...latest, tools: [narrow] }), { source: 'manual' });
    const sponsored = (items: number[], rest: number) => shop({ items, card: (at) => (at % 4 === rest ? 'sponsored' : 'product-card') });
    expect((await run(sponsored(ALL, 0))).itemCount).toBe(15);
    const result = await run(sponsored([1, 2, 3, 5, 6, 7, 9, 10, 11, 13, 17], 1));
    expect(result).toMatchObject({ ok: true, healed: false, itemCount: 6 });
    expect(result).not.toHaveProperty('warning');
  });

  it('fewer items beside adverts, for a tool without an earlier run', async () => {
    const { run, site } = await openShop(shop({ extra: adverts(3) }));
    const result = await run(shop({ items: ALL.slice(0, 10), extra: adverts(3) }));
    expect(result).toMatchObject({ ok: true, healed: false, itemCount: 10 });
    expect(result).not.toHaveProperty('warning');
    expect(await site()).toMatchObject({ status: 'healthy', version: 1 });
  });

  it('five items, two of them in a box of their own, for a tool without an earlier run', async () => {
    const { run } = await openShop();
    const result = await run(shop({ items: [0, 1, 2, 3, 4], card: (at) => (at < 2 ? 'featured' : 'product-card') }));
    expect(result).toMatchObject({ ok: true, healed: false, itemCount: 3 });
    expect(result).not.toHaveProperty('warning');
  });

  it('fewer jobs beside adverts for other jobs of the same companies', async () => {
    const jobs = (count: number, rest = '') =>
      `<main>${NAMES.slice(0, count).map((name, at) => `<div class="job"><h3>${name}</h3><p>Firm ${at}</p></div>`).join('')}${rest}</main>`;
    const fields = [recipe('title', { selector: 'h3' }), recipe('company', { selector: 'p' })];
    const { run } = await opened(siteWith({ containerSelector: '.job', fields }));
    expect((await run(jobs(10))).itemCount).toBe(10);
    const others = ALL.slice(3, 10).map((at) => `<div class="promo"><h3>Offer ${at}</h3><p>Firm ${at}</p></div>`);
    const result = await run(jobs(3, others.join('')));
    expect(result).toMatchObject({ ok: true, healed: false, itemCount: 3 });
    expect(result).not.toHaveProperty('warning');
  });

  it.each<[number, number]>([
    [3, 20],
    [8, 8],
  ])('%i known items, sold out with the old price beside them, among %i new ones', async (known, fresh) => {
    const items = [...ALL.slice(0, known), ...ALL.slice(0, fresh).map((at) => at + 24)];
    const today = shop({
      items,
      price: (amount, at) => (at < 24 ? `<span class="price">Sold out</span><s class="old">${usd(amount)}</s>` : `<span class="price">${usd(amount)}</span>`),
    });
    const { run, site, tool } = await openShop();
    await run(shop());
    for (const result of [await run(today), await run(today)]) {
      expect(result).toMatchObject({ ok: true, healed: false });
      expect(result).not.toHaveProperty('warning');
      expect(result.data.filter(({ price }) => price?.startsWith('$'))).toHaveLength(fresh);
    }
    expect((await site()).tools.find(({ id }) => id === tool.id)?.fields).toEqual(tool.fields);
  });

  it.each<[string, (amount: number) => string]>([
    ['per night', (amount) => `$${amount.toFixed(2)} per night`],
    ['with a VAT note', (amount) => `${Math.round(amount)} kr inkl. moms`],
  ])('a price %s, half of them sold out with the old price beside the note, and a sale later', async (_, money) => {
    const plain = shop({ price: priced(1, '', money) });
    const { run, site, tool } = await openShop(plain);
    await run(plain);
    for (const note of ['<s class="old">OLD</s><span class="price">Sold out</span>', '<span class="price">Sold out</span><s class="old">OLD</s>']) {
      const result = await run(shop({ price: (amount, at) => (at % 2 ? note.replace('OLD', money(amount)) : `<span class="price">${money(amount)}</span>`) }));
      expect(result).toMatchObject({ ok: true, healed: false });
      expect(result).not.toHaveProperty('warning');
    }
    expect((await site()).tools.find(({ id }) => id === tool.id)?.fields).toEqual(tool.fields);
    const sale = await run(shop({ price: priced(0.5, '<s class="old">OLD</s>', money) }));
    expect(sale.data[0].price).toBe(money(10));
    expect(sale).not.toHaveProperty('warning');
  });

  it.each<[string, number, (old: string) => string]>([
    ['every third item sold out, only a struck price left', 3, (old) => `<s class="old">${old}</s>`],
    ['every second item sold out, only a struck price left', 2, (old) => `<s class="old">${old}</s>`],
    ['every third item sold out, only a deleted price left', 3, (old) => `<del>${old}</del>`],
    ['every third item sold out, only a struck price inside a box left', 3, (old) => `<strike><b>${old}</b></strike>`],
    ['every third item sold out, only a price with the class of an old one left', 3, (old) => `<span class="wasPrice">${old}</span>`],
    ['every item sold out at once, the old price struck beside the note', 1, (old) => `<span class="price">Sold out</span><s class="old">${old}</s>`],
  ])('%s, and a sale later', async (_, every, left) => {
    const { run, site, tool } = await openShop();
    await run(shop());
    const result = await run(
      shop({ price: (amount, at) => (at % every ? `<span class="price">${usd(amount)}</span>` : `${left(usd(amount))}<span class="stock">Sold out</span>`) }),
    );
    expect(result).toMatchObject({ ok: true, healed: false });
    expect(result).not.toHaveProperty('warning');
    const sale = await run(shop({ price: (amount) => `<s class="old">${usd(amount)}</s><span class="price">${usd(amount / 2)}</span>` }));
    expect(sale.data.map(({ price }) => price)).toEqual(ALL.map((at) => usd((20 + at * 3.5) / 2)));
    expect(sale).not.toHaveProperty('warning');
    expect((await site()).tools.find(({ id }) => id === tool.id)?.fields).toEqual(tool.fields);
  });

  it('sold out in a JSON answer, with only the old price left, and a sale later', async () => {
    const answer = (item: (at: number) => object) => JSON.stringify({ items: ALL.map((at) => ({ title: NAMES[at], ...item(at) })) });
    const fields = [
      recipe('title', { jsonPath: 'title' }),
      recipe('price', { jsonPath: 'price', required: false }),
    ];
    const { run, site, tool } = await opened(siteWith({ sourceMode: 'json_api', itemsJsonPath: 'items', fields }));
    await run(answer((at) => ({ price: `$${at + 20}` })));
    const result = await run(answer((at) => (at % 3 ? { price: `$${at + 20}` } : { old_price: `$${at + 20}` })));
    expect(result).toMatchObject({ ok: true, healed: false });
    expect(result).not.toHaveProperty('warning');
    const sale = await run(answer((at) => ({ old_price: `$${at + 20}`, price: `$${at + 10}` })));
    expect(sale.data[0].price).toBe('$10');
    expect((await site()).tools.find(({ id }) => id === tool.id)?.fields).toEqual(tool.fields);
  });

  it.each<[string, string, (amount: number) => string]>([
    ['a price read as text', 'Sold out, back in 2 weeks', kr],
    ['a price read as a price', 'Sold out, back in 2027', usd],
  ])('%s, sold out with a note that has a number, and a sale later', async (_, note, money) => {
    const plain = shop({ price: priced(1, '', money) });
    const soldOutHalf = shop({
      price: (amount, at) =>
        at % 2 ? `<s class="old">${money(amount)}</s><span class="price">${note}</span>` : `<span class="price">${money(amount)}</span>`,
    });
    const { run, site, tool } = await openShop(plain);
    await run(plain);
    const result = await run(soldOutHalf);
    expect(result).toMatchObject({ ok: true, healed: false });
    expect(result).not.toHaveProperty('warning');
    expect((await site()).tools.find(({ id }) => id === tool.id)?.fields).toEqual(tool.fields);
    const sale = await run(shop({ price: priced(0.5, '<s class="old">OLD</s>', money) }));
    expect(sale.data[0].price).toBe(money(10));
    expect(sale).not.toHaveProperty('warning');
  });

  it('other inputs are not compared, and teach nothing', async () => {
    const html = shop();
    const { run, tool, store, site } = await openShop(html);
    await run(html);
    const { id } = await site();
    const known = await store.getReference(id, tool.id);
    const unlike = shop({ title: () => 'Shop now' });
    expect(await run(unlike, { params: { url: `${origin}/other` } })).not.toHaveProperty('warning');
    expect(await store.getReference(id, tool.id)).toEqual(known);
    expect((await run(unlike, { params: { limit: 3 } })).warning).toContain('"title"');
  });
});

describe('a quiet change that the page explains is repaired', () => {
  it.each<[string, Look]>([
    ['most items under a new class name', { card: (at) => (at < 3 ? 'product-card' : 'goods') }],
    ['an optional field under a new class name', { rating: (stars) => `<div class="stars">${stars}</div>` }],
    [
      'every second price under a new class name',
      { price: (amount, at) => `<span class="${at % 2 ? 'amount' : 'price'}">${usd(amount)}</span>` },
    ],
    [
      'every second price under the class of the current price in Shopify themes',
      { price: (amount, at) => `<span class="${at % 2 ? 'price-item price-item--regular' : 'price'}">${usd(amount)}</span>` },
    ],
    [
      'every second price under that class, one of those items with a lower fee beside it',
      {
        price: (amount, at) =>
          `<span class="${at % 2 ? 'price-item price-item--regular' : 'price'}">${usd(amount)}</span>${at === 5 ? '<span class="shipping">$4.99</span>' : ''}`,
      },
    ],
    ['a rating under a font class', { rating: (stars) => `<div class="font-regular">${stars}</div>` }],
    ['another text in the place of the title', retitled],
    ['a button in the place of every price', { price: (amount) => `<span class="price">Add to cart</span><b class="now">${usd(amount)}</b>` }],
  ])('%s', async (_, look) => {
    const { run, site } = await openShop();
    const { data } = await run(shop());
    const result = await run(shop(look));
    expect(result).toMatchObject({ ok: true, healed: true, healEvent: { status: 'healed', winningTier: 2 }, validation: { issues: [] } });
    expect(result).not.toHaveProperty('warning');
    expect(result.data).toEqual(data);
    expect(await site()).toMatchObject({ status: 'healed', version: 2 });
    expect(await run(shop(look))).toMatchObject({ healed: false, data });
    expect((await site()).version).toBe(2);
  });

  it('adverts stay out when the items are found again', async () => {
    const { run } = await openShop();
    const { data } = await run(shop());
    expect(await run(shop({ card: (at) => (at < 3 ? 'product-card' : 'goods'), extra: adverts(3) }))).toMatchObject({ healed: true, data });
  });

  it('adverts that cannot be told apart from the items by a selector prevent the repair', async () => {
    const inColumns = (rest: Look, extra = '') =>
      shop({ ...rest, extra }).replace(/<div class="(product-card|goods|promo)">.*?<\/p><\/div>/g, (card) => `<div class="col${card.includes('promo') ? ' ad' : ''}">${card}</div>`);
    const { run, site } = await openShop(inColumns({}));
    await run(inColumns({}));
    const result = await run(inColumns({ card: (at) => (at < 3 ? 'product-card' : 'goods') }, adverts(3)));
    expect(result).toMatchObject({ healed: false, itemCount: 3, warning: 'This may be wrong: Only 3 items were read, but 17 more that look the same stand next to them' });
    expect((await site()).version).toBe(1);
  });

  it('a class name that spreads slowly over the items is noticed', async () => {
    const { run } = await openShop();
    const { data } = await run(shop());
    const moved = (share: number) => shop({ card: (at) => (at < share ? 'goods' : 'product-card') });
    expect(await run(moved(3))).toMatchObject({ healed: false, itemCount: 17 });
    expect(await run(moved(6))).toMatchObject({ healed: false, itemCount: 14 });
    expect(await run(moved(9))).toMatchObject({ healed: true, data });
  });

  it('a change that spreads slowly is noticed once it has reached a third of the items', async () => {
    const { run } = await openShop();
    const { data } = await run(shop());
    const moved = (share: number) => shop({ rating: (stars, at) => `<div class="${at < share ? 'stars' : 'rating'}">${stars}</div>` });
    expect(await run(moved(3))).toMatchObject({ healed: false });
    expect(await run(moved(5))).toMatchObject({ healed: false });
    expect(await run(moved(8))).toMatchObject({ healed: true, data });
  });

  it('an optional field that a repair left behind is found by the next run', async () => {
    const { run } = await openShop();
    const { data } = await run(shop());
    const redesign = shop().replaceAll('product-card', 'goods').replaceAll('"name"', '"label"').replaceAll('"rating"', '"stars"');
    expect((await run(redesign)).data[1]).not.toHaveProperty('rating');
    expect(await run(redesign)).toMatchObject({ healed: true, data });
  });
});

const swapped = shop({ price: priced(1.5, '<b class="now">OLD</b>') });
const SWAP = 'This may be wrong: "price" has changed for 20 of 20 known items, but the page still shows the earlier value elsewhere, such as "$30.00" instead of "$20.00"';

describe('a quiet change that cannot be repaired for certain is named', () => {
  it('no repair that fills the field in fewer items than before', async () => {
    const { run, site, tool } = await openShop();
    await run(shop());
    const items = [...ALL.slice(0, 3), ...ALL.map((at) => at + 24)];
    const result = await run(shop({ items, price: (amount, at) => (at < 24 ? `<s class="old">${usd(amount)}</s>` : `<span class="price">${usd(amount)}</span>`) }));
    expect(result).toMatchObject({ ok: true, healed: false });
    expect(result.data.filter(({ price }) => price)).toHaveLength(20);
    expect(result).not.toHaveProperty('warning');
    expect((await site()).tools.find(({ id }) => id === tool.id)?.fields).toEqual(tool.fields);
  });

  it('no repair from another place that fills the field in fewer items than before, but a warning', async () => {
    const { run, site, tool } = await openShop();
    await run(shop());
    const items = [...ALL.slice(0, 3), ...ALL.map((at) => at + 24)];
    const result = await run(shop({ items, price: (amount, at) => (at < 24 ? `<i class="last">${usd(amount)}</i>` : `<span class="price">${usd(amount)}</span>`) }));
    expect(result).toMatchObject({ ok: true, healed: false, warning: expect.stringContaining('"price" is missing') });
    expect(result.data.filter(({ price }) => price)).toHaveLength(20);
    expect((await site()).tools.find(({ id }) => id === tool.id)?.fields).toEqual(tool.fields);
  });

  it('a price that may be the crossed-out one', async () => {
    const { run, site, tool } = await openShop();
    await run(shop());
    const result = await run(swapped);
    expect(result).toMatchObject({ ok: true, healed: false, itemCount: 20, warning: SWAP, validation: { valid: true, issues: [SWAP.slice(19)] } });
    expect(result.data[0].price).toBe('$30.00');
    expect(await site()).toMatchObject({ status: 'degraded', version: 1, lastError: `${tool.name}: ${SWAP}` });
    expect((await site()).tools.find(({ id }) => id === tool.id)?.needsLook).toBe(SWAP);
  });

  it('a price read as text that ends in the earlier one', async () => {
    const { run } = await openShop(shop({ price: priced(1, '', kr) }));
    await run(shop({ price: priced(1, '', kr) }));
    const { warning } = await run(shop({ price: (amount) => `<span class="price">1${kr(amount)}</span><b class="now">${kr(amount)}</b>` }));
    expect(warning).toContain('such as "120 kr" instead of "20 kr"');
  });

  it('a note with a number in place of every price is not repaired from the old one', async () => {
    const { run } = await openShop(shop({ price: priced(1, '', kr) }));
    await run(shop({ price: priced(1, '', kr) }));
    const result = await run(shop({ price: (amount) => `<s class="old">${kr(amount)}</s><span class="price">Ships 12 Mar</span>` }));
    expect(result).toMatchObject({ ok: true, healed: false });
    expect(result.warning).toContain('"price"');
  });

  it('an argument that the tool does not have changes nothing about the comparison', async () => {
    const { run } = await openShop();
    await run(shop());
    const { warning } = await run(shop({ title: () => 'Shop now' }), { params: { foo: 'bar', acceptChange: true } });
    expect(warning).toContain('"title"');
  });

  it('the same title for every item', async () => {
    const { run } = await openShop();
    await run(shop());
    expect((await run(shop({ title: () => 'Shop now' }))).warning).toBe('This may be wrong: "title" is "Shop now" for every item, but used to differ');
  });

  it('is not learned, and ends when the page is right again', async () => {
    const { run, site, tool } = await openShop();
    await run(shop());
    for (let day = 0; day < 3; day++) expect((await run(swapped)).warning).toBe(SWAP);
    expect(await run(shop())).not.toHaveProperty('warning');
    expect(await site()).toMatchObject({ status: 'healthy', version: 1 });
    expect((await site()).tools.find(({ id }) => id === tool.id)).not.toHaveProperty('needsLook');
  });

  it('ends when the user says that it is right', async () => {
    const { run, site } = await openShop();
    await run(shop());
    expect((await run(swapped)).warning).toBe(SWAP);
    expect(await run(swapped, { acceptChange: true })).not.toHaveProperty('warning');
    expect(await run(swapped)).not.toHaveProperty('warning');
    expect((await site()).status).toBe('healthy');
  });

  it('ends for answers in the cache too', async () => {
    const { run, site, store, tool } = await openShop();
    await store.mutateSite(
      (await site()).id,
      (latest) => ({ ...latest, tools: latest.tools.map((each) => (each.id === tool.id ? { ...each, cacheTtlSeconds: 86_400 } : each)) }),
      { source: 'manual' },
    );
    const responseCache = createToolResponseCache();
    await run(shop(), { responseCache, skipCache: true });
    const twoPages = { responseCache, params: { maxPages: 2 } };
    expect((await run(swapped, twoPages)).warning).toBe(SWAP);
    expect(await run(swapped, twoPages)).toMatchObject({ warning: SWAP, cached: true });
    await run(swapped, { responseCache, acceptChange: true });
    expect(await run(swapped, twoPages)).not.toHaveProperty('warning');
  });
});

describe('the heal policy', () => {
  const renamed = shop({ rating: (stars) => `<div class="stars">${stars}</div>` });

  it('off: names the change and repairs nothing', async () => {
    const { run, site, store } = await openShop(shop(), { healPolicy: 'off' });
    await run(shop());
    expect(await run(renamed)).toMatchObject({ ok: true, healed: false, warning: expect.stringContaining('"rating" is missing') });
    expect((await site()).version).toBe(1);
    expect(await store.listHealEvents()).toEqual([]);
  });

  it('propose: returns the data, and asks once', async () => {
    const { run, site, store, tool } = await openShop(shop(), { healPolicy: 'propose' });
    const { data } = await run(shop());
    const first = await run(renamed);
    expect(first).toMatchObject({ ok: true, healed: false, pendingHealEvent: { status: 'pending' }, warning: expect.stringContaining('"rating"') });
    expect((await run(renamed)).pendingHealEvent?.id).toBe(first.pendingHealEvent!.id);
    expect(await store.listHealEvents()).toHaveLength(1);

    const { id } = await site();
    await store.approvePendingHeal(id, first.pendingHealEvent!.id);
    expect((await site()).tools.find((each) => each.id === tool.id)).not.toHaveProperty('needsLook');
    expect(await run(renamed)).toMatchObject({ healed: false, data });
  });

  it('propose: a rejected repair is not proposed again', async () => {
    const { run, site, store } = await openShop(shop(), { healPolicy: 'propose' });
    await run(shop());
    const { pendingHealEvent } = await run(renamed);
    await store.rejectPendingHeal((await site()).id, pendingHealEvent!.id);
    const again = await run(renamed);
    expect(again).not.toHaveProperty('pendingHealEvent');
    expect(again.warning).toContain('"rating"');
    expect(await store.listHealEvents()).toHaveLength(1);
  });

  it('auto: a repair that the user took back is not made again', async () => {
    const { run, site, store } = await openShop();
    await run(shop());
    const change = shop(retitled);
    expect((await run(change)).healed).toBe(true);
    await store.rollbackSite((await site()).id, 1);
    expect(await run(change)).toMatchObject({ healed: false, warning: expect.stringContaining('"title"') });
    expect((await site()).version).toBe(3);
  });
});

describe('what a tool is compared with', () => {
  it('is the samples of its discovery, when it was stored before this', async () => {
    const { run } = await openShop();
    expect(await run(shop({ card: (at) => (at < 3 ? 'product-card' : 'goods') }))).toMatchObject({ healed: true, itemCount: 20 });
    const other = await openShop();
    expect((await other.run(shop({ title: () => 'Shop now' }))).warning).toContain('used to differ');
  });

  it('starts anew when the user changes what the tool reads', async () => {
    const { run, site, store, tool } = await openShop();
    await run(shop());
    const fields = tool.fields.map((field) => (field.name === 'title' ? { ...field, selector: 'p.brand' } : field));
    const edited = { ...tool, fields, editedByUser: true as const };
    await store.mutateSite((await site()).id, (latest) => ({ ...latest, tools: latest.tools.map((each) => (each.id === tool.id ? edited : each)) }), { source: 'manual' });
    expect(await run(shop())).not.toHaveProperty('warning');
  });

  it('is written at most once an hour, without a new version, and not by a dry run', async () => {
    const { run, site, store, tool } = await openShop();
    const save = vi.spyOn(store, 'saveReference');
    await run(shop(), { dryRun: true });
    expect(save).not.toHaveBeenCalled();
    await run(shop());
    await executeTool({ blueprint: await site(), toolName: tool.name, store, allowLocalhost: true });
    expect(save).toHaveBeenCalledTimes(1);
    await run(shop());
    expect(save).toHaveBeenCalledTimes(2);
    expect(await store.listRevisions((await site()).id)).toHaveLength(1);
  });

  it('is deleted with the site', async () => {
    const { run, site, store, tool } = await openShop();
    await run(shop());
    const { id } = await site();
    await store.deleteSite(id);
    expect(await store.getReference(id, tool.id)).toBeUndefined();
  });
});

const NOW = '2026-12-31T12:00:00.000Z';
const recipe = (name: string, rest: Partial<FieldRecipe>): FieldRecipe => ({
  name,
  description: '',
  strategy: 'css',
  selector: name,
  fallbackSelectors: [],
  valueType: 'text',
  required: true,
  fingerprint: {
    valueType: 'text', lengthMin: 0, lengthMax: 0, lengthAvg: 0, semanticTokens: [], preferredTags: [], attributeHints: [], structuralDepth: 1, sampleValues: [],
  },
  ...rest,
});
const siteWith = (rest: Partial<ToolSpec>): SiteBlueprint => ({
  id: 'site_1', slug: 'shop', name: 'Shop', url: `${origin}/`, origin, description: '', status: 'healthy', version: 1, allowLocalhost: true, createdAt: NOW, updatedAt: NOW,
  tools: [{ id: 'tool_1', name: 'read', description: '', kind: 'collection', method: 'GET', urlTemplate: `${origin}/`, params: [], fields: [], minItems: 1, ...rest }],
});

describe('other kinds of tools', () => {
  const answer = (stars: (rating: number) => object, factor = 1) =>
    JSON.stringify({ items: ALL.map((at) => ({ id: `p-${at}`, name: NAMES[at], cost: 20 + at * factor, ...stars(3.5 + at / 20) })) });

  it('a JSON tool follows a value to its new key', async () => {
    const { run } = await opened(
      siteWith({
        sourceMode: 'json_api',
        itemsJsonPath: 'items',
        fields: [recipe('name', { jsonPath: 'name' }), recipe('rating', { jsonPath: 'rating', valueType: 'number', required: false })],
      }),
    );
    const { data } = await run(answer((rating) => ({ rating })));
    expect(await run(answer((rating) => ({ score: rating })))).toMatchObject({ healed: true, data });
  });

  it('a JSON tool answered by its page can be told that the page is right', async () => {
    const { run, site, store, tool } = await openShop();
    const json: ToolSpec = { ...tool, id: 'tool_json', name: 'read_json', sourceMode: 'json_api', urlTemplate: `${origin}/api`, params: [], fallbackToolName: tool.name };
    await store.mutateSite((await site()).id, (latest) => ({ ...latest, tools: [...latest.tools, json] }), { source: 'manual' });
    await run(shop());
    const ask = async (options: Partial<ExecuteToolOptions> = {}) => {
      page = swapped;
      return executeTool({ blueprint: await site(), toolName: json.name, store, allowLocalhost: true, disableLlm: true, ...options });
    };
    expect(await ask()).toMatchObject({ fallbackUsed: true, warning: SWAP });
    expect(await ask({ acceptChange: true })).not.toHaveProperty('warning');
    expect(await ask()).not.toHaveProperty('warning');
  });

  it('a detail page whose title became another text is only named', async () => {
    const detail = (heading: string, rest = '') => `<main><h1>${heading}</h1>${rest}<p class="text">${'A lamp of oak. '.repeat(6)}</p></main>`;
    const { run } = await opened(siteWith({ kind: 'detail', fields: [recipe('title', { selector: 'h1' })] }), 'detail');
    await run(detail('Oak Lamp'));
    expect(await run(detail('Oak Lamp XL'))).not.toHaveProperty('warning');
    await run(detail('Oak Lamp'));
    expect(await run(detail('Summer sale', '<h2>Oak Lamp</h2>'))).toMatchObject({
      ok: true,
      healed: false,
      warning: 'This may be wrong: "title" has changed, but the page still shows the earlier value elsewhere, such as "Summer sale" instead of "Oak Lamp"',
    });
  });
});

describe('where a warning shows', () => {
  it('no longer in a check of other tools, after the user said that it is right', async () => {
    const { run, site, store, tool } = await openShop();
    const other: ToolSpec = { ...tool, id: 'tool_other', name: 'other', branchId: 'branch_1' };
    await store.mutateSite((await site()).id, (latest) => ({ ...latest, tools: [tool, other] }), { source: 'manual' });
    await run(shop());
    page = shop();
    await executeTool({ blueprint: await site(), toolName: other.name, store, allowLocalhost: true });
    page = swapped;
    const executeToolFn = createDefaultToolExecutor(store, true);
    const watchdog = createWatchdogScheduler({ store, executeToolFn, pauseMs: 0 });
    expect((await watchdog.checkSite(await site(), { full: true })).status).toBe('degraded');
    for (const { name } of [tool, other]) {
      await executeTool({ blueprint: await site(), toolName: name, store, allowLocalhost: true, acceptChange: true });
    }
    const current = await site();
    const onlyOther = { ...current, tools: current.tools.filter(({ id }) => id === other.id) };
    expect((await watchdog.checkSite(onlyOther, { full: true })).status).toBe('healthy');
  });

  it('in a health check, which calls the site degraded and not broken', async () => {
    const { run, site, store, tool } = await openShop();
    await run(shop());
    page = swapped;
    const watchdog = createWatchdogScheduler({ store, executeToolFn: createDefaultToolExecutor(store, true), pauseMs: 0 });
    for (const result of [
      await checkSiteHealth({ blueprint: await site(), store, allowLocalhost: true }),
      await watchdog.checkSite(await site(), { full: true }),
    ]) {
      expect(result.status).toBe('degraded');
      expect(result.toolResults.find(({ toolName }) => toolName === tool.name)).toMatchObject({ ok: true, warning: SWAP });
      expect((await site()).status).toBe('degraded');
    }
  });

  it('in the answer to an agent, and not after a yes in Studio', async () => {
    const { run, site, store, tool } = await openShop();
    await run(shop());
    page = swapped;
    const executeToolFn = createDefaultToolExecutor(store, true);
    const mcp = createSiteMcpServer(await site(), { store, executeToolFn, allowLocalhost: true });
    const client = new Client({ name: 'test', version: '1' });
    const [mine, theirs] = InMemoryTransport.createLinkedPair();
    await Promise.all([mcp.connect(theirs), client.connect(mine)]);
    const answer = async () => {
      const { content } = (await client.callTool({ name: tool.name, arguments: {} })) as { content: { text: string }[] };
      return JSON.parse(content[0].text) as ExecutionResult;
    };
    expect((await answer()).warning).toBe(SWAP);

    const app = createApp({ store, allowLocalhost: true, startWatchdog: false });
    const studio = http.createServer(app.app);
    await new Promise<void>((done) => studio.listen(0, '127.0.0.1', done));
    const { port } = studio.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}/api/sites/${(await site()).slug}/tools/${tool.name}/invoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ params: {}, acceptChange: true }),
    });
    expect(response.status).toBe(200);
    expect(await answer()).not.toHaveProperty('warning');
    await client.close();
    await app.close();
    studio.close();
  });
});
