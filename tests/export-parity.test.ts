import * as cheerio from 'cheerio';
import { describe, expect, it } from 'vitest';
import { buildPortableExportBundle } from '../src/server/export/portableExporter.js';
import { extractJsonToolData, extractToolData } from '../src/server/healing/contractValidator.js';
import type { FieldRecipe, SiteBlueprint, ToolSpec } from '../src/shared/types.js';

const PAGE = 'https://shop.example/lamps';
const NOW = '2026-12-31T12:00:00.000Z';

function loadExport() {
  const site: SiteBlueprint = {
    id: 'site_1',
    slug: 'shop',
    name: 'Shop',
    url: PAGE,
    origin: 'https://shop.example',
    description: '',
    status: 'healthy',
    version: 1,
    tools: [],
    createdAt: NOW,
    updatedAt: NOW,
  };
  const { content } = buildPortableExportBundle(site).files.find(({ path }) => path === 'server.mjs')!;
  const source = content.slice(content.indexOf('const PRICE_RE'), content.indexOf('function computeDiffs('));
  return new Function('cheerio', `${source} return { extractHtmlToolData, extractJsonToolData };`)(cheerio);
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
const list = (fields: FieldRecipe[]) => tool(fields, { kind: 'collection', containerSelector: '.item' });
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
    ['repeated items once', item('Lamp') + item('Lamp') + item('Chair'), [field('b', {})], [{ b: 'Lamp' }, { b: 'Chair' }]],
  ])('%s', (_, html, fields, expected) => {
    expect(extractToolData(html, list(fields), PAGE).data).toEqual(expected);
    expect(server.extractHtmlToolData(cheerio.load(html), list(fields), PAGE).data).toEqual(expected);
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
