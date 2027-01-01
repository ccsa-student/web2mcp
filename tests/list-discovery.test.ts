import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import * as cheerio from 'cheerio';
import type { Element } from 'domhandler';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/server/app.js';
import { discoverSite } from '../src/server/discovery/discoverSite.js';
import { analyzeDomForTools, buildGroupSelector } from '../src/server/discovery/domAnalyzer.js';
import { detectRepeatingCollections } from '../src/server/discovery/domCollectionDetector.js';
import { extractListFields } from '../src/server/discovery/domFieldExtractor.js';
import { closeHeadlessBrowser, fetchPage } from '../src/server/discovery/fetcher.js';
import { inferValueType } from '../src/server/discovery/fingerprint.js';
import { extractStructuredData } from '../src/server/discovery/structuredExtractor.js';
import { extractToolData } from '../src/server/healing/contractValidator.js';
import { createBlueprintStore } from '../src/server/store/blueprintStore.js';
import { api } from '../src/web/api/client.js';

const PAGE = 'https://shop.example/';

const times = <T>(count: number, each: (n: number) => T): T[] => Array.from({ length: count }, (_, i) => each(i + 1));
const page = (body: string) => `<!doctype html><html><body>${body}</body></html>`;

function listsOf(html: string): { description: string; selector: string; items: Record<string, unknown>[] }[] {
  const $ = cheerio.load(html);
  return analyzeDomForTools($, PAGE, extractStructuredData($, PAGE))
    .filter((tool) => tool.kind === 'collection')
    .map((tool) => ({
      description: tool.description,
      selector: tool.containerSelector ?? '',
      items: extractToolData(html, tool, PAGE, {}, $).items,
    }));
}

const titlesOf = (list: { items: Record<string, unknown>[] }) => list.items.map((item) => item.title);

const product = (n: number, extra = '') =>
  `<li class="product"><h3><a href="/product/${n}">Widget ${n}</a></h3><p class="price">$${n}9.00</p>${extra}</li>`;
const widgets = times(6, (n) => `Widget ${n}`);

describe('lists a page offers', () => {
  it('offers a second list of the page as a tool of its own', () => {
    const reviews = times(
      5,
      (n) => `<article class="review"><h4>Review ${n}</h4><p>Reviewer ${n} found the build solid and the delivery quick.</p></article>`,
    );
    const lists = listsOf(
      page(`<main><ul class="products">${times(6, (n) => product(n)).join('')}</ul><section class="reviews">${reviews.join('')}</section></main>`),
    );

    expect(lists).toHaveLength(2);
    expect(titlesOf(lists[0])).toEqual(widgets);
    expect(titlesOf(lists[1])).toEqual(times(5, (n) => `Review ${n}`));
    expect(lists[1].description).toContain('Another list on https://shop.example/, starting with "Review 1');
  });

  it('offers neither the parts of a listed item nor a list of under five items', () => {
    const parts = (n: number) =>
      `<div class="specs"><div class="spec"><h5>Weight</h5><p>${n} kilograms with the stand</p></div><div class="spec"><h5>Width</h5><p>${n}0 centimetres across</p></div></div>`;
    const offices = times(
      4,
      (n) => `<article class="office"><h4>Office ${n}</h4><p>Open on weekdays from nine until five, floor ${n}.</p></article>`,
    );
    const html = page(
      `<main><ul class="products">${times(6, (n) => product(n, parts(n))).join('')}</ul><section class="offices">${offices.join('')}</section></main>`,
    );

    const candidates = detectRepeatingCollections(cheerio.load(html), PAGE).map((group) => group.containerSelector);
    expect(candidates).toContain('.spec');
    expect(candidates).toContain('.office');
    expect(listsOf(html).map(titlesOf)).toEqual([widgets]);
  });

  it('leaves a cookie notice out of the lists', () => {
    const purposes = times(
      6,
      (n) => `<div class="purpose"><h4>Purpose ${n}</h4><p>We store a small file for purpose ${n}.</p></div>`,
    );
    const story = times(12, (n) => `<p>Paragraph ${n} of the shop's own story, long enough to be the bulk of what the page says.</p>`);
    const lists = listsOf(
      page(
        `<div class="cookie-banner">${purposes.join('')}</div><main>${story.join('')}<ul class="products">${times(6, (n) => product(n)).join('')}</ul></main>`,
      ),
    );

    expect(lists.map(titlesOf)).toEqual([widgets]);
  });

  it('finds the list inside a wrapper that is named like a sidebar but holds the page', () => {
    const lists = listsOf(page(`<div class="layout-sidebar"><ul class="products">${times(6, (n) => product(n)).join('')}</ul></div>`));

    expect(lists.map(titlesOf)).toEqual([widgets]);
  });
});

describe('lists made from links', () => {
  const headlines = (html: string) => listsOf(html).find((list) => list.description.startsWith('Linked headings across'));
  const entries = (html: string) => listsOf(html).find((list) => list.description.startsWith('Links inside each item'));
  const story = (n: number) =>
    `<h3><a href="/story/${n}">Story ${n}</a></h3><p>What happened in story ${n}, told in a sentence or two.</p>`;
  const column = (n: number) => `<article class="column">${story(n)}</article>`;

  it('offers the linked headings of a page whose stories sit in differently built blocks', () => {
    const html = page(
      `<header><h2><a href="/">The Daily</a></h2></header><main><h2><a href="#latest">Latest</a></h2>
      <section class="lead"><div class="hero">${story(1)}</div></section>
      <div class="columns">${times(6, (n) => column(n + 1)).join('')}</div>
      <ol>${times(4, (n) => `<li><h4><a href="/story/${n + 7}">Story ${n + 7}</a></h4></li>`).join('')}</ol>
      <table>${times(2, (n) => `<tr><td><img src="/s${n}.png" alt=""></td><td>${story(n + 11)}</td></tr>`).join('')}</table></main>`,
    );

    expect(headlines(html)?.items).toEqual(
      times(13, (n) => ({ title: `Story ${n}`, url: `https://shop.example/story/${n}`, category: 'Latest' })),
    );
  });

  it('offers no linked headings when one list already holds most of them', () => {
    const html = page(
      `<main><div class="columns">${times(8, column).join('')}</div><div class="more">${story(9)}</div></main>`,
    );

    expect(listsOf(html).map((list) => list.items.length)).toEqual([8]);
  });

  it('offers no linked headings when a list has more items than there are headings', () => {
    const fact = (n: number) => `<li class="fact"><b>Fact ${n}</b><p>A plain sentence about fact number ${n} of the shop.</p></li>`;
    const html = page(
      `<main><ul class="facts">${times(8, fact).join('')}</ul><div class="picks">${times(3, (n) => `<div class="pick">${story(n)}</div>`).join('')}</div>
      <ol>${times(3, (n) => `<li><h4><a href="/story/${n + 3}">Story ${n + 3}</a></h4></li>`).join('')}</ol></main>`,
    );

    expect(headlines(html)).toBeUndefined();
    expect(listsOf(html).map((list) => list.items.length)).toContain(8);
  });

  const stayingHeadlines = (html: string) =>
    listsOf(html).find((list) => list.description.startsWith('Linked headings that lead to other pages of this site'));
  const tile = (href: string, title: string) =>
    `<article class="tile"><h3><a href="${href}">${title}</a></h3><p>${title}, as its tile tells it in a sentence.</p></article>`;
  const guide = (n: number) => tile(n % 2 ? `/guide/${n}` : `https://shop.example/guide/${n}`, `Guide ${n}`);
  const dealLink = (n: number) => (n % 2 ? `https://deals.example/offer/${n}` : `//deals.example/offer/${n}`);
  const deal = (n: number) => tile(dealLink(n), `Deal ${n}`);
  const partners = `<ul class="partners">${times(5, (n) => `<li><h4><a href="${dealLink(n)}">Deal ${n}</a></h4></li>`).join('')}</ul>`;
  const guides = (count: number) => times(count, (n) => ({ title: `Guide ${n}`, url: `https://shop.example/guide/${n}` }));

  it('offers the linked headings that stay on the site when a list mixes them with ones that lead elsewhere', () => {
    const html = page(`<main><div class="grid">${times(7, guide).join('')}${times(5, deal).join('')}</div></main>`);

    expect(stayingHeadlines(html)?.items).toEqual(
      guides(7).map((item) => ({ ...item, description: `${item.title}, as its tile tells it in a sentence.` })),
    );
  });

  it('offers them when no list holds most of them', () => {
    const html = page(
      `<main><div class="grid">${times(6, guide).join('')}</div>
      <ol>${times(4, (n) => `<li><h4><a href="/guide/${n + 6}">Guide ${n + 6}</a></h4></li>`).join('')}</ol>
      <table>${times(4, (n) => `<tr><td><img src="/g${n}.png" alt=""></td><td><h3><a href="/guide/${n + 10}">Guide ${n + 10}</a></h3></td></tr>`).join('')}</table>${partners}</main>`,
    );

    expect(stayingHeadlines(html)?.items).toEqual(guides(14));
  });

  it('offers no such list when a list already holds just the headings that stay', () => {
    const html = page(`<main><div class="grid">${times(8, guide).join('')}</div>${partners}</main>`);

    expect(stayingHeadlines(html)).toBeUndefined();
    expect(listsOf(html).map(titlesOf)).toContainEqual(titlesOf({ items: guides(8) }));
  });

  it('offers no such list when fewer than five headings stay or fewer than five lead elsewhere', () => {
    const mixed = (stay: number, leave: number) =>
      page(`<main><div class="grid">${times(stay, guide).join('')}${times(leave, deal).join('')}</div></main>`);

    expect(stayingHeadlines(mixed(7, 4))).toBeUndefined();
    expect(stayingHeadlines(mixed(4, 7))).toBeUndefined();
  });

  const prize = (n: number, links: string) =>
    `<div class="prize"><h3>Prize of year ${n}</h3><div class="winners">${links}</div><p>Given for the work of year ${n}.</p></div>`;
  const prizes = (links: (n: number) => string) => page(`<main>${times(6, (n) => prize(n, links(n))).join('')}</main>`);
  const winner = (id: string) => `<a class="winner" href="/people/${id}">Person ${id}</a>`;

  it('offers the links inside the items when every item holds several, each with a page of its own', () => {
    const list = entries(prizes((n) => winner(`${n}a`) + winner(`${n}b`)));

    expect(list?.selector).toBe('a.winner[href]');
    expect(list?.items).toEqual(
      times(6, (n) => [`${n}a`, `${n}b`]).flat().map((id) => ({
        title: `Person ${id}`,
        url: `https://shop.example/people/${id}`,
        category: `Prize of year ${id[0]}`,
        field_1: `Given for the work of year ${id[0]}.`,
      })),
    );
  });

  it('offers no links inside the items when they are one per item, repeat, or leave the site', () => {
    const tag = (n: number) => `<a class="winner" href="/topics/${n % 2}">Topic ${n % 2}</a>`;
    const source = (id: string) => `<a class="winner" href="https://other.example/people/${id}">Person ${id}</a>`;

    expect(entries(prizes((n) => winner(`${n}a`)))).toBeUndefined();
    expect(entries(prizes((n) => tag(n) + tag(n + 1)))).toBeUndefined();
    expect(entries(prizes((n) => source(`${n}a`) + source(`${n}b`)))).toBeUndefined();
    expect(listsOf(prizes((n) => winner(`${n}a`))).map((list) => list.items.length)).toEqual([6]);
  });
});

describe('items of a list', () => {
  it('pairs a linked term with its definition in a definition list', () => {
    const papers = times(
      5,
      (n) =>
        `<dt><a href="/abs/2401.0000${n}">arXiv:2401.0000${n}</a> [<a href="/pdf/2401.0000${n}">pdf</a>]</dt>` +
        `<dd><div class="list-title">A study of list number ${n} on the open web</div><div class="list-authors">Author ${n}</div></dd>`,
    );
    const [list] = listsOf(page(`<main><dl id="articles">${papers.join('')}</dl></main>`));

    expect(list.items.map((item) => [item.title, item.url])).toEqual(
      times(5, (n) => [`A study of list number ${n} on the open web`, `https://shop.example/abs/2401.0000${n}`]),
    );
  });

  it('keeps the definitions as the items when the terms carry no link', () => {
    const terms = times(
      5,
      (n) => `<dt>Term ${n}</dt><dd><p>The meaning of term number ${n}, written out in a full sentence.</p></dd>`,
    );
    const [list] = listsOf(page(`<main><dl id="glossary">${terms.join('')}</dl></main>`));

    expect(list.selector).toBe('#glossary > dd');
    expect(list.items).toHaveLength(5);
  });

  it('takes the link that differs per item when the first link is the same for all', () => {
    const cards = times(
      6,
      (n) =>
        `<div class="card"><h3>Laptop ${n}</h3><img src="/img/${n}.png"><p class="chip">Chip M${n}</p><p class="memory">${n * 8} GB memory</p>` +
        `<p class="storage">${n * 128} GB storage</p><span class="colour">Colour ${n}</span><span class="weight">${n}.2 kg</span>` +
        `<span class="screen">1${n} inch screen</span><span class="battery">${n + 10} hours</span>` +
        `<a class="finance" href="/finance">Financing</a><a class="buy" href="/buy/laptop-${n}">Buy</a></div>`,
    );
    const $ = cheerio.load(page(`<main><div class="shelf">${cards.join('')}</div></main>`));
    const containers = $('.card').toArray();
    const url = extractListFields($, containers).find((field) => field.name === 'url');

    expect(containers.map((card) => $(card).find(url?.selector ?? 'none').attr('href'))).toEqual(
      times(6, (n) => `/buy/laptop-${n}`),
    );
  });

  it('does not read text that starts with a slash as a link', () => {
    expect(inferValueType(['/mo.', '/mo.', '/yr.'])).toBe('text');
    expect(inferValueType(['/buy/a', '/buy/b', '/buy/c'], { attribute: 'href' })).toBe('url');
  });
});

describe('groups of look-alike elements', () => {
  const only = ($: cheerio.CheerioAPI, elements: Element[]) => {
    const { primary } = buildGroupSelector($, elements);
    return { primary, selected: $(primary).toArray() };
  };

  it('tells one kind of card from another under a shared wrapper class', () => {
    const $ = cheerio.load(
      page(
        `<div class="shelf">${times(6, (n) => `<div class="slot"><div class="hero-card"><h3>Hero ${n}</h3></div></div>`).join('')}</div>` +
          `<div class="shelf">${times(8, (n) => `<div class="slot"><div class="promo-card"><h3>Promo ${n}</h3></div></div>`).join('')}</div>`,
      ),
    );
    const heroes = $('.slot').toArray().slice(0, 6);

    expect(only($, heroes)).toEqual({ primary: '.slot:has(> .hero-card)', selected: heroes });
  });

  it('leaves unlinked look-alikes out of a group of linked rows', () => {
    const $ = cheerio.load(
      page(
        `<div class="calendar">${times(3, (n) => `<a class="day"><span>${n}</span></a>`).join('')}` +
          `${times(6, (n) => `<a class="day" href="/fares/${n}"><span>Day ${n}</span><span>£${n}0.00</span></a>`).join('')}</div>`,
      ),
    );
    const linked = $('a.day[href]').toArray();

    expect(only($, linked)).toEqual({ primary: 'a.day[href]', selected: linked });
  });

  const groupOf = (html: string, selector: string) => {
    const $ = cheerio.load(html);
    const wanted = $(selector).toArray() as Element[];
    return detectRepeatingCollections($, PAGE).some(
      (group) => group.elements.length === wanted.length && wanted.every((el) => group.elements.includes(el)),
    );
  };

  it('counts a link made of two or more text parts as a row', () => {
    const rows = times(
      8,
      (n) =>
        `<a class="row" href="/changes/${n}"><div>Adds field number ${n} to the payments object</div><div>Payments</div><div>Breaking change</div></a>`,
    );

    expect(groupOf(page(`<main><div class="rows">${rows.join('')}</div></main>`), 'a.row')).toBe(true);
  });

  it('keeps items together when one of their classes varies', () => {
    const variants = ['story', 'story story--wide', 'story story--dark'];
    const stories = times(
      9,
      (n) => `<div class="${variants[n % 3]}"><h3><a href="/news/story-${n}">Story ${n}</a></h3><p>What happened in story number ${n}.</p></div>`,
    );

    expect(groupOf(page(`<main><div class="feed">${stories.join('')}</div></main>`), '.story')).toBe(true);
  });

  it('joins rows of tables that share their headings', () => {
    const table = (from: number) =>
      `<table><thead><tr><th>Name</th><th>Country</th><th>Founded</th></tr></thead><tbody>${times(
        4,
        (n) => `<tr><td>Company ${from + n}</td><td>Country ${from + n}</td><td>19${from + n}0</td></tr>`,
      ).join('')}</tbody></table>`;

    expect(groupOf(page(`<main><h2>A to M</h2>${table(0)}<h2>N to Z</h2>${table(4)}</main>`), 'tbody > tr')).toBe(true);
  });

  it('joins same-styled items that sit under different parents', () => {
    const column = (from: number) =>
      `<div class="column">${times(
        3,
        (n) => `<div class="tile"><h3><a href="/guides/${from + n}">Guide ${from + n}</a></h3><p>What guide ${from + n} covers.</p></div>`,
      ).join('')}</div>`;

    expect(groupOf(page(`<main><div class="grid">${column(0)}${column(3)}${column(6)}</div></main>`), '.tile')).toBe(true);
  });
});

describe('what counts as an item', () => {
  it('reads one-cell table rows that hold cards as a list', () => {
    const rows = times(
      6,
      (n) => `<tr><td><h3><a href="/talks/${n}">Talk ${n}</a></h3><p>Speaker ${n} on the subject of talk ${n}.</p></td></tr>`,
    );
    const lists = listsOf(page(`<main><table><tbody>${rows.join('')}</tbody></table></main>`));

    expect(lists.map(titlesOf)).toEqual([times(6, (n) => `Talk ${n}`)]);
  });

  it('does not take page-sized blocks for items', () => {
    const block = (name: string) =>
      `<div class="block"><h2>${name}</h2>${times(2001, (n) => `<span>${name} ${n}</span>`).join('')}</div>`;
    const $ = cheerio.load(page(`<main>${block('Alpha')}${block('Beta')}${block('Gamma')}</main>`));
    const blocks = $('.block').toArray();

    expect(detectRepeatingCollections($, PAGE).filter((group) => group.elements.some((el) => blocks.includes(el)))).toEqual([]);
  });
});

describe('pages that need a browser', () => {
  const fares = (fillWhen: string) =>
    page(
      `<ul id="fares">${times(6, () => '<li class="fare"><span class="skeleton"></span></li>').join('')}</ul><div style="height: 3000px"></div><script>
        const fill = () => document.querySelectorAll('.fare').forEach((fare, at) => { fare.innerHTML = '<b>Fare ' + (at + 1) + '</b>'; });
        ${fillWhen}
      </script>`,
    );
  const slowFares = fares('setTimeout(fill, 4500);');
  const scrollFares = fares(`addEventListener('scroll', () => setTimeout(fill, 1500), { once: true });`);
  const hiddenPlaceholders = page(
    `${times(6, () => '<span class="skeleton" hidden></span>').join('')}<p id="state">early</p><script>
      setTimeout(() => { document.querySelector('#state').textContent = 'late'; }, 4000);
    </script>`,
  );
  const unfinishedRequest = `<script>fetch('/never');</script>`;
  const lateCode = page(
    `<ul>${times(6, () => '<li class="fare"></li>').join('')}</ul>${unfinishedRequest}<script>
      document.head.append(Object.assign(document.createElement('script'), { src: '/late.js' }));
    </script>`,
  );
  const fillFares = `document.querySelectorAll('.fare').forEach((fare, at) => { fare.textContent = 'Fare ' + (at + 1); });`;
  const lateData = page(
    `<ul>${times(6, () => '<li class="fare"></li>').join('')}</ul>${unfinishedRequest}<script>
      setTimeout(() => fetch('/late-data').then(() => { ${fillFares} }), 3000);
    </script>`,
  );
  const onlyDataLeft = page(
    `${unfinishedRequest}<p>Everything but one data request has finished.</p><p id="state">early</p><script>
      setTimeout(() => { document.querySelector('#state').textContent = 'late'; }, 8000);
    </script>`,
  );
  const manyParts = page(
    `<p id="state">loading</p><script>
      Promise.all(Array.from({ length: 20 }, (_, n) => fetch('/part?' + n))).then(() => {
        document.querySelector('#state').textContent = 'all 20 parts loaded';
      });
    </script>`,
  );
  const partsAtOnce = { now: 0, most: 0 };
  const server = http.createServer((req, res) => {
    if (req.url?.startsWith('/part?')) {
      partsAtOnce.most = Math.max(partsAtOnce.most, ++partsAtOnce.now);
      return void setTimeout(() => res.end(String(partsAtOnce.now--)), 300);
    }
    if (req.url === '/many-parts') return res.end(manyParts);
    if (req.url === '/never') return;
    if (req.url === '/late.js') return void setTimeout(() => res.end(fillFares), 4000);
    if (req.url === '/late-data') return void setTimeout(() => res.end('{}'), 3000);
    res.writeHead(200, { 'content-type': 'text/html' });
    if (req.url === '/late-code') return res.end(lateCode);
    if (req.url === '/only-data-left') return res.end(onlyDataLeft);
    if (req.url === '/late-data-page') return res.end(lateData);
    if (req.url === '/fares') return res.end(slowFares);
    if (req.url === '/scroll-fares') return res.end(scrollFares);
    if (req.url === '/hidden') return res.end(hiddenPlaceholders);
    res.end(
      page(
        `<job-board></job-board><script>
          customElements.define('job-board', class extends HTMLElement {
            connectedCallback() {
              const root = this.attachShadow({ mode: 'open' });
              root.innerHTML = [1, 2, 3].map((n) => '<article class="job"><h3>Shadow job ' + n + '</h3></article>').join('');
            }
          });
        </script>`,
      ),
    );
  });

  beforeAll(() => new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve)));

  afterAll(async () => {
    await closeHeadlessBrowser();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  it('reads what a page draws inside its web components', async () => {
    const { port } = server.address() as { port: number };

    const fetched = await fetchPage(`http://127.0.0.1:${port}/`, { allowLocalhost: true, useHeadless: true });
    const $ = cheerio.load(fetched.html);

    expect($('job-board > [data-shadow-root] > article.job h3').toArray().map((el) => $(el).text())).toEqual([
      'Shadow job 1',
      'Shadow job 2',
      'Shadow job 3',
    ]);
  }, 60_000);

  const inBrowser = async (path: string, timeoutMs = 8000) => {
    const { port } = server.address() as { port: number };
    const fetched = await fetchPage(`http://127.0.0.1:${port}${path}`, { allowLocalhost: true, useHeadless: true, timeoutMs });
    return cheerio.load(fetched.html);
  };

  it('waits for loading placeholders to be filled in for as long as the time limit allows', async () => {
    const $ = await inBrowser('/fares');

    expect($('.fare').toArray().map((el) => $(el).text())).toEqual(times(6, (n) => `Fare ${n}`));
  }, 60_000);

  it('waits for placeholders that are filled in once the page is scrolled', async () => {
    const $ = await inBrowser('/scroll-fares');

    expect($('.fare').toArray().map((el) => $(el).text())).toEqual(times(6, (n) => `Fare ${n}`));
  }, 60_000);

  it('does not wait for placeholders the page keeps hidden', async () => {
    const $ = await inBrowser('/hidden');

    expect($('#state').text()).toBe('early');
  }, 60_000);

  it('waits for a script that is still loading when the network has not gone quiet', async () => {
    const $ = await inBrowser('/late-code');

    expect($('.fare').toArray().map((el) => $(el).text())).toEqual(times(6, (n) => `Fare ${n}`));
  }, 60_000);

  it('asks one host for at most six things at a time', async () => {
    const $ = await inBrowser('/many-parts');

    expect($('#state').text()).toBe('all 20 parts loaded');
    expect(partsAtOnce.most).toBe(6);
  }, 60_000);

  it('waits for a data request that began shortly before', async () => {
    const $ = await inBrowser('/late-data-page', 12_000);

    expect($('.fare').toArray().map((el) => $(el).text())).toEqual(times(6, (n) => `Fare ${n}`));
  }, 60_000);

  it('does not wait for a data request that never finishes', async () => {
    const $ = await inBrowser('/only-data-left', 12_000);

    expect($('#state').text()).toBe('early');
  }, 60_000);

  const shelf = (name: string, count: number) =>
    `<section class="${name}">${times(
      count,
      (n) => `<article class="${name}-item"><h3><a href="/${name}/${n}">${name} ${n}</a></h3><p>About ${name} number ${n}, in a sentence.</p></article>`,
    ).join('')}</section>`;
  const placeholders = times(5, () => '<span class="skeleton"></span>').join('');
  const plainPage = page(`<main>${shelf('deal', 6)}${shelf('guide', 6)}${shelf('store', 6)}${placeholders}</main>`);
  const browserPage = page(`<main>${shelf('fare', 24)}</main>`);

  const discover = (plain: string, browser = browserPage) =>
    discoverSite({
      url: 'https://fares.example/',
      name: 'Fares',
      maxRetries: 0,
      skipLinkedDetail: true,
      lookupImpl: (async () => [{ address: '93.184.216.34', family: 4 }]) as never,
      fetchImpl: (async () => new Response(plain, { status: 200, headers: { 'content-type': 'text/html' } })) as never,
      headlessAdapter: { fetchHtml: async (url) => ({ html: browser, finalUrl: url, statusCode: 200 }) },
    });

  it('opens the browser for a page with loading placeholders and keeps the fuller list', async () => {
    const blueprint = await discover(plainPage);
    const lists = blueprint.tools.filter((tool) => tool.kind === 'collection');

    expect(lists.map((tool) => tool.containerSelector)).toEqual(['.fare-item']);
    expect(lists[0].baselineSampleCount).toBe(24);
  });

  it('stays on the plain page when nothing on it is still loading', async () => {
    const blueprint = await discover(plainPage.replace(placeholders, ''));
    const lists = blueprint.tools.filter((tool) => tool.kind === 'collection');

    expect(lists.slice(0, 3).map((tool) => tool.containerSelector)).toEqual(['.deal-item', '.guide-item', '.store-item']);
    expect(lists.slice(3).map((tool) => tool.name)).toEqual(['list_headlines']);
  });

  it('takes the page of the browser when it brings a list the plain page was still loading, however short', async () => {
    const shown = page(`<main>${shelf('deal', 5)}${shelf('guide', 5)}${shelf('store', 5)}${shelf('fare', 5)}</main>`);
    const blueprint = await discover(plainPage, shown);

    expect(blueprint.tools.map((tool) => tool.containerSelector)).toContain('.fare-item');
  });

  it('keeps the plain page when the browser shows the same lists, only shorter', async () => {
    const blueprint = await discover(plainPage, page(`<main>${shelf('deal', 5)}${shelf('guide', 5)}${shelf('store', 5)}</main>`));

    expect(blueprint.tools.find((tool) => tool.containerSelector === '.deal-item')?.baselineSampleCount).toBe(6);
  });

  it('does not let the linked headings of the plain page outweigh a fuller list from the browser', async () => {
    const blueprint = await discover(plainPage, page(`<main>${shelf('fare', 15)}</main>`));
    const lists = blueprint.tools.filter((tool) => tool.kind === 'collection');

    expect(lists.map((tool) => tool.containerSelector)).toEqual(['.fare-item']);
  });
});

describe('the rows of a list', () => {
  const day = (n: number, cls = 'day') => `<a class="${cls}" href="/fare/${n}"><span class="when">${n}</span><div class="price">£${n % 2 ? `${n}` : `${n}0.50`}</div></a>`;

  it('include the short ones among longer ones of the same kind', () => {
    const $ = cheerio.load(page(`<main><div class="calendar">${times(16, (n) => day(n + 9)).join('')}</div></main>`));
    const [fares] = detectRepeatingCollections($, PAGE);

    expect(fares.elements.map((el) => el.attribs.href)).toEqual(times(16, (n) => `/fare/${n + 9}`));
  });

  it('do not include short ones of another kind', () => {
    const [fares] = listsOf(page(`<main><div class="calendar">${times(16, (n) => day(n + 9, n % 2 ? 'day' : 'gap')).join('')}</div></main>`));

    expect(fares.items.map((item) => item.url)).toEqual(times(8, (n) => `https://shop.example/fare/${n * 2 + 8}`));
  });
  it('leave out the lines that only head a part of a table', () => {
    const row = (n: number) => `<tr><td><a href="/domain/${n}">Domain ${n}</a></td><td>Registered by firm ${n}</td></tr>`;
    const head = (name: string) => `<tr><td colspan="2">${name}</td></tr>`;
    const html = page(`<table id="all"><tbody>${head('Latin')}${times(6, row).join('')}${head('Greek')}${row(7)}</tbody></table>`);
    const [table] = listsOf(html);

    expect(table.items.map((item) => item.url)).toEqual(times(7, (n) => `https://shop.example/domain/${n}`));
  });

  it('include those the page wraps whole in a link', () => {
    const person = (n: number) => `<li><img src="/face/${n}.jpg" alt=""><div>Person ${n}</div><p>Person ${n} works on subject ${n} with the team</p></li>`;
    const team = (from: number, wrap: (row: string, n: number) => string) =>
      `<section class="team"><h2>Team ${from}</h2><ul>${times(6, (n) => wrap(person(from + n), from + n)).join('')}</ul></section>`;
    const html = page(`<main>${team(0, (row, n) => `<a href="/person/${n}">${row}</a>`)}${team(6, (row) => row)}${team(12, (row) => row)}</main>`);
    const everyone = listsOf(html).map((list) => list.items.map((item) => JSON.stringify(item).match(/Person \d+/)?.[0]));

    expect(everyone).toContainEqual(times(18, (n) => `Person ${n}`));
  });
});

describe('a plain page set against what a browser shows', () => {
  const news = (from: number, count: number) =>
    times(count, (n) => `<article class="news"><h3><a href="/news/${from + n}">Story number ${from + n}</a></h3><p>What happened on day ${from + n} of the fair</p></article>`).join('');
  const discover = async (browser: string, compareWithBrowser?: boolean) => {
    const opened: string[] = [];
    const blueprint = await discoverSite({
      url: PAGE,
      name: 'Shop',
      maxRetries: 0,
      skipLinkedDetail: true,
      compareWithBrowser,
      lookupImpl: (async () => [{ address: '93.184.216.34', family: 4 }]) as never,
      fetchImpl: (async () => new Response(page(`<main>${news(0, 10)}</main>`), { status: 200, headers: { 'content-type': 'text/html' } })) as never,
      headlessAdapter: {
        fetchHtml: async (url) => {
          opened.push(url);
          return { html: page(`<main>${browser}</main>`), finalUrl: url, statusCode: 200 };
        },
      },
    });
    const list = blueprint.tools.find((tool) => tool.kind === 'collection');
    return { opened: opened.length, usesBrowser: blueprint.useHeadless === true, items: list?.baselineSampleCount };
  };

  it('gives way to the browser where the browser hides half of its list', async () => {
    expect(await discover(news(0, 5), true)).toEqual({ opened: 1, usesBrowser: true, items: 5 });
  });

  it('stays where the browser shows the whole list', async () => {
    expect(await discover(news(0, 10), true)).toEqual({ opened: 1, usesBrowser: false, items: 10 });
  });

  it('stays where the browser was sent to another page', async () => {
    expect(await discover(news(50, 10), true)).toEqual({ opened: 1, usesBrowser: false, items: 10 });
  });

  it('stays where the browser shows the titles but no list of them', async () => {
    const line = times(5, (n) => `Story number ${n}`).join(', ');
    expect(await discover(`<p>${line}</p>${news(50, 2)}`, true)).toEqual({ opened: 1, usesBrowser: false, items: 10 });
  });

  it('is not compared unless asked', async () => {
    expect(await discover(news(0, 5))).toEqual({ opened: 0, usesBrowser: false, items: 10 });
  });
});

describe('a page as the browser hands it over', () => {
  const body = `<style>.off{display:none}.ghost{visibility:hidden}.back{visibility:visible}</style>
    <p id="plain">In sight</p><p id="off" class="off">Out of sight</p>
    <div id="ghost" class="ghost">Ghost<b id="back" class="back">Back in sight</b></div><p id="wholly" class="ghost">Wholly a ghost</p>
    <details id="closed"><summary>Question</summary><p id="answer">Answer</p></details>
    <div id="data" class="off"><script type="application/json">{"a":1}</script></div>
    <p id="language"></p><script>document.getElementById('language').textContent = navigator.language;</script>`;
  let server: http.Server;

  beforeAll(async () => {
    server = http.createServer((_, res) => res.setHeader('content-type', 'text/html').end(page(body)));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  });
  afterAll(async () => {
    await closeHeadlessBrowser();
    await new Promise((resolve) => server.close(resolve));
  });

  it('marks what its styles hide, keeps the rest, and is in English', async () => {
    const { port } = server.address() as { port: number };
    const { html } = await fetchPage(`http://127.0.0.1:${port}/`, { useHeadless: true, allowLocalhost: true });
    const $ = cheerio.load(html);

    expect($('[hidden]').toArray().map((el) => el.attribs.id)).toEqual(['off', 'wholly']);
    expect($('#language').text()).toBe('en-US');
  }, 60000);
});

describe('a site added in the Studio', () => {
  const askedWith = async (renderJs?: boolean) => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'web2mcp-studio-'));
    const asked: { useHeadless?: boolean; compareWithBrowser?: boolean }[] = [];
    const { app } = createApp({
      store: createBlueprintStore(dir),
      startWatchdog: false,
      hostGuardEnabled: false,
      discoverSiteFn: async (options) => {
        asked.push(options);
        throw new Error('far enough');
      },
    });
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as { port: number };
    const send = globalThis.fetch;
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) => send(`http://127.0.0.1:${port}${url}`, init));
    try {
      await expect(api.discoverSite({ url: PAGE, renderJs })).rejects.toThrow('far enough');
    } finally {
      vi.unstubAllGlobals();
      await new Promise((resolve) => server.close(resolve));
      await fsp.rm(dir, { recursive: true, force: true });
    }
    return asked.map(({ useHeadless, compareWithBrowser }) => ({ useHeadless, compareWithBrowser }));
  };

  it('leaves it to the app whether to open a browser, unless the box is ticked', async () => {
    expect(await askedWith()).toEqual([{ useHeadless: undefined, compareWithBrowser: true }]);
    expect(await askedWith(true)).toEqual([{ useHeadless: true, compareWithBrowser: true }]);
  });
});
