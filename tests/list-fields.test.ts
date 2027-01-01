import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import * as cheerio from 'cheerio';
import type { Element } from 'domhandler';
import { describe, expect, it } from 'vitest';
import { analyzeDomForTools } from '../src/server/discovery/domAnalyzer.js';
import { extractListFields } from '../src/server/discovery/domFieldExtractor.js';
import { withoutLabel } from '../src/server/discovery/domTextUtils.js';
import { withNearbyFields } from '../src/server/discovery/nearbyFields.js';
import { extractStructuredData } from '../src/server/discovery/structuredExtractor.js';
import { writePortableExportToDir } from '../src/server/export/portableExporter.js';
import { extractToolData } from '../src/server/healing/contractValidator.js';
import { buildCleanSelector } from '../src/server/healing/selectorUtils.js';
import { runTier1Fallback } from '../src/server/healing/tier1Fallback.js';
import type { FieldRecipe, SiteBlueprint, ToolSpec } from '../src/shared/types.js';

const PAGE = 'https://shop.example/';

type Item = Record<string, unknown>;

const times = <T>(count: number, each: (n: number) => T): T[] => Array.from({ length: count }, (_, i) => each(i + 1));
const page = (body: string) => `<!doctype html><html><body>${body}</body></html>`;
const at = (path: string) => `${PAGE}${path}`;

const toolFor = (selector: string, fields: FieldRecipe[]): ToolSpec => ({
  id: 'tool',
  name: 'list_items',
  description: 'items',
  kind: 'collection',
  method: 'GET',
  urlTemplate: PAGE,
  containerSelector: selector,
  minItems: 1,
  params: [],
  fields,
});

function itemsOf(body: string, selector: string): Item[] {
  const html = page(body);
  const $ = cheerio.load(html);
  const fields = extractListFields($, $(selector).toArray() as Element[]);
  return extractToolData(html, toolFor(selector, fields), PAGE, {}).items;
}

function listsOf(body: string): { description: string; items: Item[] }[] {
  const html = page(body);
  const $ = cheerio.load(html);
  return analyzeDomForTools($, PAGE, extractStructuredData($, PAGE))
    .filter((tool) => tool.kind === 'collection')
    .map((tool) => ({ description: tool.description, items: extractToolData(html, tool, PAGE, {}).items }));
}

const columnsOf = (items: Item[]): unknown[][] =>
  [...new Set(items.flatMap((item) => Object.keys(item)))].map((key) => items.map((item) => item[key] ?? null));
const titlesOf = (items: Item[]) => items.map((item) => item.title);
const linksOf = (items: Item[]) => items.map((item) => item.url);

describe('parts of a list item', () => {
  it('finds a part that the first item lacks', () => {
    const job = (n: number) =>
      `<li class="job"><h3><a href="/job/${n}">Role ${n}</a></h3>${n === 1 ? '' : `<span class="team">Team ${n}</span>`}</li>`;
    const items = itemsOf(`<ul>${times(6, job).join('')}</ul>`, 'li.job');

    expect(columnsOf(items)).toContainEqual([null, 'Team 2', 'Team 3', 'Team 4', 'Team 5', 'Team 6']);
  });

  it('reads the row after each item as part of it', () => {
    const story = (n: number) =>
      `<tr class="story"><td><a href="/story/${n}">Story ${n}</a></td></tr><tr><td><span class="score">${n}0 points</span></td></tr>`;
    const items = itemsOf(`<table><tbody>${times(6, story).join('')}</tbody></table>`, 'tr.story');

    expect(columnsOf(items)).toContainEqual(times(6, (n) => `${n}0 points`));
  });

  it('reaches no further past an item than every item is followed by', () => {
    const event = (n: number) =>
      `<div class="event"><a href="/event/${n}">Event ${n}</a></div><p class="when">Day ${n}</p>${n % 2 ? `<p class="aside">Aside ${n}</p>` : ''}`;
    const items = itemsOf(`<section>${times(6, event).join('')}</section>`, 'div.event');

    expect(columnsOf(items)).toContainEqual(times(6, (n) => `Day ${n}`));
    expect(columnsOf(items).flat()).not.toContain('Aside 1');
  });

  it('names an item by its own heading, not by a longer heading in the row after it', () => {
    const job = (n: number) =>
      `<tr class="job"><td><h2><a href="/job/${n}">Role ${n}</a></h2></td></tr><tr><td><h1>Everything about role ${n} at length</h1></td></tr>`;
    const items = itemsOf(`<table><tbody>${times(6, job).join('')}</tbody></table>`, 'tr.job');

    expect(titlesOf(items)).toEqual(times(6, (n) => `Role ${n}`));
  });

  it('keeps every fact of an item that holds ten', () => {
    const car = (n: number) =>
      `<li class="car"><h3><a href="/car/${n}">Car ${n}</a></h3>${times(10, (k) => `<span class="fact-${k}">Fact ${k} of car ${n}</span>`).join('')}</li>`;
    const columns = columnsOf(itemsOf(`<ul>${times(6, car).join('')}</ul>`, 'li.car'));

    for (const k of times(10, (n) => n)) expect(columns).toContainEqual(times(6, (n) => `Fact ${k} of car ${n}`));
  });

  it('takes whichever heading an item has when the items do not agree on its level', () => {
    const story = (n: number) =>
      n <= 2
        ? `<li class="story"><h2>Lead story ${n}</h2><a class="more" href="/story/${n}">Read it</a></li>`
        : `<li class="story"><h3>Story ${n}</h3><a class="more" href="/story/${n}">Read it</a></li>`;
    const items = itemsOf(`<ul>${times(6, story).join('')}</ul>`, 'li.story');

    expect(titlesOf(items)).toEqual(['Lead story 1', 'Lead story 2', 'Story 3', 'Story 4', 'Story 5', 'Story 6']);
  });

  it('reads a part that a few items name differently from where it sits', () => {
    const tile = (n: number) =>
      `<li class="tile"><div class="head"><div class="${n === 1 ? 'eyebrow' : 'category'}">${n === 1 ? 'Update' : `Topic ${n}`}</div></div><h3><a href="/news/${n}">News ${n}</a></h3></li>`;
    const items = itemsOf(`<ul>${times(6, tile).join('')}</ul>`, 'li.tile');

    expect(columnsOf(items)).toContainEqual(['Update', 'Topic 2', 'Topic 3', 'Topic 4', 'Topic 5', 'Topic 6']);
  });

  it('does not read by position where that would swap a part for its neighbour', () => {
    const note = (n: number) =>
      n === 6
        ? '<span class="flag">Hot 6</span><span class="plain">Other 6</span>'
        : n % 2
          ? `<span class="flag">Hot ${n}</span><span class="by">Ann ${n}</span>`
          : `<span class="flag">Hot ${n}</span><span class="note">Note ${n}</span><span class="by">Bob ${n}</span>`;
    const post = (n: number) => `<li class="post"><h3><a href="/post/${n}">Post ${n}</a></h3><div class="meta">${note(n)}</div></li>`;
    const items = itemsOf(`<ul>${times(6, post).join('')}</ul>`, 'li.post');

    expect(columnsOf(items)).toContainEqual(['Ann 1', 'Bob 2', 'Ann 3', 'Bob 4', 'Ann 5', null]);
    expect(columnsOf(items).flat()).not.toContain('Other 6');
  });

  it('leaves out a line that only wraps two parts it already returns', () => {
    const post = (n: number) =>
      `<li class="post"><h3><a href="/post/${n}">Post ${n}</a></h3><p class="byline">By <span class="author">Writer ${n}</span> on <span class="day">${n} May 2026</span></p></li>`;
    const columns = columnsOf(itemsOf(`<ul>${times(6, post).join('')}</ul>`, 'li.post'));

    expect(columns).toContainEqual(times(6, (n) => `Writer ${n}`));
    expect(columns).toContainEqual(times(6, (n) => `${n} May 2026`));
    expect(columns.flat()).not.toContain('By Writer 1 on 1 May 2026');
  });

  it('reads text beside an icon, and text that runs through a link, as one part each', () => {
    const shop = (n: number) =>
      `<li class="shop"><h3><a href="/shop/${n}">Shop ${n}</a></h3><div class="place">Town ${n}<svg class="pin"></svg></div><p class="owner">Run by <a href="/owner/${n}">Owner ${n}</a></p></li>`;
    const columns = columnsOf(itemsOf(`<ul>${times(6, shop).join('')}</ul>`, 'li.shop'));

    expect(columns).toContainEqual(times(6, (n) => `Town ${n}`));
    expect(columns).toContainEqual(times(6, (n) => `Run by Owner ${n}`));
  });

  it('reads a part held in an element the page defines itself', () => {
    const repo = (n: number) =>
      `<li class="repo"><h3><a href="/repo/${n}">Repo ${n}</a></h3><relative-time>${n} days ago</relative-time></li>`;
    const items = itemsOf(`<ul>${times(6, repo).join('')}</ul>`, 'li.repo');

    expect(columnsOf(items)).toContainEqual(times(6, (n) => `${n} days ago`));
  });

  it('keeps a part that says the same for every item when the link of the item names it as its description', () => {
    const place = (described: boolean) => (n: number) =>
      `<li class="place"><span id="kind-${n}" class="kind">Attraction in Paris</span><a href="/place/${n}"${described ? ` aria-describedby="kind-${n}"` : ''}><h3>Place ${n}</h3></a></li>`;
    const columns = (described: boolean) => columnsOf(itemsOf(`<ul>${times(6, place(described)).join('')}</ul>`, 'li.place'));

    expect(columns(true)).toContainEqual(times(6, () => 'Attraction in Paris'));
    expect(columns(false).flat()).not.toContain('Attraction in Paris');
  });

  it('names a part by what the page calls it, not by the words of its tooltip', () => {
    const shirt = (n: number) =>
      `<li class="shirt"><h3><a href="/shirt/${n}">Shirt ${n}</a></h3><p class="maker" title="Price and date vary by maker">Maker ${n}</p></li>`;

    expect(itemsOf(`<ul>${times(6, shirt).join('')}</ul>`, 'li.shirt')[0]).toEqual({
      title: 'Shirt 1',
      url: at('shirt/1'),
      maker: 'Maker 1',
    });
  });

  it('keeps a part that says Free for every item, and drops one that says New for every item', () => {
    const event = (n: number) =>
      `<li class="event"><h3><a href="/event/${n}">Event ${n}</a></h3><div class="cost">Free</div><div class="badge">New</div></li>`;
    const said = columnsOf(itemsOf(`<ul>${times(6, event).join('')}</ul>`, 'li.event')).flat();

    expect(said).toContain('Free');
    expect(said).not.toContain('New');
  });

  it('returns the title first and the other parts in the order the page shows them', () => {
    const post = (n: number) =>
      `<li class="post"><span class="tag">Tag ${n}</span><h3><a href="/post/${n}">Post ${n}</a></h3><time datetime="2026-05-0${n}">${n} May</time><p class="summary">A summary of post ${n} that runs on for a good while.</p></li>`;
    const items = itemsOf(`<ul>${times(6, post).join('')}</ul>`, 'li.post');

    expect(Object.values(items[0])).toEqual([
      'Post 1',
      'Tag 1',
      at('post/1'),
      '2026-05-01',
      'A summary of post 1 that runs on for a good while.',
    ]);
  });
});

describe('the title of a list item', () => {
  it('is the linked part when no part is a heading', () => {
    const person = (n: number) =>
      `<li class="person"><a href="/person/${n}"><span class="label">Person ${n}</span></a><span class="dept">Team ${n}</span></li>`;

    expect(titlesOf(itemsOf(`<ul>${times(6, person).join('')}</ul>`, 'li.person'))).toEqual(times(6, (n) => `Person ${n}`));
  });

  it('is not a part that repeats across the items, whatever it is called', () => {
    const person = (n: number) =>
      `<li class="person"><span class="job-title">${n % 2 ? 'Engineer' : 'Designer'}</span><a class="who" href="/person/${n}">Person ${n}</a></li>`;
    const items = itemsOf(`<ul>${times(6, person).join('')}</ul>`, 'li.person');

    expect(titlesOf(items)).toEqual(times(6, (n) => `Person ${n}`));
    expect(columnsOf(items)).toContainEqual(['Engineer', 'Designer', 'Engineer', 'Designer', 'Engineer', 'Designer']);
  });

  it('is not the price, even where the page marks the price as the title of its card', () => {
    const widget = (n: number) =>
      `<li class="widget"><span class="card-title price">$${n}9.00</span><a class="go" href="/widget/${n}">Widget ${n}</a></li>`;

    expect(titlesOf(itemsOf(`<ul>${times(6, widget).join('')}</ul>`, 'li.widget'))).toEqual(times(6, (n) => `Widget ${n}`));
  });

  it('is the part the page calls the title, whatever the script bindings of the parts say', () => {
    const card = (n: number) =>
      `<li class="card"><a href="/card/${n}"><span class="item-title" data-bind="text: item.title, attr: { title: item.summary }">Card ${n}</span><span class="install-count" data-bind="text: item.installs">${n}.5K</span></a></li>`;

    expect(titlesOf(itemsOf(`<ul>${times(6, card).join('')}</ul>`, 'li.card'))).toEqual(times(6, (n) => `Card ${n}`));
  });

  it('is the first of two equally likely parts as the page shows them', () => {
    const job = (n: number) =>
      `<tr class="job"><td><a href="/job/${n}"><p class="body">Role ${n}</p><p class="body places">City ${n}, with a rather longer line of places</p></a></td></tr>`;
    const items = itemsOf(`<table><tbody>${times(6, job).join('')}</tbody></table>`, 'tr.job');

    expect(titlesOf(items)).toEqual(times(6, (n) => `Role ${n}`));
  });
});

describe('the link of a list item', () => {
  it('is the link of its title when another link comes first', () => {
    const post = (n: number) =>
      `<li class="post"><a class="by" href="/author/${n}">Author ${n}</a><h3><a href="/post/${n}">Post ${n}</a></h3></li>`;

    expect(linksOf(itemsOf(`<ul>${times(6, post).join('')}</ul>`, 'li.post'))).toEqual(times(6, (n) => at(`post/${n}`)));
  });

  it('is the link that differs most between the items when the title has none', () => {
    const deal = (n: number) =>
      `<li class="deal"><a class="cat" href="/cat/sale">Sale</a><span class="headline">Deal ${n}</span><a class="go" href="/deal/${n}"><img src="/deal/${n}.jpg" alt=""></a></li>`;

    expect(linksOf(itemsOf(`<ul>${times(6, deal).join('')}</ul>`, 'li.deal'))).toEqual(times(6, (n) => at(`deal/${n}`)));
  });

  it('falls back to another link of the item where the title carries none', () => {
    const story = (n: number) =>
      n === 6
        ? '<li class="story"><h3>Story 6</h3><a class="more" href="/story/6">Read</a></li>'
        : `<li class="story"><h3><a href="/story/${n}">Story ${n}</a></h3></li>`;

    expect(linksOf(itemsOf(`<ul>${times(6, story).join('')}</ul>`, 'li.story'))).toEqual(times(6, (n) => at(`story/${n}`)));
  });
});

describe('parts that look alike', () => {
  it('tells the second of two same-named parts from the first', () => {
    const trip = (n: number) =>
      `<li class="trip"><h3><a href="/trip/${n}">Trip ${n}</a></h3><span class="v">${n}h</span><span class="v">${n}0m</span></li>`;
    const columns = columnsOf(itemsOf(`<ul>${times(6, trip).join('')}</ul>`, 'li.trip'));

    expect(columns).toContainEqual(times(6, (n) => `${n}h`));
    expect(columns).toContainEqual(times(6, (n) => `${n}0m`));
  });

  it('returns only the first of a long run of same-named parts', () => {
    const doc = (n: number) =>
      `<li class="doc"><h3><a href="/doc/${n}">Doc ${n}</a></h3>${times(6, (k) => `<span class="tag">Tag ${k} of doc ${n}</span>`).join('')}</li>`;
    const columns = columnsOf(itemsOf(`<ul>${times(6, doc).join('')}</ul>`, 'li.doc'));

    expect(columns).toContainEqual(times(6, (n) => `Tag 1 of doc ${n}`));
    expect(columns.flat()).not.toContain('Tag 2 of doc 1');
  });

  it('reads the first link of a line even when the item holds many links', () => {
    const paper = (n: number) =>
      `<li class="paper"><div class="tools"><a href="/paper/${n}.pdf">pdf</a><a href="/paper/${n}.bib">bib</a></div><span class="about"><strong><a href="/paper/${n}">Paper ${n}</a></strong><a href="/who/a${n}">Author A${n}</a><a href="/who/b${n}">Author B${n}</a><a href="/who/c${n}">Author C${n}</a></span></li>`;
    const items = itemsOf(`<ul>${times(6, paper).join('')}</ul>`, 'li.paper');

    expect(columnsOf(items)).toContainEqual(times(6, (n) => `Author A${n}`));
  });

  it('reads a part by its place in the item, not a look-alike deeper inside', () => {
    const $ = cheerio.load(
      '<ul><li><div><div></div><div><div><span>Inner</span></div></div></div><div><div><span>Outer</span></div></div></li></ul>',
    );
    const item = $('li')[0];
    const selector = buildCleanSelector($, $('li > div').eq(1).find('span')[0], item);

    expect($(item).find(selector).first().text()).toBe('Outer');
  });
});

describe('cells of a table row', () => {
  const table = (rows: string[]) =>
    `<table><thead><tr><th>Company</th><th>Size</th></tr></thead><tbody>${rows.join('')}</tbody></table>`;

  it('returns the parts of a cell that holds two, in place of the cell', () => {
    const row = (n: number) =>
      `<tr><td><a href="/company/${n}">Company ${n}</a><span class="hq">City ${n}</span></td><td>${n}00 staff</td></tr>`;
    const columns = columnsOf(listsOf(table(times(8, row)))[0].items);

    expect(columns).toContainEqual(times(8, (n) => `Company ${n}`));
    expect(columns).toContainEqual(times(8, (n) => `City ${n}`));
    expect(columns).toContainEqual(times(8, (n) => `${n}00 staff`));
    expect(columns.flat().filter((value) => /Company 1\s*City 1/.test(String(value)))).toEqual([]);
  });

  it('does not return a part again that says what its cell says, one stray row aside', () => {
    const row = (n: number) =>
      n === 1
        ? '<tr><td>World <a href="/world">total</a></td><td>900 staff</td></tr>'
        : `<tr><td><a href="/company/${n}">Company ${n}</a></td><td>${n}00 staff</td></tr>`;
    const columns = columnsOf(listsOf(table(times(8, row)))[0].items);

    expect(columns.filter((column) => column[1] === 'Company 2')).toHaveLength(1);
  });
});

describe('what a list returns of the page', () => {
  const row = (n: number, attrs = '') => `<li class="row"${attrs}><h3><a href="/row/${n}">Row ${n}</a></h3><p class="note">Note ${n}</p></li>`;
  const fields = (body: string) => {
    const $ = cheerio.load(page(body));
    return extractListFields($, $('li.row').toArray() as Element[]);
  };

  it('leaves out rows the page keeps in a template or marks hidden', () => {
    const shown = times(6, (n) => row(n)).join('');
    const body = `<ul>${shown}<template>${row(7)}</template>${row(8, ' hidden')}</ul>`;
    const items = extractToolData(page(body), toolFor('li.row', fields(`<ul>${shown}</ul>`)), PAGE, {}).items;

    expect(titlesOf(items)).toEqual(times(6, (n) => `Row ${n}`));
  });

  it('keeps rows a page draws inside a declared shadow root', () => {
    const shown = times(6, (n) => row(n)).join('');
    const body = `<div><template shadowrootmode="open"><ul>${shown}</ul></template></div>`;
    const items = extractToolData(page(body), toolFor('li.row', fields(`<ul>${shown}</ul>`)), PAGE, {}).items;

    expect(titlesOf(items)).toEqual(times(6, (n) => `Row ${n}`));
  });

  it('describes a list by its first shown item, not by a hidden row before it', () => {
    const product = (n: number) => `<li class="product"><h3><a href="/product/${n}">Widget ${n}</a></h3><p class="price">$${n}9.00</p></li>`;
    const review = (n: number | string, attrs = '') =>
      `<li class="review"${attrs}><h4>Review ${n}</h4><p>Reviewer ${n} found the build solid and the delivery quick.</p></li>`;
    const lists = listsOf(
      `<main><ul class="products">${times(6, product).join('')}</ul><ul class="reviews">${review('blank', ' hidden')}${times(5, (n) => review(n)).join('')}</ul></main>`,
    );

    expect(lists[1].description).toContain('starting with "Review 1');
  });

  it('drops a label that leads a value, and only then', () => {
    const story = (n: number) =>
      `<li class="story"><h3><a href="/story/${n}">Story ${n}</a></h3><a class="topic" href="/topic/${n}"><span class="sr-only">Category: </span>Topic ${n}</a></li>`;

    expect(columnsOf(itemsOf(`<ul>${times(6, story).join('')}</ul>`, 'li.story'))).toContainEqual(times(6, (n) => `Topic ${n}`));
    expect(withoutLabel('Category: Topic 1', 'Category: ')).toBe('Topic 1');
    expect(withoutLabel('Category:', 'Category:')).toBe('Category:');
    expect(withoutLabel('Breaking news today', 'Breaking')).toBe('Breaking news today');
    expect(withoutLabel(`${'A very long lead that is a sentence of its own'}: rest`, 'A very long lead that is a sentence of its own:')).toBe(
      'A very long lead that is a sentence of its own: rest',
    );
  });

  it('puts a space between blocks of one value, and none between inline pieces', () => {
    const fare = (n: number) =>
      `<li class="fare"><a class="day" href="/fare/${n}"><div>Day ${n}</div><div><span>£</span><span>${n}7</span><span>.90</span></div></a></li>`;
    const $ = cheerio.load(page(`<ul>${times(6, fare).join('')}</ul>`));
    const whole = { ...extractListFields($, $('li.fare').toArray() as Element[])[0], name: 'whole', selector: 'a.day' };
    const items = extractToolData($.html(), toolFor('li.fare', [whole]), PAGE, {}).items;

    expect(items.map((item) => item.whole)).toEqual(times(6, (n) => `Day ${n} £${n}7.90`));
  });
});

describe('linked headings with a box of their own', () => {
  const headlines = (body: string) => listsOf(body).find((list) => list.description.startsWith('Linked headings across'));
  const kicker = (n: number) => `<p class="kicker">Topic ${n}</p>`;
  const tile = (n: number) => `<article class="tile">${kicker(n)}<h3><a href="/story/${n}">Story ${n}</a></h3></article>`;
  const entry = (n: number) => `<li>${kicker(n)}<h4><a href="/story/${n}">Story ${n}</a></h4></li>`;
  const cell = (n: number) =>
    `<tr><td><img src="/s${n}.png" alt=""></td><td><ul><li>${kicker(n)}<h3><a href="/story/${n}">Story ${n}</a></h3></li></ul></td></tr>`;
  const paper = (extra: string) =>
    `<main><div class="grid">${times(5, tile).join('')}</div><ol>${times(4, (n) => entry(n + 5)).join('')}</ol><table>${times(4, (n) => cell(n + 9)).join('')}</table>${extra}</main>`;
  const stories = (count: number) => times(count, (n) => ({ title: `Story ${n}`, url: `https://shop.example/story/${n}` }));

  const told = stories(13).map((story, i) => ({ ...story, category: `Topic ${i + 1}` }));

  it('return what the article or list entry around each heading says of it', () => {
    expect(headlines(paper(''))?.items).toEqual(told);
  });

  it('are returned alone when one of them has no box', () => {
    expect(headlines(paper('<div class="late"><h3><a href="/story/14">Story 14</a></h3></div>'))?.items).toEqual(stories(14));
  });

  it('are returned alone when two of them share a box', () => {
    const pair = '<article class="pair"><h3><a href="/story/14">Story 14</a></h3><h3><a href="/story/15">Story 15</a></h3></article>';

    expect(headlines(paper(pair))?.items).toEqual(stories(15));
  });

  it('still return it when two boxes tell the same story', () => {
    expect(headlines(paper(tile(1)))?.items).toEqual(told);
  });
});

describe('what the page says beside its list items', () => {
  const toolOf = (body: string) => {
    const $ = cheerio.load(page(body));
    return analyzeDomForTools($, PAGE, extractStructuredData($, PAGE)).find((tool) => tool.kind === 'collection')!;
  };
  const job = (n: number) => `<article class="job"><h3><a href="/job/${n}">Role number ${n}</a></h3><p>Work on subject ${n} with the team</p></article>`;

  it('gives each item the heading above its group', () => {
    const [list] = listsOf(`<main><h2>Design</h2>${times(3, job).join('')}<h2>Legal</h2>${job(4)}${job(5)}</main>`);

    expect(list.items.map((item) => item.section)).toEqual(['Design', 'Design', 'Design', 'Legal', 'Legal']);
  });

  it('takes the last of two headings that stand over a group', () => {
    const [list] = listsOf(`<main><div><h2>Jobs in Design</h2><h2>Paris</h2></div>${times(3, job).join('')}<div><h2>Jobs in Law</h2><h2>Rome</h2></div>${job(4)}${job(5)}</main>`);

    expect(list.items.map((item) => item.section)).toEqual(['Paris', 'Paris', 'Paris', 'Rome', 'Rome']);
  });

  it('does not repeat one heading of the whole page for every item', () => {
    const [list] = listsOf(`<main><h1>Open jobs</h1>${times(6, job).join('')}</main>`);

    expect(titlesOf(list.items)).toEqual(times(6, (n) => `Role number ${n}`));
    expect(columnsOf(list.items).flat()).not.toContain('Open jobs');
  });

  const nearby = (selector: string): FieldRecipe => {
    const [found] = toolOf(`<main>${times(6, job).join('')}</main>`).fields;
    return { ...found, name: 'beside', strategy: 'nearby', selector, fallbackSelectors: [], required: false };
  };

  it('does not give items that stand in one row what closes the row', () => {
    const html = page(`<main>${times(6, job).join('')}<p class="more">Show more</p></main>`);

    const fields = [...extractListFields(cheerio.load(html), cheerio.load(html)('article.job').toArray() as Element[]).slice(0, 1), nearby('p.more')];
    const closes = (selector: string) => extractToolData(html, toolFor(selector, fields), PAGE, {}).items.map((item) => item.beside);

    expect(closes('article.job')).toEqual(times(6, () => undefined));
    expect(closes('article.job:last-of-type')).toEqual(['Show more']);
  });

  it('gives an item of a group without a heading none, not that of the group before', () => {
    const groups = times(10, (n) => `<section>${n === 6 ? '' : `<h2>Team ${n}</h2>`}<div>${job(n * 2)}${job(n * 2 + 1)}</div></section>`);
    const [list] = listsOf(`<main>${groups.join('')}</main>`);
    const sections = times(10, (n) => (n === 6 ? undefined : `Team ${n}`)).flatMap((team) => [team, team]);

    expect(list.items.map((item) => item.section)).toEqual(sections);
  });

  it('reads the day of an item from the box around it', () => {
    const [list] = listsOf(`<main>${times(6, (n) => `<div data-day="Thu ${n} Dec">${job(n)}</div>`).join('')}</main>`);

    expect(list.items.map((item) => item.date)).toEqual(times(6, (n) => `Thu ${n} Dec`));
  });

  it('reads the date of a group from its name in the page, and only the date', () => {
    const groups = times(3, (n) => `<div id="release-2026-12-0${n}.fox"><div>${job(n * 2)}${job(n * 2 + 1)}</div></div>`);
    const [list] = listsOf(`<main>${groups.join('')}</main>`);

    expect(list.items.map((item) => item.date)).toEqual(times(3, (n) => `2026-12-0${n}`).flatMap((date) => [date, date]));
  });

  const winners = (n: number, note: string) =>
    `<div class="prize"><div class="names"><a class="winner" href="/who/${n}a">Winner ${n} A</a> and <a class="winner" href="/who/${n}b">Winner ${n} B</a></div>${note}</div>`;
  const winnersWith = (after: string, note: (n: number) => string) => {
    const html = page(times(5, (n) => winners(n, note(n))).join('') + after);
    const $ = cheerio.load(html);
    const links = $('a.winner').toArray() as Element[];
    const fields = withNearbyFields($, PAGE, links, extractListFields($, links));
    return columnsOf(extractToolData(html, toolFor('a.winner', fields), PAGE, {}).items);
  };

  it('returns nothing for a row that holds nothing itself', () => {
    const html = page(`<main><h2>Design</h2>${times(5, job).join('')}<article class="job"></article></main>`);
    const $ = cheerio.load(html);
    const fields = [...extractListFields($, $('article.job').toArray() as Element[]), nearby('h2')];

    expect(extractToolData(html, toolFor('article.job', fields), PAGE, {}).items.map((item) => [item.title, item.beside])).toEqual(
      times(5, (n) => [`Role number ${n}`, 'Design']),
    );
  });

  it('gives items that share a line the text that follows the line', () => {
    const reasons = times(5, (n) => `for finding number ${n}`).flatMap((reason) => [reason, reason]);

    expect(winnersWith('', (n) => `<blockquote>for finding number ${n}</blockquote>`)).toContainEqual(reasons);
  });

  it('does not hand out a text that stands once for the whole page', () => {
    const columns = winnersWith('<p>Advertising</p><p>Imprint</p>', () => '');

    expect(columns.flat()).toContain('Winner 1 A');
    expect(columns.flat()).not.toContain('Advertising');
  });

  it('does not hand out a text that closes a long run of items', () => {
    const run = (from: number, close: string) => `<div><div>${times(6, (n) => `<a class="winner" href="/who/${from + n}">Winner ${from + n}</a>`).join('')}</div><p>${close}</p></div>`;
    const html = page(run(0, 'Sponsored by a bank') + run(6, 'Sponsored by a shop'));
    const $ = cheerio.load(html);
    const links = $('a.winner').toArray() as Element[];

    expect(withNearbyFields($, PAGE, links, extractListFields($, links)).map((field) => field.name)).toEqual(['title', 'url']);
  });

  const firm = (n: number, line: string) => `<li class="firm"><h3><a href="/firm/${n}">Firm ${n}</a></h3><p class="facts">${line}</p></li>`;

  it('returns the date a short line names as a field of its own', () => {
    const [list] = listsOf(`<ul>${times(6, (n) => firm(n, `0040${n} - Founded on ${n} May 2016`)).join('')}</ul>`);

    expect(list.items.map((item) => item.date)).toEqual(times(6, (n) => `2016-05-0${n}`));
  });

  it('returns no such date where one line in three names none', () => {
    const [list] = listsOf(`<ul>${times(6, (n) => firm(n, n % 3 ? `0040${n} - Founded on ${n} May 2016` : `0040${n} - Not founded`)).join('')}</ul>`);

    expect(titlesOf(list.items)).toEqual(times(6, (n) => `Firm ${n}`));
    expect(list.items.flatMap((item) => item.date ?? [])).toEqual([]);
  });

  it('is found again by another name when the page renames the heading', () => {
    const body = (cls: string) => `<main><h2 class="${cls}">Design</h2>${times(3, job).join('')}<h2 class="${cls}">Legal</h2>${job(4)}${job(5)}</main>`;
    const found = toolOf(body('team'));
    const $ = cheerio.load(page(body('crew')));
    const healed = runTier1Fallback($, page(body('crew')), found, PAGE, extractStructuredData($, PAGE));

    expect(found.fields.find((field) => field.name === 'section')?.selector).toBe('h2.team');
    expect(healed.diffs.map((diff) => diff.fieldName)).toEqual(['section']);
    expect(healed.repairedTool?.fields.find((field) => field.name === 'section')).toMatchObject({ strategy: 'nearby', selector: 'h2' });
  });
});

describe('healing a value beside the items', () => {
  it('does not take the title of the item before for the lost heading', () => {
    const job = (n: number) => `<article class="job"><h3><a href="/job/${n}">Role number ${n}</a></h3><p>Work on subject ${n} with the team</p></article>`;
    const html = page(`<main>${times(6, job).join('')}</main>`);
    const $ = cheerio.load(html);
    const rows = $('article.job').toArray() as Element[];
    const own = extractListFields($, rows);
    const lost: FieldRecipe = { ...own[0], name: 'section', strategy: 'nearby', selector: 'h3.team', fallbackSelectors: ['h3'], required: false };

    expect(runTier1Fallback($, html, toolFor('article.job', [...own, lost]), PAGE, extractStructuredData($, PAGE)).diffs).toEqual([]);
  });
});

describe('two rows with the same link', () => {
  const pair = (n: number, extra = '') => `<li class="cell"><a href="/story/${n}"><img src="/${n}.jpg" alt=""></a>${extra}</li><li class="cell"><a href="/story/${n}"><h3>Story ${n}</h3></a></li>`;
  const cells = (body: string) => {
    const html = page(`<ul>${body}</ul>`);
    const $ = cheerio.load(html);
    const partsOf = (selector: string) => extractListFields($, $(selector).toArray() as Element[]);
    const titled = partsOf('li.cell:nth-child(even)').map((field) => (field.name === 'url' ? { ...field, selector: 'a[href]' } : field));
    const fields = [...titled, ...partsOf('li.cell:nth-child(odd)').filter((field) => field.name === 'description')];
    return extractToolData(html, toolFor('li.cell', fields), PAGE, {}).items;
  };

  it('count once when one of them only repeats the link', () => {
    expect(titlesOf(cells(times(5, (n) => pair(n)).join('')))).toEqual(times(5, (n) => `Story ${n}`));
  });

  it('count twice when the one without a title says something of its own', () => {
    expect(cells(times(5, (n) => pair(n, `<p>Seen ${n}00 times by readers of the paper edition</p>`)).join(''))).toHaveLength(10);
  });
});

describe('the title of a forum row', () => {
  it('is its topic, not the second name of an author', () => {
    const row = (n: number) =>
      `<li class="row"><span class="author-name">Writer ${n}</span><a class="topic-permalink" href="/topic/${n}">How do I fix fault ${n}?</a><span class="last-by"><a class="author-name" href="/u/${n}">Helper ${n}</a></span></li>`;
    const items = itemsOf(`<ul>${times(6, row).join('')}</ul>`, 'li.row');

    expect(titlesOf(items)).toEqual(times(6, (n) => `How do I fix fault ${n}?`));
    expect(columnsOf(items)).toContainEqual(times(6, (n) => `Helper ${n}`));
  });
});

describe('parts that only some items mark', () => {
  it('reads the line every item has, not a marked one some items put before it', () => {
    const firm = (n: number) =>
      `<li class="firm"><h3><a href="/firm/${n}">Firm ${n}</a></h3>${n % 3 === 1 ? `<p class="meta inset">Once called ${n}</p>` : ''}<p class="meta">Number ${n}</p><p>${n} Long Street</p></li>`;
    const columns = columnsOf(itemsOf(`<ul>${times(9, firm).join('')}</ul>`, 'li.firm'));

    expect(columns).toContainEqual(times(9, (n) => `Number ${n}`));
    expect(columns).toContainEqual(times(9, (n) => `${n} Long Street`));
  });

  it('returns no second field that only repeats the title', () => {
    const tile = (n: number) => `<li class="tile"><h3><a href="/tile/${n}">Tile ${n}</a></h3><p>About tile ${n} in a line</p></li>`;
    const $ = cheerio.load(page(`<ul>${times(6, tile).join('')}</ul>`));
    const tiles = $('li.tile').toArray() as Element[];
    const own = extractListFields($, tiles);
    const again: FieldRecipe = { ...own[0], name: 'sku', selector: 'li.tile:nth-child(n+2) h3' };

    expect(own[0].name).toBe('title');
    expect(withNearbyFields($, PAGE, tiles, [...own, again])).toEqual(own);
  });
});

describe('an exported server', () => {
  it('returns of a page what the app returns of it', async () => {
    const row = (n: number, attrs = '') =>
      `<li class="row"${attrs}><h3><a href="/row/${n}">Row ${n}</a></h3><a class="topic" href="/topic/${n}"><span class="sr-only">Category: </span>Topic ${n}</a><div class="fare"><div>Day ${n}</div><div><span>£</span><span>${n}7</span></div></div></li>`;
    const groups = (rows: string[]) => `<section data-day="Fri 1 May"><h2>Early</h2><ul>${rows.slice(0, 3).join('')}</ul></section><section data-day="Sat 2 May"><h2>Late</h2><ul>${rows.slice(3).join('')}</ul></section>`;
    const html = page(groups([...times(6, (n) => row(n)), `<template>${row(7)}</template>`, row(8, ' hidden')]));
    const server = http.createServer((_, res) => res.setHeader('content-type', 'text/html').end(html));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const outDir = await fsp.mkdtemp(path.resolve('dist', 'export-test-'));
    const client = new Client({ name: 'test', version: '1.0.0' });

    try {
      const $ = cheerio.load(page(groups(times(6, (n) => row(n)))));
      const rows = $('li.row').toArray() as Element[];
      const found = withNearbyFields($, `${origin}/`, rows, extractListFields($, rows));
      const tool = { ...toolFor('li.row', [...found, { ...found[0], name: 'fare', selector: 'div.fare' }]), urlTemplate: `${origin}/` };
      const now = new Date().toISOString();
      const site: SiteBlueprint = {
        id: 'site',
        slug: 'rows',
        name: 'Rows',
        url: `${origin}/`,
        origin,
        description: 'rows',
        status: 'healthy',
        version: 1,
        allowLocalhost: true,
        tools: [tool],
        createdAt: now,
        updatedAt: now,
      };
      await writePortableExportToDir(site, outDir);
      await client.connect(
        new StdioClientTransport({ command: process.execPath, args: [path.join(outDir, 'server.mjs')], env: getDefaultEnvironment() }),
      );
      const result = await client.callTool({ name: tool.name, arguments: {} });
      const answer = JSON.parse((result.content as { text: string }[])[0].text);
      const own = extractToolData(html, tool, `${origin}/`, {}).items;

      expect(own.map((item) => [item.title, item.fare])).toEqual(times(6, (n) => [`Row ${n}`, `Day ${n} £${n}7`]));
      expect(columnsOf(own)).toContainEqual(times(6, (n) => `Topic ${n}`));
      expect(own.map((item) => [item.section, item.date])).toEqual(times(6, (n) => (n <= 3 ? ['Early', 'Fri 1 May'] : ['Late', 'Sat 2 May'])));
      expect(answer.data).toEqual(own);
    } finally {
      await client.close();
      await new Promise((resolve) => server.close(resolve));
      await fsp.rm(outDir, { recursive: true, force: true });
    }
  }, 60000);
});
