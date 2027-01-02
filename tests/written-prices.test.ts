import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import querystring from 'node:querystring';
import * as cheerio from 'cheerio';
import { describe, expect, it } from 'vitest';
import { discoverSite } from '../src/server/discovery/discoverSite.js';
import { inferValueType } from '../src/server/discovery/fingerprint.js';
import { buildPortableExportBundle } from '../src/server/export/portableExporter.js';
import { executeTool } from '../src/server/healing/healingEngine.js';
import { createToolResponseCache } from '../src/server/healing/responseCache.js';
import { generateCodeModeSdkTypes } from '../src/server/mcp/codeModeSandbox.js';
import { generateOpenApiSpec } from '../src/server/openapi/generator.js';
import { createBlueprintStore } from '../src/server/store/blueprintStore.js';
import { PRICE_TEXT_RE, readPrice } from '../src/shared/prices.js';
import type { FieldRecipe, SiteBlueprint, ToolSpec } from '../src/shared/types.js';

const PAGE = 'https://shop.example/lamps';
const NOW = '2026-12-31T12:00:00.000Z';

const siteWith = (tools: ToolSpec[], rest: Partial<SiteBlueprint> = {}): SiteBlueprint => ({
  id: 'site_1',
  slug: 'shop',
  name: 'Shop',
  url: PAGE,
  origin: 'https://shop.example',
  description: '',
  status: 'healthy',
  version: 1,
  tools,
  createdAt: NOW,
  updatedAt: NOW,
  ...rest,
});

function loadExport(site = siteWith([]), safeFetch?: () => Promise<unknown>) {
  const { files } = buildPortableExportBundle(site);
  const contentOf = (name: string) => files.find(({ path }) => path === name)!.content;
  const code = contentOf('server.mjs');
  const rules = code.slice(code.indexOf('const PRICE_RE'), code.indexOf('function logStderr('));
  const functions = code.slice(code.indexOf('function resolveJsonPath('), code.indexOf('function buildZodInputShape('));
  return new Function(
    'cheerio',
    'querystring',
    'blueprint',
    'safeFetch',
    `${rules}${functions} return { blueprint, executeTool, extractHtmlToolData, extractJsonToolData, inferValueType };`,
  )(cheerio, querystring, JSON.parse(contentOf('blueprint.json')), safeFetch);
}

const server = loadExport();

const field = (name: string, rest: Partial<FieldRecipe>): FieldRecipe => ({
  name,
  description: '',
  strategy: 'css',
  selector: name,
  fallbackSelectors: [],
  valueType: 'text',
  required: false,
  fingerprint: {
    valueType: 'text',
    lengthMin: 0,
    lengthMax: 0,
    lengthAvg: 0,
    semanticTokens: [],
    preferredTags: [],
    attributeHints: [],
    structuralDepth: 1,
    sampleValues: [],
  },
  ...rest,
});
const tool = (fields: FieldRecipe[], rest: Partial<ToolSpec> = {}): ToolSpec => ({
  id: 'tool_1',
  name: 'read',
  description: '',
  kind: 'detail',
  method: 'GET',
  urlTemplate: PAGE,
  params: [],
  fields,
  minItems: 1,
  ...rest,
});
const name = field('name', { selector: '.name' });
const price = field('price', { selector: '.price', valueType: 'price' });
const shop = (fields = [name, price], rest: Partial<ToolSpec> = {}) =>
  tool(fields, { kind: 'collection', containerSelector: 'li', ...rest });

const lookupImpl = async () => [{ address: '93.184.216.34', family: 4 }];
const fetching = (body: string, type = 'text/html') => ({
  maxRetries: 0,
  lookupImpl,
  fetchImpl: async () => new Response(body, { headers: { 'content-type': type } }),
});

async function answer(body: string, read = shop(), params: Record<string, unknown> = {}) {
  const site = siteWith([read], { useHeadless: false });
  const type = read.sourceMode === 'json_api' ? 'application/json' : 'text/html';
  const app = await executeTool({
    blueprint: site,
    toolName: read.name,
    params,
    healPolicy: 'off',
    responseCache: createToolResponseCache(),
    fetchOptions: fetching(body, type),
  } as Parameters<typeof executeTool>[0]);
  const copy = loadExport({ ...site, healPolicy: 'off' }, async () => ({ ok: true, statusCode: 200, url: PAGE, body }));
  const exported = await copy.executeTool(0, params);
  expect(exported.data).toEqual(app.data);
  return app.data as any;
}

const listOf = (items: string[], head = '', lang?: string) =>
  `<html${lang ? ` lang="${lang}"` : ''}><head>${head}</head><body><ul>${items.join('')}</ul></body></html>`;
const itemOf = (priceHtml: string, index = 0) => `<li><span class="name">Lamp ${index}</span>${priceHtml}</li>`;
const priced = (text: string, index = 0) => itemOf(`<span class="price">${text}</span>`, index);
const added = (row: Record<string, unknown>) => [row.price_amount, row.price_currency];
const readOf = async (priceHtml: string, lang?: string, head = '') => added((await answer(listOf([itemOf(priceHtml)], head, lang)))[0]);

describe('a written price', () => {
  it.each([
    '12,99€', 'CHF 12.50', 'CHF 12.–', 'CHF 12.-', '12,- €', 'EUR 12,-', '99 kr', 'kr. 1 299,00', '1200円', '1.299,00 €',
    '1 299 Kč', 'R$ 12,50', 'EUR 142', 'ab 12,99 €*', '3,99 €/kg', '12,99 € inkl. MwSt. zzgl. Versand', '12.50 usd',
    '$145,000 - $170,000', 'Free shipping over $50', 'CHF 45', 'SEK 99',
  ])('counts as a price: %s', (text) => {
    expect(inferValueType([text])).toBe('price');
    expect(server.inferValueType([text])).toBe('price');
  });

  it.each(['EUR 42', 'EUR 42-43', 'TRY 30 DAYS FREE', '12 Ft', 'CAD 3D', '1.299', 'Geschenkgutschein 10 €', '5 € Gutschein für den nächsten Einkauf im Laden'])(
    'does not count as a price: %s',
    (text) => {
      expect(inferValueType([text])).not.toBe('price');
      expect(server.inferValueType([text])).not.toBe('price');
    },
  );

  it.each([
    ['a long number', `$${'1'.repeat(100000)}`],
    ['long space', `12 €${' '.repeat(100000)}x`],
    ['a long word', `12 €${'A'.repeat(100000)}`],
  ])('takes no time over %s', (_, text) => {
    const startedAt = performance.now();
    PRICE_TEXT_RE.test(text);
    readPrice(text);
    expect(performance.now() - startedAt).toBeLessThan(200);
  });
});

describe('discovery of prices', () => {
  const discover = async (prices: string[]) => {
    const names = ['Oak Lamp', 'Pine Desk', 'Wool Rug', 'Clay Pot'];
    const cards = prices
      .map((text, index) => `<div class="card"><h3><a href="/p/${index}">${names[index]}</a></h3><span>${text}</span></div>`)
      .join('');
    const body = `<html><body><main><h1>Shop</h1><div class="grid">${cards}</div></main></body></html>`;
    const site = await discoverSite({ url: PAGE, ...fetching(body), readPublished: false, skipLinkedDetail: true });
    return { site, body, found: site.tools.find(({ kind }) => kind === 'collection')! };
  };
  const pricesOf = (found: ToolSpec) => found.fields.filter(({ valueType }) => valueType === 'price').map((each) => each.name);

  it.each(['#2,99 €', 'CHF #2.50', '#9 kr', '#200円', '#.299,00 €'])('finds one price field in %s', async (writing) => {
    const { found } = await discover(['1', '2', '3', '4'].map((digit) => writing.replace('#', digit)));
    expect(pricesOf(found)).toEqual(['price']);
  });

  it('reads every amount of prices with and without cents', async () => {
    const { found, body } = await discover(['CHF 12.50', 'CHF 32.–', 'CHF 9.–', 'CHF 45.–']);
    expect(pricesOf(found)).toEqual(['price']);
    const rows = await answer(body, found);
    expect(rows.map(added)).toEqual([[12.5, 'CHF'], [32, 'CHF'], [9, 'CHF'], [45, 'CHF']]);
  });

  it.each(['€#.99', '#,99 €', 'CHF #.50', '# kr', '#00円'])('lists the products of %s before a list of guides', async (writing) => {
    const names = ['Oak Lamp', 'Pine Desk', 'Wool Rug', 'Clay Pot', 'Iron Hook', 'Cork Mat'];
    const listed = (card: (label: string, index: number) => string) => `<div class="grid">${names.map(card).join('')}</div>`;
    const products = listed((label, index) => `<div class="a"><a href="/p/${index}">${label}</a> <span>${writing.replace('#', `1${index}`)}</span></div>`);
    const guides = listed((label, index) => `<div class="b"><a href="/blog/${index}">${label} care guide</a> <span>Read about it in our guide</span></div>`);
    const site = await discoverSite({
      url: PAGE,
      ...fetching(`<main><h1>Shop</h1>${products}${guides}</main>`),
      readPublished: false,
      skipLinkedDetail: true,
    });
    expect(site.tools.find((each) => each.name === 'list_items')!.containerSelector).toBe('.a');
  });

  it.each(['CHF', 'EUR'])('keeps a tool found on whole %s prices from 100 working below 100', async (code) => {
    const written = (amounts: number[]) => amounts.map((amount) => `${code} ${amount}`);
    const { site, found } = await discover(written([120, 150, 180, 210]));
    expect(pricesOf(found)).toEqual(['price']);
    const { body } = await discover(written([45, 30, 60, 75]));
    const saved = { ...site, useHeadless: false, healPolicy: 'off' as const };
    const app = await executeTool({ blueprint: saved, toolName: found.name, fetchOptions: fetching(body) });
    const copy = loadExport(saved, async () => ({ ok: true, statusCode: 200, url: PAGE, body }));
    const exported = await copy.executeTool(saved.tools.findIndex((each) => each.name === found.name));
    expect(app).toMatchObject({ ok: true, healed: false });
    expect(app.warning).toBeUndefined();
    expect((app.data as any[]).map(added)).toEqual([[45, code], [30, code], [60, code], [75, code]]);
    expect(exported).toMatchObject({ ok: true, healed: false });
    expect(exported.warning).toBeUndefined();
    expect(exported.data).toEqual(app.data);
  });

  it('keeps the name of a price with a sign for the field that had it', async () => {
    const cards = ['Oak Lamp', 'Pine Desk', 'Wool Rug', 'Clay Pot']
      .map((label, index) => `<div class="card"><h3><a href="/p/${index}">${label}</a></h3><span>1${index},99 €</span><span>$1${index}.99</span></div>`)
      .join('');
    const site = await discoverSite({
      url: PAGE,
      ...fetching(`<main><h1>Shop</h1><div class="grid">${cards}</div></main>`),
      readPublished: false,
      skipLinkedDetail: true,
    });
    const found = site.tools.find(({ kind }) => kind === 'collection')!;
    expect(found.fields.slice(-2).map((each) => [each.name, each.fingerprint.sampleValues[0]])).toEqual([
      ['field_1', '10,99 €'],
      ['price', '$10.99'],
    ]);
  });
});

describe('amount and currency', () => {
  it.each<[string, string | undefined, number | undefined, string | undefined]>([
    ['1’299.50 CHF', undefined, 1299.5, 'CHF'],
    ['₹1,29,999', undefined, 129999, 'INR'],
    ['CHF 12.–', undefined, 12, 'CHF'],
    ['CHF 12.-', undefined, 12, 'CHF'],
    ['12,- €', undefined, 12, 'EUR'],
    ['EUR 12,-', undefined, 12, 'EUR'],
    ['1.299,- €', undefined, 1299, 'EUR'],
    ['$19.99 Free Shipping', 'en-US', 19.99, undefined],
    ['$1,299', undefined, 1299, undefined],
    ['1.299 kr', 'sv', 1299, 'SEK'],
    ['1.299 €', 'de', undefined, 'EUR'],
    ['$12.50', 'en', 12.5, undefined],
    ['$12.50', 'en_AU', 12.5, 'AUD'],
    ['$12.50 CAD', undefined, 12.5, 'CAD'],
    ['US $12.50', 'en-CA', 12.5, 'USD'],
    ['$12.50 (NZD)', 'en-CA', 12.5, undefined],
    ['3,99 € Bio Milch', undefined, 3.99, 'EUR'],
    ['12 € l’unité', undefined, 12, 'EUR'],
    ["12 € l'unité", undefined, 12, 'EUR'],
    ['12 € T-Shirt', undefined, 12, 'EUR'],
    ['¥1,200', 'ja', 1200, 'JPY'],
  ])('of %s in a page marked %s', async (text, lang, amount, currency) => {
    const [row] = await answer(listOf([priced(text)], '', lang));
    expect(row).toEqual({
      name: 'Lamp 0',
      price: text,
      ...(amount === undefined ? {} : { price_amount: amount }),
      ...(currency === undefined ? {} : { price_currency: currency }),
    });
  });

  it.each([
    '€10 – €20', '€15.99 €12.99', '12,99 € / 100 g', 'Save $5', '-$5.00', '$1.2M', '$5 million', '₹45 Lac', '€4 mld', '€4 Bio.',
    '$1.2 trn', '€1,5 mdr', '€ 5 mdkr', '€ 5 mnkr', '€ 5 mkr', '€1,2 T', 'R$ 5 milhões', '¥5 千', '€3 500 g', '$.99',
  ])('gives nothing at all for %s', async (text) => {
    expect((await answer(listOf([priced(text)])))[0]).toEqual({ name: 'Lamp 0', price: text });
  });

  it('gives nothing at all for a point before three digits of dollars', async () => {
    expect((await answer(listOf([priced('$3.459')], '', 'en-US')))[0]).toEqual({ name: 'Lamp 0', price: '$3.459' });
  });

  it.each<[string, string[], Record<string, unknown>, number | undefined]>([
    ['a comma for cents', ['899,50 €'], {}, 1299],
    ['a comma for cents beyond the limit', ['899,50 €'], { limit: 1 }, 1299],
    ['a point for cents', ['899.50 €'], {}, undefined],
    ['both', ['899,50 €', '899.50 €'], {}, undefined],
  ])('reads 1.299 beside a column with %s', async (_, others, params, amount) => {
    const [row] = await answer(listOf(['1.299 €', ...others].map(priced)), shop(), params);
    expect(added(row)).toEqual([amount, 'EUR']);
  });

  it.each<[string, string, unknown[]]>([
    ['cents beside the price', '<b class="price">€12</b><sup>99</sup>', [undefined, undefined]],
    ['cents that are the price', '<b>12</b><sup class="price">99 €</sup>', [undefined, undefined]],
    ['digits set apart', '<b class="price"><i>1</i> <i>299 €</i></b>', [undefined, undefined]],
    ['a count beside the price', '<b class="price">€12</b><span>15 reviews</span>', [12, 'EUR']],
    ['a dash set apart', '<b class="price">CHF 12<sup>.–</sup></b>', [12, 'CHF']],
  ])('reads only a price in one piece: %s', async (_, html, expected) => {
    expect(await readOf(html)).toEqual(expected);
  });

  const woo = (tag: string, html: string) => `<${tag}><bdi>${html}</bdi></${tag}>`;
  const oldAndNew = (write: (amount: number) => string) => `${woo('del', write(40))} ${woo('ins', write(20))}`;
  it.each<[string, string]>([
    ['a shop with the sign before', oldAndNew((amount) => `<span>$</span>${amount}`)],
    ['a shop with the sign behind', oldAndNew((amount) => `${amount}&nbsp;<span>€</span>`)],
    ['the new price first', '<ins>$20</ins> <del><s>$40</s></del>'],
    ['the old price first', '<del>$40</del> <ins>$20</ins>'],
  ])('reads both whole prices of a sale: %s', async (_, html) => {
    const read = shop([name, field('price', { selector: 'ins', valueType: 'price' }), field('old_price', { selector: 'del', valueType: 'price' })]);
    const [row] = await answer(listOf([itemOf(html)]), read);
    expect([row.price_amount, row.old_price_amount]).toEqual([20, 40]);
  });

  it.each<[string, string]>([
    ['a sign between them', '<b class="price">12 €</b><sup>99</sup> <s>€15</s>'],
    ['a sign before the cents', '<b class="price">12</b><sup>€99</sup>'],
  ])('takes no two digits for a price beside cents: %s', async (_, html) => {
    expect((await readOf(html))[0]).toBeUndefined();
  });

  it('reads a price between two numbers of a table', async () => {
    const read = shop([field('name', { selector: 'td:nth-child(1)' }), field('price', { selector: 'td:nth-child(2)', valueType: 'price' })], {
      containerSelector: 'tr',
    });
    const [row] = await answer('<table><tr><td>3</td><td>45 €</td><td>12</td></tr></table>', read);
    expect(added(row)).toEqual([45, 'EUR']);
  });

  it('reads nothing of a price from outside the item with cents set apart', async () => {
    const above = shop([name, field('price', { selector: '^ h2', valueType: 'price' })]);
    const [row] = await answer(`<h2>€12<sup>99</sup></h2>${listOf([itemOf('')])}`, above);
    expect(row.price).toBeDefined();
    expect(added(row)).toEqual([undefined, undefined]);
  });

  const offers = (currency: string) => `<script type="application/ld+json">{"offers":{"priceCurrency":"${currency}"}}</script>`;
  it.each<[string, string, string | undefined]>([
    ['USD twice', offers('USD') + offers('USD'), 'USD'],
    ['a price tag in AUD', '<meta property="og:price:currency" content="AUD">', 'AUD'],
    ['two currencies', offers('CAD') + offers('USD'), undefined],
    ['another currency', offers('EUR'), undefined],
  ])('takes the currency of a bare $ from a page that states %s', async (_, head, currency) => {
    expect(await readOf('<span class="price">$12.50</span>', 'en-CA', head)).toEqual([12.5, currency]);
  });

  const api = shop([field('price', { valueType: 'price' }), field('currency', {})], { sourceMode: 'json_api', itemsJsonPath: '$.rows' });

  it('reads the numbers of a JSON API', async () => {
    const rows = [{ price: 129.99, currency: 'USD' }, { price: 58, currency: 'MXN' }, { price: '12,99 €' }];
    expect((await answer(JSON.stringify({ rows }), api)).map(added)).toEqual([[129.99, 'USD'], [58, 'MXN'], [12.99, 'EUR']]);
  });

  it('takes no whole number of a JSON API that may be cents', async () => {
    const rows = [{ price: 12999, currency: 'USD' }];
    expect(await answer(JSON.stringify({ rows }), api)).toEqual(rows);
  });
});

describe('tools with prices', () => {
  const both = { price_amount: 12.99, price_currency: 'EUR' };
  const one = `<div class="item"><span class="name">Lamp</span><span class="price">12,99 €</span></div>`;

  it.each(['detail', 'structured'] as const)('gives the values of a %s tool', async (kind) => {
    expect(await answer(one, tool([name, price], { kind }))).toMatchObject({ price: '12,99 €', ...both });
  });

  it('leaves a field of the page that has the name of an added one', async () => {
    const own = field('price_amount', { selector: '.name' });
    const [row] = await answer(listOf([priced('12,99 €')]), shop([name, price, own]));
    expect(row).toEqual({ name: 'Lamp 0', price: '12,99 €', price_amount: 'Lamp 0', price_currency: 'EUR' });
  });

  it('adds nothing to many prices in one field', async () => {
    const many = { ...price, multiple: true };
    const [row] = await answer(listOf([priced('12,99 €')]), shop([name, many]));
    expect(Object.keys(row)).toEqual(['name', 'price']);
  });

  it('does not search the added values', async () => {
    const search = shop([name, price], { kind: 'search', params: [{ name: 'query', type: 'string', description: '', required: false, in: 'filter' }] });
    expect(await answer(listOf([priced('12,99 €')]), search, { query: 'eur' })).toEqual([]);
  });

  it('gives cached answers with the same values', async () => {
    const read = shop([name, price], { cacheTtlSeconds: 60 });
    const options = {
      blueprint: siteWith([read]),
      toolName: 'read',
      responseCache: createToolResponseCache(),
      fetchOptions: fetching(listOf([priced('12,99 €')])),
    };
    const first = await executeTool(options);
    const second = await executeTool(options);
    expect(second.trust!.fromCache).toBe(true);
    expect(first.data).toEqual([{ name: 'Lamp 0', price: '12,99 €', ...both }]);
    expect(second.data).toEqual(first.data);
  });

  const typedText = field('price', {
    selector: '.price',
    fingerprint: { ...field('price', {}).fingerprint, sampleValues: ['12,99 €', '8,50 €'] },
  });

  it('gives a saved tool with text fields the values', async () => {
    const [row] = await answer(listOf([priced('12,99 €')]), shop([name, typedText]));
    expect(added(row)).toEqual([12.99, 'EUR']);
    const site = siteWith([shop([name, typedText])]);
    expect(JSON.stringify(generateOpenApiSpec(site))).toContain('"price_amount":{"type":"number"');
    expect(generateCodeModeSdkTypes(site)).toContain('price?: string; price_amount?: number; price_currency?: string');
  });

  it('finds the price of a saved tool under a new class name', async () => {
    const lost = (key: string, sampleValues: string[]) =>
      field(key, {
        selector: `.old-${key}`,
        required: true,
        fingerprint: {
          valueType: 'text',
          lengthMin: 3,
          lengthMax: 30,
          lengthAvg: 8,
          semanticTokens: [key],
          preferredTags: [],
          attributeHints: [],
          structuralDepth: 1,
          sampleValues,
        },
      });
    const read = tool([lost('name', ['Oak Lamp', 'Pine Desk', 'Wool Rug']), lost('price', ['12,99 €', '8,50 €', '24,00 €'])], {
      kind: 'collection',
      containerSelector: '.old',
    });
    const cards = [['Oak Lamp', '12,99 €'], ['Pine Desk', '8,50 €'], ['Wool Rug', '24,00 €'], ['Clay Pot', '7,00 €']]
      .map(([label, cost]) => `<div class="card_x9K2p"><h3 class="name_a1B2c">${label}</h3><span>${cost}</span></div>`)
      .join('');
    const body = `<html><body><main>${cards}</main></body></html>`;
    const site = siteWith([read], { useHeadless: false, healPolicy: 'auto' });
    const app = await executeTool({ blueprint: site, toolName: 'read', fetchOptions: fetching(body) });
    const exported = await loadExport(site, async () => ({ ok: true, statusCode: 200, url: PAGE, body })).executeTool(0);
    expect(app).toMatchObject({ ok: true, healed: true });
    expect((app.data as unknown[])[0]).toEqual({ name: 'Oak Lamp', price: '12,99 €', ...both });
    expect(exported.data).toEqual(app.data);
  });

  it('repairs a price whose new values are below 100 with the code first', async () => {
    const cost = field('price', {
      selector: '.old-price',
      valueType: 'price',
      required: true,
      fingerprint: { ...field('price', {}).fingerprint, valueType: 'price', sampleValues: ['EUR 120', 'EUR 150', 'EUR 180'] },
    });
    const body = listOf([45, 30, 60, 75].map((amount, index) => itemOf(`<span class="x9">EUR ${amount}</span>`, index)));
    const site = siteWith([shop([name, cost])], { useHeadless: false, healPolicy: 'auto' });
    const app = await executeTool({ blueprint: site, toolName: 'read', fetchOptions: fetching(body) });
    const exported = await loadExport(site, async () => ({ ok: true, statusCode: 200, url: PAGE, body })).executeTool(0);
    expect(app).toMatchObject({ ok: true, healed: true });
    expect((app.data as unknown[])[0]).toEqual({ name: 'Lamp 0', price: 'EUR 45', price_amount: 45, price_currency: 'EUR' });
    expect(exported).toMatchObject({ ok: true, healed: true });
    expect(exported.data).toEqual(app.data);
  });

  it.each<[string, string, boolean]>([
    ['a note', 'Ships 12 Mar', true],
    ['a price', '15 kr', false],
    ['a whole price with the code first', 'EUR 45', false],
  ])('warns when every price is %s, if that is a note', async (_, shown, warns) => {
    const names = ['Oak Lamp', 'Pine Desk', 'Wool Rug', 'Clay Pot', 'Cork Mat', 'Iron Hook'];
    const title = field('name', {
      selector: 'h3',
      required: true,
      fingerprint: { ...field('name', {}).fingerprint, sampleValues: names.slice(0, 3) },
    });
    const cost = field('price', {
      selector: 'p',
      valueType: 'price',
      required: true,
      fingerprint: { ...field('price', {}).fingerprint, valueType: 'price', sampleValues: ['10 kr', '11 kr', '12 kr', '13 kr', '14 kr'] },
    });
    const named = [title, { ...title, name: 'label' }, { ...title, name: 'heading' }];
    const read = { ...tool([...named, cost], { kind: 'collection', containerSelector: '.item' }), baselineSampleCount: 6 };
    const site = siteWith([read], { healPolicy: 'off' });
    const pageOf = (costOf: (index: number) => string) =>
      `<main><h1>Shop</h1><div class="grid">${names.map((label, index) => `<div class="item"><h3>${label}</h3><p>${costOf(index)}</p></div>`).join('')}</div><p>${'Open every day. '.repeat(6)}</p></main>`;
    const body = pageOf(() => shown);
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'web2mcp-prices-'));
    const store = createBlueprintStore(dir);
    const saved = await store.saveSite(site);
    const run = (html: string) =>
      executeTool({ blueprint: saved, toolName: 'read', store, responseCache: createToolResponseCache(), fetchOptions: fetching(html) });
    await run(pageOf((index) => `1${index} kr`));
    const app = await run(body);
    await fs.rm(dir, { recursive: true, force: true });
    const exported = await loadExport(site, async () => ({ ok: true, statusCode: 200, url: PAGE, body })).executeTool(0);
    expect(exported).toMatchObject({ ok: true, healed: false });
    const warning = warns ? `This may be wrong: "price" is "${shown}" for every item, but used to differ` : undefined;
    expect(app.warning).toBe(warning);
    expect(exported.warning).toBe(warning);
  });
});
