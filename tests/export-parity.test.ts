import * as cheerio from 'cheerio';
import { describe, expect, it, vi } from 'vitest';
import { buildPortableExportBundle } from '../src/server/export/portableExporter.js';
import { loadExport } from './helpers/exportedServer.js';
import { executeTool } from '../src/server/healing/healingEngine.js';
import { LAB_PRODUCTS, renderShopDetailHtml, renderShopListHtml } from '../src/server/lab/driftLabRouter.js';
import { extractJsonToolData, extractToolData } from '../src/server/healing/contractValidator.js';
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

const server = loadExport(siteWith([]));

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
const list = (fields: FieldRecipe[]) => tool(fields, { kind: 'collection', containerSelector: '.item' });
const ITEMS_PAGE = '<div class="item"><h3>Lamp</h3></div><a class="next" href="/lamps?page=2">Next</a>';
const jsonLd = (data: unknown) => `<script type="application/ld+json">${JSON.stringify(data)}</script>`;
const from = (strategy: FieldRecipe['strategy'], path: string, rest: Partial<FieldRecipe> = {}) =>
  field('value', { strategy, selector: path, jsonPath: path, ...rest });

describe('An exported server reads pages as the app does', () => {
  it.each<[string, string, FieldRecipe, unknown]>([
    ['an Open Graph tag', '<meta property="og:title" content=" Lamp ">', from('opengraph', 'og:title'), 'Lamp'],
    ['an article tag', '<meta property="article:section" content="News">', from('opengraph', 'article:section'), 'News'],
    ['a named tag', '<meta name="Author" content="Jo">', from('opengraph', 'author'), 'Jo'],
    ['a backup for a missing tag', '<h1>Lamp</h1>', from('opengraph', 'og:title', { fallbackSelectors: ['h2', 'h1'] }), 'Lamp'],
    ['a backup for missing JSON-LD', '<h1>Lamp</h1>', from('jsonld', 'name', { fallbackSelectors: ['h1'] }), 'Lamp'],
    ['a person in JSON-LD', jsonLd({ author: { '@type': 'Person', name: 'Jo' } }), from('jsonld', 'author'), 'Jo'],
    ['several people in JSON-LD', jsonLd({ author: [{ name: 'Jo' }, { name: 'Al' }] }), from('jsonld', 'author'), 'Jo, Al'],
    ['many values in JSON-LD', jsonLd({ tag: [{ name: 'a' }, 'b'] }), from('jsonld', 'tag', { multiple: true }), ['a', 'b']],
    ['a path across a JSON-LD list', jsonLd({ offers: [{ price: 4 }, { price: 5 }] }), from('jsonld', 'offers.price'), '4, 5'],
    ['a text list in JSON-LD', jsonLd({ body: ['One', 'Two'] }), from('jsonld', 'body', { transform: 'join_text', multiple: true }), 'One, Two'],
    [
      'the article before the site',
      jsonLd({ '@graph': [{ '@type': 'WebSite', name: 'Shop' }, { '@type': 'Article', name: 'Lamp' }] }),
      from('jsonld', 'name'),
      'Lamp',
    ],
    [
      'an author by reference',
      jsonLd([{ '@type': 'Article', author: { '@id': '#jo' } }, { '@type': 'Person', '@id': '#jo', name: 'Jo' }]),
      from('jsonld', 'author'),
      'Jo',
    ],
    [
      'the main entity of a page',
      jsonLd({ '@type': 'WebPage', name: 'Page', mainEntity: { '@type': 'Product', name: 'Lamp' } }),
      from('jsonld', 'name'),
      'Lamp',
    ],
    ['Next.js data', '<script id="__NEXT_DATA__">{"props":{"name":"Lamp"}}</script>', from('hydration', 'props.name'), 'Lamp'],
    ['Nuxt data', '<script id="__NUXT_DATA__">{"stock":3}</script>', from('hydration', 'stock'), 3],
    ['older Nuxt data', '<script>window.__NUXT__ = {"name":"Lamp"};</script>', from('hydration', 'name'), 'Lamp'],
    [
      'Inertia data',
      `<div data-page='{"props":{"team":[{"name":"Jo","title":"Chair"},{"name":"Al"}]}}'></div>`,
      from('hydration', 'props.team'),
      'Jo (Chair), Al',
    ],
    ['a named object in page data', '<script id="__NEXT_DATA__">{"by":{"full_name":"Jo"}}</script>', from('hydration', 'by'), 'Jo'],
    ['a written date', '<time>Jan 5, 2026</time>', field('time', { valueType: 'date', transform: 'date' }), '2026-01-05'],
    ['an exact date', '<time datetime="2026-01-05">5 days ago</time>', field('time', { valueType: 'date' }), '2026-01-05'],
    ['the date within a line', '<p>Number 7 - Founded on 5 January 2026</p>', field('p', { transform: 'date' }), '2026-01-05'],
    ['only the year a heading ends with', '<h2>Prize for Lamps 2026</h2>', field('h2', { transform: 'date' }), '2026'],
    ['a value without the label before it', '<p><b>Maker:</b> Jo</p>', field('p', {}), 'Jo'],
    [
      'a heading without its helpers',
      '<h1>Lamp<button>Copy</button><i class="title-copy-feedback">copied</i><i class="sr-only">(new)</i><i role="tooltip">A lamp</i></h1>',
      field('h1', {}),
      'Lamp',
    ],
    ['a heading that is a button', '<h1><button>Lamp</button> 3</h1>', field('h1', {}), 'Lamp 3'],
    ['a badge beside a title that is a button', '<h3><b>Sale</b> <button>Lamp</button></h3>', field('h3', {}), 'Sale Lamp'],
    ['a button word inside a sentence', '<p>Press <button>Save</button> to keep <button>Lamp</button>, 2 files <button aria-label="Share">+</button></p>', field('p', {}), 'Press Save to keep Lamp, 2 files'],
    ['a figure read aloud after its label', '<p>Rating <span class="sr-only">4.5 of 5</span></p>', field('p', {}), 'Rating 4.5 of 5'],
    ['a figure read aloud without the button beside it', '<p>Lamp <span class="sr-only">4.5 of 5</span><button>Copy</button><i role="tooltip">A lamp</i></p>', field('p', {}), 'Lamp 4.5 of 5'],
    ['what is read aloud beside what is drawn', '<b><i class="sr-only">5 dollars</i> <i aria-hidden="true">5 usd</i></b>', field('b', {}), '5 dollars 5 usd'],
    ['the price to pay beside a crossed-out one', '<p><del>$20</del> <i class="sr-only">was $20</i> <ins>$15</ins></p>', field('p', {}), '$15'],
    ['the price to pay without the label of the crossed-out one', '<p>RRP: <s>$20</s> $15</p>', field('p', {}), '$15'],
    ['the price to pay beside a label of its own', '<p><span>Price:</span> <s>20</s> 15</p>', field('p', {}), '15'],
    ['the price to pay beside a longer label of its own', '<p><b>Price per person:</b> <s>20</s> 15</p>', field('p', {}), '15'],
    ['the price to pay without a wrapper that names the old one', '<p><span>Was <s>$20</s></span> $15</p>', field('p', {}), '$15'],
    ['a wrapper that names the old price, read alone', '<p><span>Was <s>$20</s></span> $15</p>', field('span', {}), 'Was $20'],
    ['a crossed-out price in a wrapper without another price', '<p><span>Was <s>$20</s></span> Free</p>', field('p', {}), 'Was $20 Free'],
    ['words beside the price to pay', '<p><s>$20</s> From $15 <small>incl. VAT</small></p>', field('p', {}), 'From $15 incl. VAT'],
    ['a currency in letters beside the price to pay', '<p><s>29 kr</s> 25 kr inkl. moms</p>', field('p', {}), '25 kr inkl. moms'],
    ['a currency in letters on the price to pay and on the crossed-out one after it', '<p>15 USD <s>20 USD</s></p>', field('p', {}), '15 USD'],
    ['a crossed-out price within a sentence', '<p>Now $15 (was <s>$20</s>)</p>', field('p', {}), 'Now $15 (was $20)'],
    ['a crossed-out version in a title', '<p>Thing 7 <s>v1</s> v2</p>', field('p', {}), 'Thing 7 v1 v2'],
    ['a crossed-out price beside another text', '<p><s>$20</s> Sold out until 2027</p>', field('p', {}), '$20 Sold out until 2027'],
    ['text that is no date', '<time>Soon</time>', field('time', { valueType: 'date', transform: 'date' }), 'Soon'],
    ['an email link', '<a href="mailto:a@b.co?subject=x">Mail</a>', field('a', { attribute: 'href', valueType: 'email' }), 'a@b.co'],
    ['a link in a drawing', '<svg><a xlink:href="/x">X</a></svg>', field('a', { attribute: 'href', valueType: 'url' }), 'https://shop.example/x'],
    [
      'one language of a drawing',
      '<svg><switch><text systemLanguage="fr">Lampe</text><text systemLanguage="en-GB">Lamp</text><text>Other</text></switch></svg>',
      field('svg', {}),
      'Lamp',
    ],
    ['the first match with text', '<b></b><b>Lamp</b>', field('b', {}), 'Lamp'],
    [
      'short blocks of a text written without spaces',
      '<p>青い木の椅子です</p><p>丸い木の机ですよ</p>',
      field('p', { multiple: true, transform: 'join_text' }),
      '青い木の椅子です\n\n丸い木の机ですよ',
    ],
  ])('%s', (_, html, recipe, expected) => {
    const read = tool([recipe]);
    expect(extractToolData(html, read, PAGE).data).toEqual({ [recipe.name]: expected });
    expect(server.extractHtmlToolData(cheerio.load(html), read, PAGE).data).toEqual({ [recipe.name]: expected });
  });

  const group = (above: string, items: string) => `<main><section>${above}<ul>${items}</ul></section></main>`;
  const item = (name: string) => `<li class="item"><b>${name}</b></li>`;
  const named = [field('b', {}), field('group', { selector: '^ h2' })];

  it.each<[string, string, FieldRecipe[], unknown]>([
    ['the heading above each list', group('<h2>Lights</h2>', item('Lamp')) + group('<h2>Seats</h2>', item('Chair')), named, [
      { b: 'Lamp', group: 'Lights' },
      { b: 'Chair', group: 'Seats' },
    ]],
    ['a heading nested before the list', group('<div><h2>Lights</h2></div>', item('Lamp')), named, [{ b: 'Lamp', group: 'Lights' }]],
    ['a heading beside the item', `<main><h2>Lights</h2>${item('Lamp')}</main>`, named, [{ b: 'Lamp', group: 'Lights' }]],
    ['a heading further down', group('', `${item('Lamp')}<li><h2>Lights</h2></li>`), named, [{ b: 'Lamp', group: 'Lights' }]],
    ['no row that has only a heading', group('<h2>Lights</h2>', item('Lamp') + item('')), named, [{ b: 'Lamp', group: 'Lights' }]],
    ['text right after an item', `${item('Lamp')}<p>Bright</p>`, [field('b', {}), field('note', { selector: '+ p' })], [{ b: 'Lamp', note: 'Bright' }]],
    [
      'what stands beside an item',
      '<h2>Lights</h2><div class="row"><div class="item"><b>Lamp</b></div></div><section data-day="5 May"><div class="item"><b>Chair</b></div><p>Last one</p></section>',
      [
        field('b', {}),
        field('above', { strategy: 'nearby', selector: 'h2' }),
        field('day', { strategy: 'nearby', selector: '[data-day]', attribute: 'data-day' }),
        field('after', { strategy: 'nearby', selector: 'p' }),
      ],
      [{ b: 'Lamp', above: 'Lights' }, { b: 'Chair', above: 'Lights', day: '5 May', after: 'Last one' }],
    ],
    ['no item that only has things beside it', '<h2>Lights</h2><div class="item"></div>', [field('above', { strategy: 'nearby', selector: 'h2' }), field('b', {})], []],
    [
      'a picture and a title with one link once',
      '<div class="item"><a href="/x"></a></div><div class="item"><a href="/x"><b>Lamp</b></a></div>',
      [field('title', { selector: 'b' }), field('url', { selector: 'a', attribute: 'href', valueType: 'url' })],
      [{ title: 'Lamp', url: 'https://shop.example/x' }],
    ],
    ['repeated items once', item('Lamp') + item('Lamp') + item('Chair'), [field('b', {})], [{ b: 'Lamp' }, { b: 'Chair' }]],
    [
      'variants with one link, each that says something else',
      ['$4', '$6', '$4'].map((price) => `<div class="item"><a href="/x"><b>Lamp</b></a><i>${price}</i></div>`).join(''),
      [field('title', { selector: 'b' }), field('url', { selector: 'a', attribute: 'href', valueType: 'url' }), field('price', { selector: 'i' })],
      [
        { title: 'Lamp', url: 'https://shop.example/x', price: '$4' },
        { title: 'Lamp', url: 'https://shop.example/x', price: '$6' },
      ],
    ],
    [
      'one row for each date heading, and a featured copy not again',
      ['Featured', 'Monday, 3 March', 'Tuesday, 4 March']
        .map((day) => group(`<h2>${day}</h2>`, '<li class="item"><a href="/x"><b>Lamp</b></a></li>'))
        .join(''),
      [field('title', { selector: 'b' }), field('url', { selector: 'a', attribute: 'href', valueType: 'url' }), field('day', { selector: '^ h2' })],
      [
        { title: 'Lamp', url: 'https://shop.example/x', day: 'Monday, 3 March' },
        { title: 'Lamp', url: 'https://shop.example/x', day: 'Tuesday, 4 March' },
      ],
    ],
  ])('%s', (_, html, fields, expected) => {
    expect(extractToolData(html, list(fields), PAGE).data).toEqual(expected);
    expect(server.extractHtmlToolData(cheerio.load(html), list(fields), PAGE).data).toEqual(expected);
  });

  it.each<[string, string, unknown]>([
    [
      'a column that cells above reach into',
      '<tr><td rowspan="2">Lights</td><td><a href="/1">Lamp</a></td><td>$4</td></tr><tr><td><a href="/2">Bulb</a></td><td>$2</td></tr>',
      [
        { group: 'Lights', url: 'https://shop.example/1', price: '$4' },
        { group: 'Lights', url: 'https://shop.example/2', price: '$2' },
      ],
    ],
    [
      'a cell across two columns',
      '<tr><td colspan="2"><a href="/1">Lamp</a></td><td>$4</td></tr><tr><td>Seats</td><td hidden>x</td><td><a href="/2">Chair</a></td><td>$9</td></tr>',
      [
        { group: 'Lamp', url: 'https://shop.example/1', price: '$4' },
        { group: 'Seats', url: 'https://shop.example/2', price: '$9' },
      ],
    ],
    [
      'no heading, section or total of a table',
      '<tr><th>Group</th><th>Name</th><th>Price</th></tr><tr><td colspan="3">Home</td></tr><tr><td>Lights</td><td><a href="/1">Lamp</a></td><td>$4</td></tr><tr><td>Seats</td><td><a href="/2">Chair</a></td><td>$9</td></tr><tr><th colspan="2">Total</th><td>$13</td></tr>',
      [
        { group: 'Lights', url: 'https://shop.example/1', price: '$4' },
        { group: 'Seats', url: 'https://shop.example/2', price: '$9' },
      ],
    ],
    [
      'a wide row above every item under its first column only',
      '<tr><td colspan="3">Home</td></tr><tr><td>Lights</td><td><a href="/1">Lamp</a></td><td>$4</td></tr><tr><td colspan="3">Office</td></tr><tr><td>Seats</td><td><a href="/2">Chair</a></td><td>$9</td></tr>',
      [
        { group: 'Home' },
        { group: 'Lights', url: 'https://shop.example/1', price: '$4' },
        { group: 'Office' },
        { group: 'Seats', url: 'https://shop.example/2', price: '$9' },
      ],
    ],
    [
      'no heading row that ends in an empty cell, first or repeated',
      '<tr><th>Group</th><th>Name</th><td></td></tr><tr><td>Lights</td><td><a href="/1">Lamp</a></td><td>$4</td></tr><tr><th>Kind</th><th>Name</th><td>Cost</td></tr><tr><td>Seats</td><td><a href="/2">Chair</a></td><td>$9</td></tr>',
      [
        { group: 'Lights', url: 'https://shop.example/1', price: '$4' },
        { group: 'Seats', url: 'https://shop.example/2', price: '$9' },
      ],
    ],
  ])('%s', (_, rows, expected) => {
    const html = `<table><tbody>${rows}</tbody></table>`;
    const fields = [
      field('group', { selector: ':column(1)' }),
      field('url', { selector: ':column(2) a[href]', attribute: 'href', valueType: 'url' }),
      field('price', { selector: ':column(3)' }),
    ];
    const read = tool(fields, { kind: 'collection', containerSelector: 'tbody > tr' });
    expect(extractToolData(html, read, PAGE).data).toEqual(expected);
    expect(server.extractHtmlToolData(cheerio.load(html), read, PAGE).data).toEqual(expected);
  });

  it.each<[string, string, unknown]>([
    [
      'only so many columns of cells that reach over and down a table',
      `<tr>${Array.from({ length: 100 }, (_, n) => `<td colspan="1000" rowspan="0">${n}</td>`).join('')}</tr><tr><td>left</td></tr><tr><td>right</td></tr>`,
      [
        { first: '0', last: '0', next: '1' },
        { first: '0', last: '0', next: 'left' },
        { first: '0', last: '0', next: 'right' },
      ],
    ],
    [
      'no total of a table that ends in thousands of them',
      `<tr><td>Lamp</td></tr><tr><td>Chair</td><td>$9</td></tr>${'<tr><td>Total</td><td>$9</td></tr>'.repeat(12000)}`,
      [{ first: 'Lamp' }, { first: 'Chair' }],
    ],
  ])('%s', (_, rows, expected) => {
    const fields = [
      field('first', { selector: ':column(1)' }),
      field('last', { selector: ':column(300)' }),
      field('next', { selector: ':column(301)' }),
      field('beyond', { selector: ':column(1300)' }),
    ];
    const html = `<table><tbody>${rows}</tbody></table>`;
    const read = tool(fields, { kind: 'collection', containerSelector: 'tbody > tr' });
    expect(extractToolData(html, read, PAGE).data).toEqual(expected);
    expect(server.extractHtmlToolData(cheerio.load(html), read, PAGE).data).toEqual(expected);
  });

  it('everything published about a page', () => {
    const html = `${jsonLd({ '@type': 'Product', name: 'Lamp' })}<meta property="og:title" content="Lamp"><link rel="alternate" type="application/rss+xml" title="News" href="/feed">`;
    const read = tool([], { kind: 'structured' });
    const expected = {
      openGraph: { 'og:title': 'Lamp' },
      metaTags: {},
      jsonLd: [{ '@type': 'Product', name: 'Lamp' }],
      feeds: [{ title: 'News', type: 'application/rss+xml', href: 'https://shop.example/feed' }],
    };
    expect(extractToolData(html, read, PAGE).data).toEqual(expected);
    expect(server.extractHtmlToolData(cheerio.load(html), read, PAGE).data).toEqual(expected);
  });

  it('answers of a JSON API', () => {
    const row = { name: 'Lamp', tags: ['a', 'b'], maker: { name: 'Jo' }, sizes: [{ cm: 4 }, { cm: 5 }], none: [] };
    const fields = [
      field('name', {}),
      field('tags', { multiple: true }),
      field('tag', { selector: 'tags' }),
      field('maker', {}),
      field('sizes', { selector: 'sizes.cm', multiple: true }),
      field('size', { selector: 'sizes[1].cm' }),
      field('none', { multiple: true }),
    ];
    const read = tool(fields, { kind: 'collection', sourceMode: 'json_api', itemsJsonPath: '$.data.rows' });
    const answer = { data: { rows: [row, row] } };
    const expected = [{ name: 'Lamp', tags: ['a', 'b'], tag: 'a', sizes: [4, 5], size: 5 }];
    expect(extractJsonToolData(answer, read, PAGE).data).toEqual(expected);
    expect(server.extractJsonToolData(answer, read, PAGE).data).toEqual(expected);
  });
});

describe('An exported server repairs tools as the app does', () => {
  const lost = (name: string, valueType: FieldRecipe['valueType'], sampleValues: string[], rest: Partial<FieldRecipe> = {}) =>
    field(name, {
      selector: `.old-${name}`,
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
        sampleValues,
      },
      ...rest,
    });
  const title = lost('title', 'text', ['Desk lamp', 'Floor lamp']);
  const price = lost('price', 'price', ['$10.00', '$20.00']);
  const detail = tool([title, price]);
  const products = (rest: Partial<ToolSpec> = {}) =>
    tool([title, price], { kind: 'collection', containerSelector: '.old', ...rest });
  const api = (rest: Partial<ToolSpec> = {}) => products({ sourceMode: 'json_api', itemsJsonPath: 'old', ...rest });

  const names = ['Desk lamp', 'Floor lamp', 'Wall lamp', 'Night lamp'];
  const rows = names.map((name, index) => ({ title: name, price: `$${index + 1}0.00` }));
  const page = (body: string) => `<html><body><main>${body}</main></body></html>`;
  const cards = (items = rows) =>
    page(
      items
        .map((row) => `<div class="card_x9K2p"><h3 class="title_a1B2c">${row.title}</h3><span>${row.price}</span></div>`)
        .join(''),
    );
  const published = jsonLd({ '@type': 'Product', name: 'Desk lamp', offers: { price: '$10.00' } });

  async function runBoth(
    recipe: ToolSpec,
    body: string,
    { params = {}, rest = {}, finalUrl = PAGE }: { params?: Record<string, unknown>; rest?: Partial<SiteBlueprint>; finalUrl?: string } = {},
  ) {
    const site = siteWith([recipe], { useHeadless: false, ...rest });
    const type = recipe.sourceMode === 'json_api' ? 'application/json' : 'text/html';
    const inApp = await executeTool({
      blueprint: site,
      toolName: recipe.name,
      params,
      fetchOptions: {
        maxRetries: 0,
        lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
        fetchImpl: async (input) =>
          String(input) === finalUrl
            ? new Response(body, { headers: { 'content-type': type } })
            : new Response(null, { status: 302, headers: { location: finalUrl } }),
      },
    });
    const copy = loadExport(site, async () => ({ ok: true, statusCode: 200, url: finalUrl, body }));
    const inExport = await copy.executeTool(0, params);
    const event = inApp.healed ? inApp.healEvent : undefined;
    return {
      app: {
        ok: inApp.ok,
        tier: event?.winningTier,
        diffs: event?.diffs.map(({ toolName: _, ...diff }) => diff),
        data: inApp.data,
      },
      exported: { ok: inExport.ok, tier: inExport.healTier, diffs: inExport.diffs, data: inExport.data },
      saved: copy.blueprint.tools[0] as ToolSpec,
    };
  }

  it('repairs a short list in a script written without spaces', async () => {
    const short = ['椅子', '木机', '鉄鍋', '白皿'].map((name, index) => ({ title: name, price: `$${index + 1}.00` }));
    const recipe = products();
    recipe.fields = [lost('title', 'text', ['椅子', '木机']), lost('price', 'price', ['$1.00', '$2.00'])];
    const body = cards(short);
    const { app, exported } = await runBoth(recipe, body);

    expect(app).toMatchObject({ ok: true, data: short });
    expect(exported).toEqual(app);
  });

  it.each([
    ['without headings', ''],
    ['with headings', '<tr><th>Place</th><th>Title</th><th>Price</th></tr>'],
  ])('after cards became a table with details in a second row, %s', async (_, head) => {
    const body = rows.map(
      (row, index) =>
        `<tr><td rowspan="2">${index + 1}.</td><td><a href="/${index}">${row.title}</a></td><td>${row.price}</td></tr><tr><td>In stock</td><td>Free delivery</td></tr>`,
    );
    const { app, exported } = await runBoth(products(), page(`<table><tbody>${head}${body.join('')}</tbody></table>`));

    expect(app).toMatchObject({ ok: true, tier: 2, data: expect.arrayContaining(rows.map((row) => expect.objectContaining(row))) });
    expect(exported).toEqual(app);
  });

  const [boots] = LAB_PRODUCTS;
  const shopFields = [
    lost('title', 'text', LAB_PRODUCTS.map((product) => product.title)),
    lost('price', 'price', LAB_PRODUCTS.map((product) => product.priceText)),
  ];

  it.each<[string, ToolSpec, string, number, unknown]>([
    ['with JSON-LD', detail, published, 1, rows[0]],
    [
      'with a page tag',
      tool([title, { ...price, fallbackSelectors: ['i'] }]),
      '<meta property="og:title" content="Desk lamp"><i>$10.00</i>',
      1,
      rows[0],
    ],
    [
      'with backup selectors',
      products({
        containerFallbackSelectors: ['.gone', 'div'],
        fields: [
          { ...title, fallbackSelectors: ['h3'] },
          { ...price, fallbackSelectors: ['h3', 'span'] },
        ],
      }),
      cards(),
      1,
      rows,
    ],
    ['after new class names', products(), cards(), 2, rows],
    [
      'after cards became a table',
      products({ fields: shopFields }),
      renderShopListHtml('v3', LAB_PRODUCTS),
      2,
      LAB_PRODUCTS.map((product) => ({ title: product.title, price: product.priceText })),
    ],
    [
      'after cards became a table with row headings',
      products(),
      page(
        `<table><thead><tr><th rowspan="2">Title</th><th colspan="2">Cost</th></tr><tr><th>Price</th><th>Tax</th></tr></thead><tbody>${rows
          .map((row, index) => `<tr><th>${row.title}</th><td>${row.price}</td><td>${index} percent</td></tr>`)
          .join('')}</tbody></table>`,
      ),
      2,
      rows,
    ],
    [
      'after cards became a table whose heading row ends in a plain cell',
      products(),
      page(
        `<table><tbody><tr><th>Title</th><th>Price</th><td>Order</td></tr>${rows
          .map((row, index) => `<tr><td>${row.title}</td><td>${row.price}</td><td>${index} left</td></tr>`)
          .join('')}</tbody></table>`,
      ),
      2,
      rows,
    ],
    [
      'after cards became a table with cells that span rows',
      products(),
      page(
        `<table><thead><tr><th>Room</th><th>Title</th><th>Price</th></tr></thead><tbody>${rows
          .map((row, index) => `<tr>${index % 2 ? '' : `<td rowspan="2">Room ${index}</td>`}<td>${row.title}</td><td>${row.price}</td></tr>`)
          .join('')}</tbody></table>`,
      ),
      2,
      rows,
    ],
    ['on a single page', detail, page('<h1 class="title">Desk lamp</h1><p class="price">$10.00</p><p>Free delivery</p>'), 2, rows[0]],
    [
      'on a practice product page',
      tool([shopFields[0], lost('sku', 'text', [boots.id])]),
      renderShopDetailHtml('v2', boots),
      1,
      { title: boots.title, sku: boots.id },
    ],
    [
      'after the rows of a JSON API moved',
      api({
        containerFallbackSelectors: ['page.rows'],
        fields: [title, price].map((entry) => ({ ...entry, fallbackSelectors: [entry.name] })),
      }),
      JSON.stringify({ page: { rows } }),
      1,
      rows,
    ],
    [
      'after the keys of a JSON API changed',
      api(),
      JSON.stringify({ shop: { stock: rows.map((row) => ({ info: { headline: row.title }, cost: row.price })) } }),
      2,
      rows,
    ],
  ])('%s', async (_, recipe, body, tier, data) => {
    const { app, exported, saved } = await runBoth(recipe, body);
    expect(app).toMatchObject({ ok: true, tier, data });
    expect(exported).toEqual(app);
    expect(saved.fields[0].selector).not.toBe(recipe.fields[0].selector);
  });

  it.each<[string, ToolSpec, string, Parameters<typeof runBoth>[2]]>([
    ['during maintenance', products(), `${cards()}<p>The shop is under maintenance</p>`, {}],
    ['during maintenance of a JSON API', api(), JSON.stringify({ maintenance: true, rows }), {}],
    ['on a page that asks for a password', detail, `${published}<input type="password">`, {}],
    ['after a redirect to a login', detail, published, { finalUrl: 'https://shop.example/login' }],
    ['when most items are gone', products({ baselineSampleCount: 40 }), cards(), {}],
    ['when every row has the same text', products(), cards(rows.map((row) => ({ ...row, title: 'Desk lamp' }))), {}],
    ['when repairs are off', products(), cards(), { rest: { healPolicy: 'off' } }],
    ['when repairs need approval', products(), cards(), { rest: { healPolicy: 'propose' } }],
  ])('not %s', async (_, recipe, body, options) => {
    const { app, exported, saved } = await runBoth(recipe, body, options);
    expect(app).toMatchObject({ ok: false, tier: undefined });
    expect(exported).toMatchObject({ ok: false, tier: undefined });
    expect(saved).toEqual(recipe);
  });

  it.each<[string, ToolSpec, string]>([
    ['page', products({ kind: 'search' }), cards()],
    ['JSON API', api(), JSON.stringify({ old: [], suggestions: rows })],
  ])('not after a search without matches on a %s', async (_, recipe, body) => {
    const { app, exported, saved } = await runBoth(recipe, body, { params: { query: 'sofa' } });
    expect(app).toEqual({ ok: true, tier: undefined, diffs: undefined, data: [] });
    expect(exported).toEqual(app);
    expect(saved).toEqual(recipe);
  });
});

describe('An exported server names a quiet change as the app does', () => {
  const names = ['Oak Lamp', 'Pine Desk', 'Wool Rug', 'Clay Pot', 'Cork Mat', 'Iron Hook', 'Jute Bag', 'Felt Hat'];
  const shown = (titleOf = (name: string) => name) =>
    names.map((name) => `<div class="item"><h3>${titleOf(name)}</h3><p>${name.length}</p></div>`);
  const title = field('h3', {
    required: true,
    fingerprint: { ...field('h3', {}).fingerprint, sampleValues: names.slice(0, 5) },
  });
  const recipe = { ...list([title]), baselineSampleCount: 8 };

  it.each<[string, string[], string | undefined]>([
    ['not on the page of every day', shown(), undefined],
    ['not for three items today', shown().slice(0, 3), undefined],
    [
      'not for three items today beside adverts',
      [...shown().slice(0, 3), ...['A', 'B', 'C'].map((name) => `<div class="promo"><h3>${name}</h3><p>1</p></div>`)],
      undefined,
    ],
    ['one text for every item', shown(() => 'Shop now'), 'This may be wrong: "h3" is "Shop now" for every item, but used to differ'],
  ])('%s', async (_, cards, warning) => {
    const site = siteWith([recipe], { healPolicy: 'off' });
    const body = `<main><h1>Shop</h1><div class="grid">${cards.join('')}</div><p>${'Open every day. '.repeat(6)}</p></main>`;
    const app = await executeTool({
      blueprint: site,
      toolName: 'read',
      fetchOptions: {
        maxRetries: 0,
        lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
        fetchImpl: async () => new Response(body, { headers: { 'content-type': 'text/html' } }),
      },
    });
    const exported = await loadExport(site, async () => ({ ok: true, statusCode: 200, url: PAGE, body })).executeTool(0);
    expect(app).toMatchObject({ ok: true, healed: false });
    expect(app.warning).toBe(warning);
    expect(exported).toMatchObject({ ok: true, healed: false, data: app.data });
    expect(exported.warning).toBe(warning);
    expect({ ...exported.trust, readAt: app.trust!.readAt }).toEqual(app.trust);
    expect(exported.trust.readAt).toMatch(/^\d{4}-\d\d-\d\dT/);
  });
});

describe('An exported server cannot ask the user', () => {
  it('so it leaves out tools that change the site and says which', () => {
    const exportOf = (tools: ToolSpec[]) => {
      const { files } = buildPortableExportBundle(siteWith(tools));
      const contentOf = (name: string) => files.find(({ path }) => path === name)!.content;
      const { tools: kept } = JSON.parse(contentOf('blueprint.json')) as SiteBlueprint;
      return { kept: kept.map(({ name }) => name), readme: contentOf('README.md') };
    };
    const reading = [tool([]), tool([], { name: 'show_more', kind: 'action', effect: 'reads' })];
    const { kept, readme } = exportOf([
      tool([], { name: 'place_order', kind: 'action' }),
      ...reading,
      tool([], { name: 'save_note', effect: 'changes' }),
    ]);
    expect(kept).toEqual(['read', 'show_more']);
    const [before, leftOut] = readme.split('## Left Out');
    expect(before).not.toMatch(/place_order|save_note/);
    expect(leftOut.split('## ')[0].match(/`\w+`/g)).toEqual(['`place_order`', '`save_note`']);
    expect(exportOf(reading).readme).not.toContain('Left Out');
  });

  it('so it also leaves out the captured request a left-out tool was made from', () => {
    const api = (method: string, requestBody?: string) =>
      ({ url: `${PAGE}/orders`, method, statusCode: 200, contentType: 'application/json', requestBody });
    const orders = (method: 'GET' | 'POST', rest: Partial<ToolSpec>) =>
      tool([], { urlTemplate: `${PAGE}/orders`, method, sourceMode: 'json_api', ...rest });
    const { blueprint } = loadExport(
      siteWith([orders('GET', { name: 'orders' }), orders('POST', { name: 'place_order', effect: 'changes' })], {
        capturedApis: [api('POST', '{"note":"private"}'), api('GET')],
      }),
    );
    expect(blueprint.capturedApis).toEqual([api('GET')]);
  });

  it('so it reads an item only by its address when it cannot look it up', async () => {
    const param = (name: string, place: 'filter' | 'url') =>
      ({ name, type: 'string', description: '', required: false, in: place }) as const;
    const names = tool([field('h1', {})], { name: 'names', kind: 'collection', effect: 'changes' });
    const item = tool([field('h1', {})], {
      sourceCollectionTool: 'names',
      params: [param('query', 'filter'), param('url', 'url')],
    });
    const safeFetch = vi.fn(async () => ({ ok: true, statusCode: 200, url: `${PAGE}/2`, body: '<h1>Lamp</h1>' }));
    const { executeTool: run } = loadExport(siteWith([names, item]), safeFetch);
    await expect(run(0, { query: 'Lamp' })).rejects.toThrow('Pass its address as "url"');
    expect(safeFetch).not.toHaveBeenCalled();
    expect(await run(0, { query: 'Lamp', url: `${PAGE}/2` })).toMatchObject({ ok: true, data: { h1: 'Lamp' } });
  });
});

describe('An exported server refuses inputs as the app does', () => {
  const OPENS_ACTION = 'This address performs an action, so it was not opened';
  const CHANGES_DATA = 'This value looks like it changes data, so nothing was called';
  const param = (name: string, place: 'path' | 'query' | 'url', defaultValue?: string) =>
    ({ name, type: 'string', description: '', required: false, in: place, defaultValue }) as const;
  const page = (slug = 'a', address = '/account/{slug}') =>
    tool([field('h1', {})], {
      urlTemplate: `https://shop.example${address}`,
      params: [param('slug', 'path', slug), param('q', 'query'), param('action', 'query')],
    });
  const byAddress = tool([field('h1', {})], { params: [param('url', 'url')] });
  const api = (slug = 'a', action?: string) =>
    tool([field('h1', {})], {
      urlTemplate: 'https://shop.example/api/{slug}.json',
      sourceMode: 'json_api',
      params: [param('slug', 'path', slug), param('q', 'query'), param('action', 'query', action)],
    });

  async function answers(recipe: ToolSpec, params: Record<string, unknown>) {
    const site = siteWith([recipe], { useHeadless: false });
    const isJson = recipe.sourceMode === 'json_api';
    const body = isJson ? '{"h1":"Lamp"}' : '<h1>Lamp</h1>';
    const fetchImpl = vi.fn(
      async () => new Response(body, { headers: { 'content-type': isJson ? 'application/json' : 'text/html' } }),
    );
    const safeFetch = vi.fn(async () => ({ ok: true, statusCode: 200, url: PAGE, body }));
    const inApp = executeTool({
      blueprint: site,
      toolName: recipe.name,
      params,
      fetchOptions: { maxRetries: 0, lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }], fetchImpl },
    });
    const inExport = loadExport(site, safeFetch).executeTool(0, params);
    const [app, exported] = await Promise.all(
      [inApp, inExport].map((run) => run.then(({ ok }: { ok: boolean }) => ok, ({ message }: Error) => message)),
    );
    return { app, exported, opened: [fetchImpl.mock.calls.length, safeFetch.mock.calls.length] };
  }

  it.each<[string, ToolSpec, Record<string, unknown>, string]>([
    ...['logout', 'Delete', 'logout.php', 'delete/5', 'sign-out', 'log%6Fut', 'buy', 'logoff', 'Kündigen', 'déconnexion'].map(
      (slug): [string, ToolSpec, Record<string, unknown>, string] => [`a page /account/${slug}`, page(), { slug }, OPENS_ACTION],
    ),
    ...['delete', 'logout', 'clear_cart', 'resetall'].map(
      (action): [string, ToolSpec, Record<string, unknown>, string] => [`a page with ?action=${action}`, page(), { action }, OPENS_ACTION],
    ),
    ...['/logout', '/item/%64elete', '/x/logout.php?a=1', '/#/logout', '/item?action=delete&id=5'].map(
      (address): [string, ToolSpec, Record<string, unknown>, string] => [
        `the address ${address}`,
        byAddress,
        { url: `https://shop.example${address}` },
        OPENS_ACTION,
      ],
    ),
    ['a JSON API /delete', api(), { slug: 'delete' }, CHANGES_DATA],
    ['a JSON API /delete/5', api(), { slug: 'delete/5' }, CHANGES_DATA],
    ['a JSON API with ?action=delete', api(), { action: 'delete' }, CHANGES_DATA],
    ['another number for an action', api('a', '1'), { action: '2' }, CHANGES_DATA],
    ['a GraphQL mutation', api(), { q: 'mutation { a }' }, CHANGES_DATA],
  ])('%s', async (_, recipe, params, message) => {
    expect(await answers(recipe, params)).toEqual({ app: message, exported: message, opened: [0, 0] });
  });

  it.each<[string, ToolSpec, Record<string, unknown>]>([
    ['a word inside a longer name', page(), { slug: 'vote-2026-results' }],
    ['a word the tree does not skip', page(), { slug: 'archive' }],
    ['a word with an object', page(), { slug: 'cancel-order' }],
    ['a search for such a word', page(), { q: 'delete' }],
    ['a reading action', page(), { action: 'get_import' }],
    ['a word that only looks joined', page(), { action: 'preset' }],
    ['a past form', page(), { action: 'created' }],
    ['a tool whose address has the word', page('a', '/register/{slug}'), { slug: 'b' }],
    ['a tool whose default is the word', page('logout'), {}],
    ['an address with the word in a search', byAddress, { url: 'https://shop.example/item/5?q=delete' }],
    ['a JSON API whose default is such a word', api('delete'), { slug: 'remove' }],
    ['a search of a JSON API', api(), { q: 'mutation' }],
  ])('but not %s', async (_, recipe, params) => {
    expect(await answers(recipe, params)).toEqual({ app: true, exported: true, opened: [1, 1] });
  });
});

describe('An exported server doubts an empty filtered search as the app does', () => {
  it.each([
    ['no item could be read from the page', '<div class="g-tile"><h3>Oak Lamp</h3></div>', false, 'low'],
    ['the page gave items and none match', '<div class="item"><h3>Red Chair</h3></div>', true, 'high'],
  ])('%s', async (_, cards, ok, certainty) => {
    const site = siteWith([
      tool([field('h3', { required: true })], {
        kind: 'search',
        containerSelector: '.item',
        params: [{ name: 'query', type: 'string', description: '', required: false, in: 'filter' }],
      }),
    ]);
    const body = `<main><h1>Shop</h1><p>${'Open every day. '.repeat(20)}</p>${cards}</main>`;
    const app = await executeTool({
      blueprint: site,
      toolName: 'read',
      params: { query: 'lamp' },
      fetchOptions: {
        maxRetries: 0,
        lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
        fetchImpl: async () => new Response(body, { headers: { 'content-type': 'text/html' } }),
      },
    });
    const exported = await loadExport(site, async () => ({ ok: true, statusCode: 200, url: PAGE, body })).executeTool(0, {
      query: 'lamp',
    });
    expect(app).toMatchObject({ ok, data: [], trust: { certainty } });
    expect(exported).toMatchObject({ ok, data: [] });
    expect({ ...exported.trust, readAt: app.trust!.readAt }).toEqual(app.trust);
  });

  it('items moved in the answer of a data address', async () => {
    const site = siteWith([
      tool([field('h3', { required: true })], {
        kind: 'collection',
        sourceMode: 'json_api',
        itemsJsonPath: '$.items',
        params: [{ name: 'query', type: 'string', description: '', required: false, in: 'filter' }],
      }),
    ]);
    const body = '{"records":[{"h3":"Oak Lamp"}]}';
    const app = await executeTool({
      blueprint: site,
      toolName: 'read',
      params: { query: 'lamp' },
      fetchOptions: {
        maxRetries: 0,
        lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
        fetchImpl: async () => new Response(body, { headers: { 'content-type': 'application/json' } }),
      },
    });
    const exported = await loadExport(site, async () => ({ ok: true, statusCode: 200, url: PAGE, body })).executeTool(0, {
      query: 'lamp',
    });
    const healed = { ok: true, healed: true, data: [{ h3: 'Oak Lamp' }] };
    expect(app).toMatchObject({ ...healed, trust: { certainty: 'medium' } });
    expect(exported).toMatchObject(healed);
    expect({ ...exported.trust, readAt: app.trust!.readAt }).toEqual(app.trust);
  });
});

describe('An exported server says that it read only the first page', () => {
  it.each<[string, Partial<ToolSpec>, string]>([
    ['with a next page link', { paginationSelector: 'a.next' }, ITEMS_PAGE],
    [
      'with a paged JSON API',
      { sourceMode: 'json_api', itemsJsonPath: 'rows', jsonPagination: { mode: 'page', paramName: 'page' } },
      '{"rows":[{"h3":"Lamp"}]}',
    ],
  ])('%s', async (_, rest, body) => {
    const recipe = { ...list([field('h3', { required: true, jsonPath: 'h3' })]), ...rest };
    const copy = loadExport(siteWith([recipe]), async () => ({ ok: true, statusCode: 200, url: PAGE, body }));
    expect((await copy.executeTool(0, { maxPages: 3 })).trust).toMatchObject({
      certainty: 'medium',
      reasons: ['Only the first page was read, because an exported server does not read further pages.'],
    });
    expect((await copy.executeTool(0)).trust.certainty).toBe('high');
  });

  it('when nothing on it matches', async () => {
    const recipe: ToolSpec = {
      ...list([field('h3', { required: true })]),
      kind: 'search',
      paginationSelector: 'a.next',
      params: [{ name: 'query', type: 'string', description: '', required: false, in: 'filter' }],
    };
    const copy = loadExport(siteWith([recipe]), async () => ({ ok: true, statusCode: 200, url: PAGE, body: ITEMS_PAGE }));
    expect(await copy.executeTool(0, { query: 'willow' })).toMatchObject({
      ok: true,
      itemCount: 0,
      trust: { certainty: 'medium', reasons: ['Only the first page was read, because an exported server does not read further pages.'] },
    });
  });
});
