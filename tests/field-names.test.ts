import * as cheerio from 'cheerio';
import type { Element } from 'domhandler';
import { describe, expect, it } from 'vitest';
import { analyzeDomForTools, buildDetailTool } from '../src/server/discovery/domAnalyzer.js';
import { discoverSite } from '../src/server/discovery/discoverSite.js';
import { extractStructuredData } from '../src/server/discovery/structuredExtractor.js';
import { toSingularEntity } from '../src/server/discovery/wordForms.js';
import { extractListFields, extractTableFields } from '../src/server/discovery/domFieldExtractor.js';
import { extractToolData } from '../src/server/healing/contractValidator.js';
import type { ToolSpec } from '../src/shared/types.js';

const PAGE = 'https://shop.example/things';
const WORDS = ['serde', 'tokio', 'rand', 'clap', 'hyper', 'regex', 'quote', 'bytes'];

type Item = Record<string, unknown>;
type Row = (n: number, word: string) => string;

const page = (body: string) => `<!doctype html><html><head><title>Things</title></head><body><main>${body}</main></body></html>`;
const rowsOf = (row: Row) => WORDS.map((word, i) => row(i + 1, word)).join('');

const toolWith = (fields: ToolSpec['fields'], containerSelector: string): ToolSpec => ({
  id: 'tool',
  name: 'list_items',
  description: 'items',
  kind: 'collection',
  method: 'GET',
  urlTemplate: PAGE,
  containerSelector,
  minItems: 1,
  params: [],
  fields,
});

function secondOf(row: Row): Item {
  const html = page(`<ul>${rowsOf((n, word) => `<li>${row(n, word)}</li>`)}</ul>`);
  const $ = cheerio.load(html);
  const fields = extractListFields($, $('li').toArray() as Element[]);
  return extractToolData(html, toolWith(fields, 'li'), PAGE, {}).items[1];
}

const titled = (n: number, word: string) => `<h3><a href="/p/${n}">Thing ${word}</a></h3>`;
const withPart = (part: Row) => {
  const { title, url, ...rest } = secondOf((n, word) => titled(n, word) + part(n, word));
  expect([title, url]).toEqual(['Thing tokio', 'https://shop.example/p/2']);
  return rest;
};

describe('the name of a field', () => {
  it.each<[string, Row, Item]>([
    ['a label before it', (n) => `<div><span>Heating:</span> <span>Type ${n} boiler</span></div>`, { heating: 'Type 2 boiler' }],
    ['the term of its definition, whole', (n) => `<dl><dt>Living area</dt><dd>${n}0 sqm</dd></dl>`, { living_area: '20 sqm' }],
    ['a label at its start', (n) => `<div class="downloads"><span class="svelte-a8b9c"><b>All-Time:</b> ${n}23,456</span></div>`, { all_time: '223,456' }],
    ['a label under a number', (n) => `<div><div><span>${n}34</span></div><div class="score-label">likes</div></div>`, { likes: '234' }],
    ['its title attribute', (n) => `<div class="x1"><span title="Last updated">${n} days ago</span></div>`, { last_updated: '2 days ago' }],
    ['its aria-label', (n) => `<div class="tabular-nums" aria-label="Total downloads">${n}45 222</div>`, { total_downloads: '245 222' }],
    ['an aria-label that repeats the number', (n) => `<a href="/c/${n}" aria-label="${n}5 comments">${n}5</a>`, { comments: '25' }],
    ['the icon beside a number', (n) => `<a href="/s/${n}"><svg aria-label="star"></svg> ${n},${n}01</a>`, { star: '2,201' }],
    ['its itemprop', (n) => `<span class="q" itemprop="jobLocation">Town ${n}</span>`, { job_location: 'Town 2' }],
    ['the last word of its test id', (n, word) => `<a data-testid="created-at-author" href="/u/${n}">${word}</a>`, { author: 'tokio' }],
    ['its test id as a whole', (n) => `<span data-testid="team-size">${n} people here</span>`, { team_size: '2 people here' }],
    ['"by" in the text before it', (n, word) => `<p>opened by <a href="/u/${n}">${word}</a></p>`, { author: 'tokio' }],
    ['"Sold by" in the text before it', (n, word) => `<p>Sold by <a href="/s/${n}">${word}</a></p>`, { sold_by: 'tokio' }],
    ['its class when the first label names only a piece of it', (n) => `<p class="price"><del><span class="sr-only">Original price was:</span> $${n}5</del> <ins>$${n}2</ins></p>`, { price: 'Original price was: $25 $22' }],
    ['a class that ends in capitals', (n) => `<span class="productSKU">AB-${n}2</span>`, { sku: 'AB-22' }],
    ['a short class that ends in capitals', (n) => `<span class="bidUSD">${n}2 left</span>`, { price: '22 left' }],
    ['the field word in a framework class', (n) => `<span class="css-k3x9ab-Price">${n}2 left</span>`, { price: '22 left' }],
    ['its class when the label only says it is the one to pay', (n) => `<div class="price"><span>You pay:</span> $${n}.50</div>`, { price: '$2.50' }],
    ['a label that is the pay of a job', (n) => `<p><span>Pay:</span> <span>${n}0 an hour</span></p>`, { pay: '20 an hour' }],
    ['the field word in an Elementor class', (_, word) => `<span class="elementor-post-author">${word} jones</span>`, { author: 'tokio jones' }],
    ['the field word in a Material UI class', (n) => `<span class="MuiRating-root">${n}.5</span>`, { rating: '2.5' }],
    ['"by" in its class', (_, word) => `<span class="created-by">${word} jones</span>`, { author: 'tokio jones' }],
    ['a score read aloud', (n) => `<span class="rating" aria-label="${n}.5 out of 5 stars">${n}.5</span>`, { rating: '2.5' }],
    ['a score in its title', (n) => `<span class="rating" title="${n}.5 out of 5 stars">${n}.5</span>`, { rating: '2.5' }],
    ['a rating that says "Rated"', (n) => `<div class="rating" aria-label="Rated ${n}.5 out of 5">${n}.5</div>`, { rating: '2.5' }],
    ['a score on the element around it', (n) => `<div aria-label="${n}.3 out of 5 stars"><span class="rating-value">${n}.3</span></div>`, { rating: '2.3' }],
    ['a star count read aloud', (n) => `<span class="star-rating" aria-label="${n}.5 stars">${n}.5</span>`, { rating: '2.5' }],
    ['a unit beside a number', (n) => `<span>${[3, 1, 4, 2, 5, 3, 6, 2][n - 1]}</span> <abbr>bds</abbr> <span>${[3, 1, 4, 2, 5, 3, 6, 2][n - 1]},200</span> <abbr>sqft</abbr>`, { bds: '1', sqft: '1,200' }],
    ['a unit from its class', (n) => `<span class="sqft">${n}0 m2</span>`, { sqft: '20 m2' }],
    ['a short unit from its class', (n) => `<span class="mpg">${n}0 mpg</span>`, { mpg: '20 mpg' }],
    ['its class, not the currency after it', (n) => `<span class="product-price">${n}49.99</span><small>EUR</small>`, { price: '249.99' }],
    ['a currency after a number', (n) => `<span>${n}49</span> <small>EUR</small>`, { price: '249' }],
    ['a currency sign after a number', (n) => `<span>${n}49</span> <i>\u20ac</i>`, { price: '249' }],
    ['its class, not the link after it', (n) => `<div class="price">${n}49.00</div><a href="/o/${n}">Order</a>`, { price: '249.00' }],
    ['its class, not a link to the basket', (n) => `<span class="price">${n}49.00</span> <a href="/cart/${n}">Basket</a>`, { price: '249.00' }],
    ['its class, not the button after it', (n) => `<span class="likes">${n}49</span> <button>Reply</button>`, { likes: '249' }],
    ['its class, not the word after it', (n) => `<span class="rating">${n}.5</span> <span>stars</span>`, { rating: '2.5' }],
    ['its class, not the currency of a salary', (n) => `<span class="salary">${n}49,000</span> <span>USD</span>`, { salary: '249,000' }],
    ['its class, not a Bootstrap badge before a price', (n) => `<span class="label label-success">New</span> <span class="price">$${n}49.00</span>`, { price: '$249.00' }],
    ['its class, not a Bootstrap badge before a text', (n, word) => `<span class="label label-info">In stock</span><p class="description">${word} is a lamp made by hand in ${n} small workshops since the old days.</p>`, { description: 'tokio is a lamp made by hand in 2 small workshops since the old days.' }],
    ['its class, not a plain label class before it', (n) => `<span class="label">New</span><span class="version">v${n}49.1</span>`, { version: 'v249.1' }],
    ['a label class before a value without a class of its own', (n) => `<span class="field-label">Mileage</span><span>${n}49 beta</span>`, { mileage: '249 beta' }],
    [
      'label classes under figures whose classes share their first words',
      (n) =>
        ['likes', 'points', 'downloads']
          .map((label, i) => `<div><div class="packages-score-value -has-value"><span class="packages-score-value-number">${n}${i}0</span></div><div class="packages-score-label">${label}</div></div>`)
          .join(''),
      { likes: '200', points: '210', downloads: '220' },
    ],
    ['a label class that shares its first word with the class of the number', (n) => `<div class="stat-number">${n}49</div><div class="stat-label">Forks</div>`, { forks: '249' }],
    ['a label class that shares its first word with the class of the text', (_, word) => `<span class="spec-label">Fuel</span><span class="spec-value">${word} diesel</span>`, { fuel: 'tokio diesel' }],
  ])('comes from %s', (_, part, rest) => {
    expect(withPart(part)).toMatchObject(rest);
  });

  it.each<[string, Row]>([
    ['a utility class', (n) => `<span class="shrink-0 tabular-nums">${n}.0.${n} beta</span>`],
    ['a framework class', (n) => `<span class="svelte-qzkwta">beta ${n}${n}</span>`],
    ['a class that is a hash', (n) => `<span class="bQhXkTap">beta ${n}${n}</span>`],
    ['the name of a custom element', (n) => `<app-chip>beta ${n}${n}</app-chip>`],
    ['what a link asks the reader to do', (n) => `<a href="/q/${n}" title="Read the story">beta ${n}${n}</a>`],
    ['a tooltip that differs for each item', (n, word) => `<span title="About ${word}">beta ${n}${n}</span>`],
    ['a badge beside it', (n) => `<b>New</b> <span>beta ${n}${n}</span>`],
    ['a styling word', (n) => `<span class="text-muted-foreground inline-flex items-center gap-1 whitespace-nowrap">beta ${n}${n}</span>`],
    ['a button after a number', (n) => `<span>${n}49</span> <button><b>Reply</b></button>`],
    ...[
      'ant-typography',
      'MuiTypography-root',
      'elementor-heading-title',
      'Box-sc-g0xbh4-0 kvkLyn',
      'Box-sc-g0xbh4-0 bqsWwz',
      'sc-bdnxRM kvkLyn',
      '_3xYz9',
      'styles_meta__aB3dE',
      'order-last hidden md:block',
    ].map((name): [string, Row] => [`a word of the class "${name}"`, (n) => `<span class="${name}">beta ${n}${n}</span>`]),
    ['a tooltip that says a link opens a new tab', (n) => `<span title="Opens in new tab">beta ${n}${n}</span>`],
    ['a tooltip that says it is a permanent link', (n) => `<span title="Permanent link">beta ${n}${n}</span>`],
  ])('is never %s', (_, part) => {
    expect(Object.keys(withPart(part))).toEqual(['field_1']);
  });

  it('keeps the name of a long text that starts with the same word in every item', () => {
    const notes: Row = (n, word) =>
      `<p class="description"><b>Summary:</b> ${word} is a lamp that has been made by hand in ${n} small workshops since the old days.</p>`;

    expect(Object.keys(withPart(notes))).toEqual(['description']);
  });

  it.each([
    ['Only:', 'Was:'],
    ['You pay:', 'Was:'],
    ['Now:', 'Was:'],
    ['Today only:', 'Was:'],
    ['Our price:', 'Was:'],
    ['Sale price:', 'List price:'],
  ])('never gives price to the old one beside "%s" and "%s"', (now, was) => {
    const prices: Row = (n) =>
      `<div class="price"><span>${now}</span> $${n}.50</div><div class="price-old"><span>${was}</span> $3${n}.00</div>`;
    const rest = withPart(prices);

    expect(Object.values(rest)).toEqual(expect.arrayContaining(['$2.50', '$32.00']));
    expect(rest.price).not.toBe('$32.00');
    expect(Object.keys(rest).filter((name) => /^(?:only|now|today|you_pay)/.test(name))).toEqual([]);
  });

  it('does not call a price price when its class says it is the old one', () => {
    expect(withPart((n) => `<span class="price-was">$3${n}.00</span>`)).toEqual({ old_price: '$32.00' });
  });

  it('is never the name of the shop system', () => {
    const amount = (value: string) => `<span class="woocommerce-Price-amount amount">${value}</span>`;
    const rest = withPart((n) => `<span class="price"><del>${amount(`$3${n}.00`)}</del> <ins>${amount(`$${n}.50`)}</ins></span>`);

    expect(Object.values(rest)).toEqual(['$32.00', '$2.50']);
    expect(Object.keys(rest).filter((name) => /woocommerce/.test(name))).toEqual([]);
  });

  it('tells two dates of an item apart by the words before them', () => {
    const dates: Row = (n) =>
      `<div class="meta">#${n} opened <app-time>May ${n}, 2026</app-time> <b>now</b></div><p>Updated <app-time>Jun ${n}, 2026</app-time></p>`;

    expect(withPart(dates)).toMatchObject({ date: 'May 2, 2026', updated: 'Jun 2, 2026' });
  });

  it('gets a number where the page gives two fields one name', () => {
    const sizes: Row = (n) => `<p><span>Size:</span> <span>${n} cm</span></p><p><span>Size:</span> <span>${n} in</span></p>`;

    expect(Object.keys(withPart(sizes)).sort()).toEqual(['size', 'size_2']);
  });

  it('keeps a number that is part of its label', () => {
    const numbered: Row = (n, word) =>
      `<p><span>Address 1:</span> <span>${word} road</span></p><p><span>Address 2:</span> <span>${word} town</span></p><p><span>PM 2.5:</span> <span>${n} beta</span></p><span itemprop="line_3">${word} x</span>`;

    expect(withPart(numbered)).toEqual({ address_1: 'tokio road', address_2: 'tokio town', pm_2_5: '2 beta', line_3: 'tokio x' });
  });

  it('carries no number when the field of that name was only a wrapper', () => {
    const wrapped: Row = (n, word) => `<p>Team: <span>Team:</span> <span>${word}</span>, <b>x</b> <a href="/c/${n}">City ${n}</a></p>`;

    expect(Object.keys(withPart(wrapped)).filter((name) => /^team/.test(name))).toEqual(['team']);
  });

  it('is not given twice when a date is found inside another field', () => {
    const html = page(
      `<ul>${rowsOf((n, word) => `<li class="row">${titled(n, word)}<span class="created">${word} jones</span><p class="when">Released on ${n} May 2026</p></li>`)}</ul>`,
    );
    const $ = cheerio.load(html);
    const list = analyzeDomForTools($, PAGE, extractStructuredData($, PAGE)).find((tool) => tool.kind === 'collection')!;
    const names = list.fields.map((field) => field.name);

    expect(new Set(names).size).toBe(names.length);
    expect(extractToolData(html, list, PAGE, {}).items[1]).toMatchObject({ when: 'Released on 2 May 2026', date_2: '2026-05-02' });
  });

  it('comes from the label of a cell in a table without headings', () => {
    const html = page(
      `<table><tbody>${rowsOf((n, word) => `<tr><td><a href="/p/${n}">${word} lib</a></td><td data-label="Team size">${n} people</td><td aria-label="Head office">Town ${word}</td></tr>`)}</tbody></table>`,
    );
    const $ = cheerio.load(html);
    const fields = extractTableFields($, $('tr').toArray() as Element[]);

    expect(extractToolData(html, toolWith(fields, 'tr'), PAGE, {}).items[1]).toEqual({
      title: 'tokio lib',
      url: 'https://shop.example/p/2',
      team_size: '2 people',
      head_office: 'Town tokio',
    });
  });
});

describe('a title', () => {
  const copy = (word: string) =>
    `<span class="title-copy"><img src="/copy.svg" alt="copy" title="Copy"><span class="title-copy-feedback"><span class="code">${word}: ^1.7.0</span> copied to clipboard</span></span>`;

  it.each<[string, Row]>([
    ['a copy helper', (_, word) => copy(word)],
    ['a button', () => '<button>Copy</button>'],
    ['a button with a tooltip of its own', () => '<button>Copy<span class="tooltiptext">Copy to clipboard</span></button>'],
    ['a button that shows only a sign', () => '<button aria-label="Share">&#8599;</button>'],
    ['a note for screen readers', () => '<span class="sr-only">(opens in a new window)</span>'],
    ['a tooltip', (_, word) => `<span role="tooltip">More about ${word}</span>`],
  ])('leaves out the text of %s', (_, extra) => {
    const { title, url, image, ...rest } = secondOf((n, word) => `<h3><a href="/p/${n}">${word}</a> ${extra(n, word)}</h3>`);

    expect([title, url, rest]).toEqual(['tokio', 'https://shop.example/p/2', {}]);
  });

  it('of a page leaves it out too', () => {
    const html = page(`<h1>http 1.7.0${copy('http')}</h1><p>A composable, Future-based API for HTTP requests of every kind.</p>`);

    expect(extractToolData(html, buildDetailTool(cheerio.load(html), PAGE)!, PAGE, {}).items[0].title).toBe('http 1.7.0');
  });

  it('keeps a figure read aloud without the button beside it', () => {
    const heading: Row = (n, word) => `<h3>${word} <span class="sr-only">${n} stars</span><button>Copy</button></h3><a href="/p/${n}"></a>`;

    expect(secondOf(heading).title).toBe('tokio 2 stars');
  });

  it('keeps the text of a button or hidden note that is all there is', () => {
    expect(secondOf((n, word) => `<h3><button>Open ${word}</button></h3><a href="/p/${n}"></a>`).title).toBe('Open tokio');
    expect(secondOf((n, word) => `<h3><span class="sr-only">${word} lib</span></h3><a href="/p/${n}"></a>`).title).toBe('tokio lib');
  });

  it.each<[string, Row, string]>([
    ['beside a badge', (n, word) => `<span class="badge">${n % 2 ? 'New' : 'Sale'}</span> <button>${word} lamp</button>`, 'Sale tokio lamp'],
    ['with a label that says what a click does', (n, word) => `Lamp ${n} <button aria-label="Open ${word}">${word}</button>`, 'Lamp 2 tokio'],
    ['inside a sentence', (n, word) => `Press <button class="term">${word} save</button> to keep your ${n} files`, 'Press tokio save to keep your 2 files'],
    ['inside a sentence, even if it is a call to act', (n) => `Press <button>Save</button> to keep your ${n} files`, 'Press Save to keep your 2 files'],
  ])('keeps the text of a button %s', (_, heading, title) => {
    expect(secondOf((n, word) => `<h3>${heading(n, word)}</h3><a href="/p/${n}"></a>`).title).toBe(title);
  });

  it('is not a bare count when another text tells the items apart', () => {
    const items = secondOf((n, word) => `<a class="item-count" href="/r/${n}/stars">${n},${n}01</a><div><p class="x2">${word} tool</p></div>`);

    expect(items.title).toBe('tokio tool');
    expect(Object.values(items)).toContain('2,201');
  });

  it('may be a year or a version', () => {
    expect(secondOf((n) => `<a class="name" href="/v/${n}">3.12.${n}</a><p class="x">Python for computer ${n}</p>`).title).toBe('3.12.2');
  });
});

describe('the singular of a tool name', () => {
  it.each(
    'releases release, cases case, courses course, houses house, databases database, buses bus, statuses status, biases bias, aliases alias, addresses address, boxes box, matches match, dishes dish, heroes hero, categories category, movies movie, series series, news news, people person, children child, leaves leaf, analyses analysis, caches cache, status status, items item, blog_entries blog_entry'
      .split(', ')
      .map((pair) => pair.split(' ')),
  )('of %s is %s', (plural, singular) => {
    expect(toSingularEntity(plural)).toBe(singular);
  });
});

describe('AI-assisted discovery', () => {
  const html = page(
    `<ul class="list">${rowsOf((n, word) => `<li class="thing-row">${titled(n, word)}<span class="x1">${word} town</span><p class="cost">$${n}.50</p></li>`)}</ul>`,
  );
  const discover = (fields: unknown[]) =>
    discoverSite({
      url: PAGE,
      fetchImpl: async () => new Response(html, { headers: { 'content-type': 'text/html' } }),
      lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
      readPublished: false,
      skipLinkedDetail: true,
      aiAssist: true,
      llmConfig: { enabled: true, provider: 'openai', model: 'test', apiKey: 'test', maxHealAttempts: 1 } as never,
      llmFetchImpl: async () =>
        Response.json({ choices: [{ message: { content: JSON.stringify({ entityName: 'things', containerSelector: 'li.thing-row:nth-child(-n+3)', fields }) } }] }),
    });

  it('names a field the page does not name, and keeps the rest of the list', async () => {
    const plain = await discover([]);
    const named = await discover([
      { name: 'title', selector: 'h3' },
      { name: 'city', selector: '.x1' },
    ]);
    const namesOf = (site: typeof plain) => site.tools.find((tool) => tool.kind === 'collection')!.fields.map((field) => field.name);

    expect(namesOf(plain)).toEqual(['title', 'url', 'field_1', 'price']);
    expect(namesOf(named)).toEqual(['title', 'url', 'city', 'price']);
  });
});
