import { createHash } from 'node:crypto';
import * as cheerio from 'cheerio';
import type { CheerioAPI } from 'cheerio';
import type { Item } from './benchmark-grade.js';
import type { PagePair } from './benchmark-repair-grade.js';

type Edit = ($: CheerioAPI) => void;

interface Kind {
  page: string;
  url: string;
  rows: Item[];
  html: (rows: Item[]) => string;
  item: string;
  ordinary: Record<string, (row: Item, at: number) => Item>;
  edits: Record<string, Edit>;
}

const pick = (list: string[], at: number): string => list[at % list.length];
const slug = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, '-');
const list = (rows: Item[], render: (row: Item) => string): string => rows.map(render).join('\n');
const daysBack = (days: number): Date => new Date(Date.UTC(2026, 4, 30 - days));
const isoDate = (days: number): string => daysBack(days).toISOString().slice(0, 10);
const longDate = (days: number): string =>
  daysBack(days).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' });

const shell = (site: string, heading: string, body: string): string => `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>${heading} | ${site}</title>
<meta name="description" content="${heading} at ${site}"><meta property="og:site_name" content="${site}"></head>
<body>
<header class="site-header"><a class="logo" href="/">${site}</a>
<nav class="main-nav"><ul><li><a href="/about">About us</a></li><li><a href="/help">Help</a></li><li><a href="/contact">Contact</a></li></ul></nav></header>
<main class="content"><h1 class="page-title">${heading}</h1>
${body}
</main>
<aside class="sidebar"><h2>Newsletter</h2><p>One letter a month, no adverts.</p></aside>
<footer class="site-footer"><ul><li><a href="/terms">Terms</a></li><li><a href="/privacy">Privacy</a></li><li><a href="/imprint">Imprint</a></li></ul><p>© 2026 ${site}</p></footer>
</body></html>`;

const NEW_NAMES: Record<string, string> = {
  'page-title': 'top-line',
  'product-grid': 'goods',
  'product-card': 'goods-tile',
  'product-name': 'goods-label',
  photo: 'picture',
  brand: 'maker',
  buy: 'tile-foot',
  price: 'amount',
  rating: 'stars',
  add: 'basket-button',
  openings: 'vacancies',
  opening: 'vacancy',
  stories: 'feed',
  story: 'feed-entry',
  headline: 'entry-heading',
  meta: 'entry-info',
  byline: 'writer',
  published: 'stamp',
  teaser: 'lead',
  'event-list': 'agenda',
  event: 'agenda-row',
  'event-title': 'act',
  when: 'day',
  where: 'place',
  cost: 'ticket',
  note: 'hint',
  product: 'goods-page',
  description: 'about',
};
const NEW_TAGS: Record<string, string> = {
  h1: 'div', h2: 'div', h3: 'div', p: 'div', span: 'b', time: 'span', article: 'div', ul: 'div', li: 'div',
  table: 'div', thead: 'div', tbody: 'div', tr: 'div', th: 'div', td: 'div',
};

const renameClasses = ($: CheerioAPI, scope: string, rename: (name: string) => string): void => {
  $(scope).each((_, el) => {
    $(el).attr('class', ($(el).attr('class') ?? '').split(' ').map(rename).join(' '));
  });
};
const newNames = ($: CheerioAPI, scope = 'main [class]'): void =>
  renameClasses($, scope, (name) => NEW_NAMES[name] ?? name);
const hashedName = (name: string): string => `css-${createHash('sha256').update(name).digest('hex').slice(0, 6)}`;

const reverseParts = ($: CheerioAPI, scope: string): void => {
  $(scope).each((_, el) => {
    $(el).append($(el).children().toArray().reverse());
  });
};
const nestParts = ($: CheerioAPI, item: string): void => {
  $(item).each((_, el) => {
    const [first, ...rest] = $(el).children().toArray();
    const body = $('<div class="tile-body"><div class="tile-text"></div></div>');
    body.children().append(rest);
    $(el).append($('<div class="tile-head"></div>').append(first), body);
  });
};
const replaceShown = ($: CheerioAPI, scope: string, text: (at: number) => string, keep: string): void => {
  $(scope).each((at, el) => {
    const $holder = $(el).find('a').length > 0 ? $(el).find('a') : $(el);
    $(el).after(`<div class="${keep}">${$holder.html()}</div>`);
    $holder.text(text(at));
  });
};
const swapCells = ($: CheerioAPI, scope: string, from: number, to: number): void => {
  $(scope).each((_, el) => {
    const $cells = $(el).children();
    const moved = $cells.eq(from).html() ?? '';
    $cells.eq(from).html($cells.eq(to).html() ?? '');
    $cells.eq(to).html(moved);
  });
};

const GOODS = [
  'Oak Lamp', 'Pine Desk', 'Steel Chair', 'Glass Vase', 'Wool Rug', 'Clay Pot', 'Brass Bell', 'Linen Sheet',
  'Cork Mat', 'Iron Hook', 'Jute Bag', 'Silk Scarf', 'Felt Hat', 'Maple Bowl', 'Slate Tile', 'Bronze Cup',
  'Cedar Box', 'Cotton Towel', 'Marble Tray', 'Copper Pan', 'Birch Stool', 'Velvet Pillow', 'Rattan Basket', 'Ceramic Mug',
];
const shop: Kind = {
  page: 'shop',
  url: 'https://shop.example/products',
  rows: GOODS.map((title, at) => ({
    title,
    url: `https://shop.example/p/${slug(title)}`,
    brand: pick(['Nordhem', 'Alba', 'Kiso Works', 'Tallow'], at),
    price: `$${(20 + at * 3.5).toFixed(2)}`,
    ...(at % 3 ? { rating: `${(3.1 + (at % 17) / 10).toFixed(1)} out of 5` } : {}),
  })),
  html: (rows) =>
    shell('Hearth', 'All products', `<p class="count">${rows.length} products</p><div class="product-grid">${list(rows, (row) =>
      `<div class="product-card"><a class="photo" href="${row.url}"><img src="/img/${slug(String(row.title))}.jpg" alt=""></a><h3 class="product-name"><a href="${row.url}">${row.title}</a></h3><p class="brand">${row.brand}</p><div class="buy">${row.price ? `<span class="price">${row.price}</span>` : '<span class="stock">Sold out</span>'}</div>${row.rating ? `<div class="rating">${row.rating}</div>` : ''}<button class="add" type="button">Add to basket</button></div>`)}</div>`),
  item: '.product-card',
  ordinary: {
    'one brand for every item': (row) => ({ ...row, brand: 'Alba' }),
    'half the items sold out, without a price': ({ price, ...row }, at) => (at % 2 ? row : { ...row, price }),
  },
  edits: {
    'optional field under a new class name': ($) => newNames($, '.rating'),
    'every second price under a new class name': ($) => newNames($, '.product-card:nth-child(even) .price'),
    'old price in the place of the price': ($) =>
      replaceShown($, '.price', (at) => `$${(61 + at * 4.5).toFixed(2)}`, 'sale-price'),
    'same text in the place of every title': ($) => replaceShown($, '.product-name', () => 'Shop now', 'goods-heading'),
  },
};

const ROLES = [
  'Backend Engineer', 'Product Designer', 'Data Analyst', 'Office Manager', 'Support Lead', 'Sales Associate',
  'Security Engineer', 'Content Writer', 'Finance Partner', 'Mobile Developer', 'Recruiter', 'QA Engineer',
  'Platform Engineer', 'Legal Counsel', 'Brand Designer', 'Payroll Specialist', 'Research Scientist', 'Account Manager',
];
const jobs: Kind = {
  page: 'jobs table',
  url: 'https://jobs.example/openings',
  rows: ROLES.map((title, at) => ({
    title,
    url: `https://jobs.example/openings/${4100 + at * 7}`,
    department: pick(['Engineering', 'Design', 'Operations', 'Sales', 'Finance'], at),
    location: pick(['Berlin', 'Lisbon', 'Toronto', 'Nairobi', 'Remote', 'Osaka', 'Leeds'], at),
    posted: isoDate(at * 2),
  })),
  html: (rows) =>
    shell('Fernway', 'Open positions', `<p class="intro">We hire all year round.</p><table class="openings"><thead><tr><th>Role</th><th>Department</th><th>Location</th><th>Posted</th></tr></thead><tbody>${list(rows, (row) =>
      `<tr class="opening"><td><a href="${row.url}">${row.title}</a></td><td>${row.department}</td><td>${row.location}</td><td>${row.posted}</td></tr>`)}</tbody></table>`),
  item: '.opening',
  ordinary: { 'one department for every item': (row) => ({ ...row, department: 'Sales' }) },
  edits: {
    'parts nested deeper': ($) => $('td').wrapInner('<div class="cell"><div class="cell-text"></div></div>'),
    'parts moved, new class names': ($) => {
      reverseParts($, 'tr');
      newNames($);
    },
    'parts nested deeper, new class names': ($) => {
      $('td').wrapInner('<div class="cell"><div class="cell-text"></div></div>');
      newNames($);
    },
    'two columns swapped': ($) => swapCells($, 'tr', 1, 2),
    'another date in the place of the date': ($) => {
      $('th').last().before('<th>Closes</th>');
      $('.opening').each((at, el) => {
        $(el).children().last().before(`<td>${isoDate(-20 - at)}</td>`);
      });
    },
  },
};

const STORIES = [
  'Harbour bridge opens after nine years of work', 'Council votes to keep the night buses',
  'Small bakeries win a prize for rye bread', 'River levels fall for the third week',
  'New library wing draws record crowds', 'Teachers and city agree on class sizes',
  'Old tram depot becomes a market hall', 'Volunteers plant four thousand trees',
  'Museum finds a lost map in its cellar', 'Ferry company orders electric boats',
  'School orchestra to tour the coast', 'Storm closes the northern ring road',
  'Swimming pool reopens with lower fees', 'Farmers ask for help after late frost',
  'Station clock is running again', 'Chess club beats the champions',
];
const news: Kind = {
  page: 'news',
  url: 'https://news.example/latest',
  rows: STORIES.map((title, at) => ({
    title,
    url: `https://news.example/2026/${slug(title)}`,
    author: pick(['Mara Lind', 'Tom Okafor', 'Ines Duarte', 'Yuki Arai', 'Paul Weber'], at),
    date: longDate(at),
    summary: `${pick(['Residents', 'Officials', 'Visitors', 'Neighbours'], at)} call it ${pick(['overdue', 'a surprise', 'worth the wait', 'hard to miss', 'a good start'], at)}, and the next step follows in ${pick(['June', 'autumn', 'the new year'], at)}.`,
  })),
  html: (rows) =>
    shell('Harbour Post', 'Latest news', `<section class="stories">${list(rows, (row) =>
      `<article class="story"><h2 class="headline"><a href="${row.url}">${row.title}</a></h2><p class="meta"><span class="byline">${row.author}</span> <time class="published">${row.date}</time></p><p class="teaser">${row.summary}</p></article>`)}</section>`),
  item: '.story',
  ordinary: { 'one author for every item': (row) => ({ ...row, author: 'Mara Lind' }) },
  edits: {
    'one field under a new class name': ($) => newNames($, '.byline'),
    'another date in the place of the date': ($) =>
      $('.published').each((at, el) => {
        $(el).before(`<span class="first-online">${$(el).text()}</span> `).text(longDate(-3 - at));
      }),
    'same text in the place of every title': ($) => replaceShown($, '.headline', () => 'Read the story', 'title-line'),
  },
};

const ACTS = [
  'Night of the Cellos', 'Open Air Cinema', 'Jazz in the Yard', 'Poetry Slam Final', 'Street Food Weekend',
  'Choir Festival', 'Puppet Theatre', 'Vinyl Fair', 'Dance Marathon', 'Science Slam', 'Brass Parade', 'Comedy Cellar',
  'Lantern Walk', 'Folk Evening', 'Design Market', 'Robot Workshop',
];
const events: Kind = {
  page: 'events',
  url: 'https://events.example/calendar',
  rows: ACTS.map((title, at) => ({
    title,
    url: `https://events.example/e/${slug(title)}`,
    date: longDate(at * -3),
    venue: pick(['Old Town Hall', 'Harbour Stage', 'City Park', 'Cellar 9', 'Northside Arena'], at),
    price: `€${12 + at * 2}.00`,
    ...(at % 4 ? { note: pick(['Few tickets left', 'Seats numbered', 'Standing only'], at) } : {}),
  })),
  html: (rows) =>
    shell('Citywide', 'Events', `<ul class="event-list">${list(rows, (row) =>
      `<li class="event"><a class="event-title" href="${row.url}">${row.title}</a><div class="when">${row.date}</div><div class="where">${row.venue}</div><div class="cost">${row.price}</div>${row.note ? `<div class="note">${row.note}</div>` : ''}</li>`)}</ul>`),
  item: '.event',
  ordinary: { 'one price for every item': (row) => ({ ...row, price: '€10.00' }) },
  edits: {
    'optional field under a new class name': ($) => newNames($, '.note'),
    'old price in the place of the price': ($) => replaceShown($, '.cost', (at) => `€${41 + at * 2}.00`, 'reduced'),
    'two fields swapped': ($) => swapCells($, '.event', 0, 2),
  },
};

const LAMP = { title: 'Oak Lamp', description: 'A table lamp of solid oak, turned by hand in a small workshop and finished with linseed oil.' };
const product: Kind = {
  page: 'product page',
  url: 'https://shop.example/p/oak-lamp',
  rows: [LAMP],
  html: ([row]) =>
    shell('Hearth', String(row.title), `<div class="product"><img class="photo" src="/img/oak-lamp.jpg" alt=""><div class="price">$48.00</div><p class="description">${row.description}</p><button class="add" type="button">Add to basket</button></div>`),
  item: '.product',
  ordinary: {
    'new description': (row) => ({ ...row, description: 'A table lamp of solid oak with a linen shade. Now sold with a dimmer and a longer cable.' }),
  },
  edits: {
    'another text in the place of the title': ($) => replaceShown($, '.page-title', () => 'Summer at Hearth', 'product-heading'),
    'another text in the place of the description': ($) =>
      replaceShown($, '.description', () => 'Free delivery on every order above 50 dollars until the end of June.', 'long-text'),
  },
};

const layoutEdits = (item: string): Record<string, Edit> => ({
  'parts nested deeper': ($) => nestParts($, item),
  'new class names': ($) => newNames($),
  'generated class names': ($) => renameClasses($, 'main [class]', hashedName),
  'parts moved, new class names': ($) => {
    reverseParts($, item);
    newNames($);
  },
  'parts nested deeper, new class names': ($) => {
    nestParts($, item);
    newNames($);
  },
  'other tags, new class names': ($) => {
    newNames($);
    $('main *').each((_, el) => {
      el.tagName = NEW_TAGS[el.tagName] ?? el.tagName;
    });
  },
});

function edited(html: string, edit: Edit): string {
  const $ = cheerio.load(html);
  edit($);
  return $.html();
}

function pairsOf({ page, url, rows, html, item, ordinary, edits }: Kind): PagePair[] {
  const isList = rows.length > 1;
  const truthBefore = isList ? rows.slice(4) : rows;
  const today = isList ? rows.slice(0, -2) : rows;
  const pair = (change: string, truthAfter: Item[], after = html(truthAfter)): PagePair => ({
    page,
    change,
    url,
    before: html(truthBefore),
    after,
    truthBefore,
    truthAfter,
  });
  return [
    pair('nothing', truthBefore),
    ...(isList ? [pair('new items', today), pair('only three items today', rows.slice(1, 4))] : []),
    ...Object.entries(ordinary).map(([change, update]) => pair(change, today.map(update))),
    ...Object.entries({
      ...layoutEdits(item),
      ...(isList ? { 'only the first three items keep their class name': (($) => newNames($, `${item}:nth-child(n + 4)`)) as Edit } : {}),
      ...edits,
    }).map(([change, edit]) => pair(change, today, edited(html(today), edit))),
  ];
}

export const madePairs = (): PagePair[] => [shop, jobs, news, events, product].flatMap(pairsOf);
