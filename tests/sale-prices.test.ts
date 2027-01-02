import * as cheerio from 'cheerio';
import type { Element } from 'domhandler';
import { describe, expect, it } from 'vitest';
import { extractListFields } from '../src/server/discovery/domFieldExtractor.js';
import { extractToolData } from '../src/server/healing/contractValidator.js';
import type { ToolSpec } from '../src/shared/types.js';

const PAGE = 'https://shop.example/things';
const ALL = Array.from({ length: 12 }, (_, n) => n);
type Markup = (now: string, old?: string, n?: number) => string;
const usd = (amount: number) => `$${amount.toFixed(2)}`;
const nowOf = (n: number) => 15.5 + n * 10;
const oldOf = (n: number) => 19 + n * 10;

const wooAmount = (price: string) =>
  `<span class="woocommerce-Price-amount amount"><bdi><span class="woocommerce-Price-currencySymbol">${price[0]}</span>${price.slice(1)}</bdi></span>`;
const spoken = (text: string) => `<span class="screen-reader-text">${text}</span>`;
const hidden = (text: string) => `<span class="visually-hidden visually-hidden--inline">${text}</span>`;
const bare = (tag: string): Markup => (now, old) => `<div class="price">${old ? `<${tag}>${old}</${tag}> ` : ''}${now}</div>`;

const wooOld: Markup = (now, old) =>
  `<span class="price">${old ? `<del>${wooAmount(old)}</del> <ins>${wooAmount(now)}</ins>` : wooAmount(now)}</span>`;
const wooNew: Markup = (now, old) =>
  old
    ? `<span class="price"><del aria-hidden="true">${wooAmount(old)}</del> ${spoken(`Original price was: ${old}.`)}<ins aria-hidden="true">${wooAmount(now)}</ins>${spoken(`Current price is: ${now}.`)}</span>`
    : wooOld(now);
const withSuffix = (markup: Markup, suffix: string): Markup => (now, old) => markup(now, old).replace(/<\/span>$/, ` ${suffix}</span>`);
const TAX = '<small class="woocommerce-price-suffix">incl. VAT</small>';
const dawn: Markup = (now, old = '') =>
  `<div class="price"><div class="price__container"><div class="price__regular">${hidden('Regular price')}<span class="price-item price-item--regular">${now}</span></div><div class="price__sale">${hidden('Regular price')}<span><s class="price-item price-item--regular">${old}</s></span>${hidden('Sale price')}<span class="price-item price-item--sale price-item--last">${now}</span></div></div></div>`;

const block: Markup = (now, old) =>
  `<div class="price wc-block-components-product-price">${
    old
      ? `${spoken('Previous price:')}<del class="wc-block-components-product-price__regular">${old}</del>${spoken('Discounted price:')}<ins class="wc-block-components-product-price__value is-discounted">${now}</ins>`
      : `<span class="wc-block-components-product-price__value">${now}</span>`
  }</div>`;

const MARKUPS: [string, Markup][] = [
  ['WooCommerce without notes for screen readers', wooOld],
  ['WooCommerce with notes for screen readers', wooNew],
  ['the price block of WooCommerce', block],
  ['the product grid of WooCommerce', (now, old) => `<div class="wc-block-grid__product-price">${wooNew(now, old).replaceAll('span class="price"', 'div class="price"').replace(/span>$/, 'div>')}</div>`],
  ['WooCommerce with a tax note', withSuffix(wooOld, TAX)],
  ['WooCommerce with notes for screen readers and a tax note', withSuffix(wooNew, TAX)],
  ['WooCommerce subscriptions', withSuffix(wooNew, '<span class="subscription-details"> / month</span>')],
  ['Dawn of Shopify', dawn],
  ['del and ins', (now, old) => `<p class="price">${old ? `<del>${old}</del> <ins>${now}</ins>` : now}</p>`],
  ['del and ins, each with a note for screen readers', (now, old) => `<div class="price">${old ? `${hidden('Old price')}<del>${old}</del> ${hidden('New price')}<ins>${now}</ins>` : now}</div>`],
  ['s before a bare price', bare('s')],
  ['strike before a bare price', bare('strike')],
  ['strike and strong', (now, old) => `<div class="price">${old ? `<strike><span>${old}</span></strike> ` : ''}<strong>${now}</strong></div>`],
  ['a labelled old price in a span of its own', (now, old) => `<div class="price">${old ? `<span class="rrp">RRP: <s>${old}</s></span> ` : ''}<span class="now">${now}</span></div>`],
  ['a wrapper around the word before the old price', (now, old) => `<div class="price">${old ? `<div class="y"><span class="x">Was <s>${old}</s></span></div> ` : ''}<span class="now">${now}</span></div>`],
  ['a wrapper around the old price before a bare price', (now, old) => `<div class="price">${old ? `<span class="x"><em>Was</em> <s>${old}</s></span> ` : ''}${now}</div>`],
];

const pageOf = (markup: Markup, isOnSale: (n: number) => boolean) =>
  `<!doctype html><html><head><title>Things</title></head><body><main><ul>${ALL.map(
    (n) => `<li><h3><a href="/p/${n}">Thing ${n}</a></h3>${markup(usd(nowOf(n)), isOnSale(n) ? usd(oldOf(n)) : undefined, n)}</li>`,
  ).join('')}</ul></main></body></html>`;

function fieldsOf(html: string): ToolSpec['fields'] {
  const $ = cheerio.load(html);
  return extractListFields($, $('li').toArray() as Element[]);
}

function read(html: string, fields = fieldsOf(html)): Record<string, unknown>[] {
  const tool: ToolSpec = {
    id: 'tool', name: 'list_items', description: 'items', kind: 'collection', method: 'GET', urlTemplate: PAGE,
    containerSelector: 'li', minItems: 1, params: [], fields,
  };
  return extractToolData(html, tool, PAGE, {}).items.map(({ title, url, ...rest }) => rest);
}

describe.each(MARKUPS)('the price in a list with %s', (_, markup) => {
  it.each<[string, (n: number) => boolean]>([
    ['every item', () => true],
    ['every second item, the first one too,', (n) => n % 2 === 0],
    ['every second item, but not the first,', (n) => n % 2 === 1],
    ['every third item', (n) => n % 3 === 2],
    ['only the last item', (n) => n === ALL.length - 1],
    ['no item', () => false],
  ])('is the one to pay, with %s on sale', (_sale, isOnSale) => {
    const items = read(pageOf(markup, isOnSale));
    const hasOld = items.some((item) => 'old_price' in item);
    expect(items).toEqual(ALL.map((n) => ({ price: usd(nowOf(n)), ...(hasOld && isOnSale(n) ? { old_price: usd(oldOf(n)) } : {}) })));
  });

  it('stands beside an old price that may be missing once the sale ends', () => {
    const old = fieldsOf(pageOf(markup, () => true)).find(({ name }) => name === 'old_price');
    expect(old?.required).toBe(false);
  });

  it('stays the one to pay when a sale begins or ends after the tool was made', () => {
    const none = pageOf(markup, () => false);
    const some = pageOf(markup, (n) => n % 2 === 0);
    expect(read(some, fieldsOf(none)).map(({ price }) => price)).toEqual(ALL.map((n) => usd(nowOf(n))));
    expect(read(none, fieldsOf(some)).map(({ price }) => price)).toEqual(ALL.map((n) => usd(nowOf(n))));
  });
});

const SHOWN_IN_A_SALE: [string, Markup][] = [
  ['amounts in del and ins next to a saving', (now, old) => `<div class="price"><del><span class="amount">${old}</span></del> <ins><span class="amount">${now}</span></ins> <span class="save">-12%</span></div>`],
  ['bare del and ins next to a saving', (now, old) => `<div class="price"><del>${old}</del> <ins>${now}</ins> <span class="off">12% off</span></div>`],
  ['a wrapped del before a bare ins', (now, old) => `<div class="price"><span class="old"><del>${old}</del></span> <ins>${now}</ins></div>`],
];

it.each(SHOWN_IN_A_SALE)('offers the price to pay beside the old one in a list with %s', (_, markup) => {
  const items = read(pageOf(markup, () => true));
  expect(items.map(({ price, old_price }) => ({ price, old_price }))).toEqual(ALL.map((n) => ({ price: usd(nowOf(n)), old_price: usd(oldOf(n)) })));
});

const SAVED = '<span class="you-save">Save $3.50</span>';
const NOTES: [string, string, string][] = [
  ['a saving before it and after it', '<span class="onsale">Save $3.50</span>', SAVED],
  ['a saving with a minus before it', '<span class="onsale">-$3.50</span>', ''],
  ['a charge for shipping after it', '', '<span class="shipping">+ $4.99 shipping</span>'],
  ['instalments after it', '', '<span class="payments">or 3 payments of $9.99</span>'],
  ['a unit price after it', '', `<p class="price price-unit">${wooAmount('$7.70')} / kg</p>`],
  ["a sale badge with the shop's own amount markup before it", `<span class="onsale">Save ${wooAmount('$3.50')}</span>`, ''],
];

describe.each<[string, Markup]>([['old WooCommerce', wooOld], ['new WooCommerce', wooNew]])('a %s list with other money texts', (_, markup) => {
  it.each(NOTES)('has the price to pay, with %s', (_note, before, after) => {
    for (const isOnSale of [() => true, (n: number) => n % 2 === 0, (n: number) => n % 2 === 1]) {
      const noted: Markup = (now, old) => `${old ? before : ''}${markup(now, old)}${after}`;
      expect(read(pageOf(noted, isOnSale)).map(({ price }) => price)).toEqual(ALL.map((n) => usd(nowOf(n))));
    }
  });
});

it.each<[string, Markup]>([['old WooCommerce', wooOld], ['new WooCommerce', wooNew]])("does not take a saving in the shop's own amount markup for the price to pay in a %s list", (_, markup) => {
  const noted: Markup = (now, old) => `<span class="sale-flash">Save ${wooAmount('$3.50')}</span>${markup(now, old)}`;
  expect(read(pageOf(noted, () => true)).map(({ price }) => price)).toEqual(ALL.map((n) => usd(nowOf(n))));
});

const BESIDE_A_SAVING: [string, Markup][] = [
  ...['price-item--sale', 'current-price', 'now', 'money'].map((name): [string, Markup] => [
    `a ${name} class`,
    (now, old) => `<div class="price"><s>${old}</s> <span class="${name}">${now}</span> <span class="save">Save $3.50</span></div>`,
  ]),
  ['del and ins', (now, old) => `<div class="price"><del>${old}</del> <ins>${now}</ins> <span class="save">Save $3.50</span></div>`],
  ['the saving first', (now, old) => `<div class="price"><span class="save">Save $3.50</span> <s>${old}</s> <span class="now">${now}</span></div>`],
  ['the saving beside the old price in a wrapper', (now, old) => `<div class="price"><span>Was <s>${old}</s> Save $3.50</span> <span class="now">${now}</span></div>`],
];

it.each(BESIDE_A_SAVING)('does not take a saving for the price to pay, with %s', (_, markup) => {
  const items = read(pageOf(markup, () => true));
  expect(items.map(({ price }) => price)).toEqual(ALL.map((n) => usd(nowOf(n))));
  expect(items.every((item) => 'old_price' in item)).toBe(true);
});

const priced = (name: string, text: string) => `<span class="${name}">${text}</span>`;
const WITH_ANOTHER_AMOUNT: [string, Markup, (now: string) => string][] = [
  ['a fee beside a price per month', (now, old) => `${old ? `<s>${old}</s> ` : ''}${priced('price', `${now}/month`)} ${priced('fee-amount', '$9.99')}`, (now) => `${now}/month`],
  ['a total beside a price per night', (now, old) => `${old ? `<del>${old}</del> ` : ''}${priced('price', `${now} per night`)} ${priced('total-amount', '$310.00')}`, (now) => `${now} per night`],
  ['a delivery cost beside a price with tax', (now, old) => `${old ? `<s>${old}</s> ` : ''}${priced('price', `${now} incl. VAT`)} <p>Delivery: ${priced('delivery-cost', '$4.99')}</p>`, (now) => `${now} incl. VAT`],
  ['a unit price below a price to start from', (now, old) => `${old ? `<s>${old}</s> ` : ''}${priced('price', `From ${now}`)}<div class="unit">$1.99/kg</div>`, (now) => `From ${now}`],
  ['shipping before the old price', (now, old) => `${priced('shipping', '$4.99')} ${old ? `<s>${old}</s> ` : ''}${priced('price', now)}`, (now) => now],
  ['a fee beside a rate per month', (now, old) => `${old ? `<s>${old}</s> ` : ''}${priced('rate', `${now}/month`)} ${priced('fee-amount', '$9.99')}`, (now) => `${now}/month`],
  ['shipping before the old price and a price in a class of no meaning', (now, old) => `${priced('shipping', '$4.99')} ${old ? `<s>${old}</s> ` : ''}${priced('x', now)}`, (now) => now],
];

describe.each(WITH_ANOTHER_AMOUNT)('a list with %s', (_, markup, shown) => {
  it.each<[string, (n: number) => boolean]>([
    ['every item', () => true],
    ['every second item, the first one too,', (n) => n % 2 === 0],
  ])('has the price to pay, with %s on sale', (_sale, isOnSale) => {
    expect(read(pageOf(markup, isOnSale)).map(({ price }) => price)).toEqual(ALL.map((n) => shown(usd(nowOf(n)))));
  });
});

const AMOUNTS: [string, (n: number) => string][] = [
  ['euro written after the amount', (n) => `${n.toFixed(2).replace('.', ',')} €`],
  ['a currency in letters', (n) => `${n.toFixed(2).replace('.', ',')} zł`],
];

const CURRENT_IN_AN_ELEMENT: [string, Markup][] = [
  ...['s', 'strike'].map((tag): [string, Markup] => [
    `${tag} and strong`,
    (now, old) => `<div class="price">${old ? `<${tag}>${old}</${tag}> ` : ''}<strong>${now}</strong></div>`,
  ]),
  ['s and span', (now, old) => `<div class="price">${old ? `<s>${old}</s> ` : ''}<span>${now}</span></div>`],
];

describe.each(CURRENT_IN_AN_ELEMENT)('a list with %s, written the European way,', (_, markup) => {
  it.each(AMOUNTS)('has the price to pay, with %s', (_currency, shown) => {
    for (const isOnSale of [() => true, (n: number) => n % 2 === 0]) {
      const written: Markup = (_now, _old, n = 0) => markup(shown(nowOf(n)), isOnSale(n) ? shown(oldOf(n)) : undefined);
      expect(read(pageOf(written, isOnSale)).map(({ price }) => price)).toEqual(ALL.map((n) => shown(nowOf(n))));
    }
  });
});

describe('another list', () => {
  it('has the price to pay first and a currency in letters behind both prices', () => {
    const kr: Markup = (now, old) => `<div class="price">${now.slice(1)} kr${old ? ` <s>${old.slice(1)} kr</s>` : ''}</div>`;
    const items = read(pageOf(kr, () => true));
    expect(items[1]).toEqual({ price: '25.50 kr', old_price: '29.00 kr' });
  });

  it('has words beside the price, which stay with it', () => {
    const from: Markup = (now, old) => `<div class="price">${old ? `<s>Was ${old}</s> ` : ''}From ${now} <small>incl. VAT</small></div>`;
    const items = read(pageOf(from, (n) => n % 2 === 0));
    expect(items.slice(1, 3)).toEqual([{ price: 'From $25.50 incl. VAT' }, { price: 'From $35.50 incl. VAT', old_price: 'Was $39.00' }]);
  });

  it('has a badge beside a bare price, and keeps the price of every item', () => {
    const badge: Markup = (now, old) => `<div class="price">${old ? `<s>${old}</s> ${now} <span class="badge">-10%</span>` : now}</div>`;
    const items = read(pageOf(badge, (n) => n % 2 === 0));
    expect(items.map(({ price }) => price)).toEqual(ALL.map((n) => (n % 2 ? usd(nowOf(n)) : `${usd(nowOf(n))} -10%`)));
  });

  it.each<[string, (n: number) => boolean, (n: number) => boolean]>([
    ['every item', () => true, () => false],
    ['every second item, and a sale for the others', (n) => n % 2 === 0, (n) => n % 2 === 1],
    ['every third item, after simple and sale ones', (n) => n % 3 === 2, (n) => n % 3 === 1],
    ['three of twelve items, next to three on sale', (n) => n % 4 === 0, (n) => n % 4 === 1],
    ['only the first item, next to six on sale', (n) => n === 0, (n) => n % 2 === 1],
  ])('has a range of WooCommerce prices for %s, which starts at the price', (_, isRange, isOnSale) => {
    const topOf = (n: number) => usd(nowOf(n) + 99);
    const range = (now: string, top: string) =>
      `<span class="price">${wooAmount(now)} <span aria-hidden="true">&ndash;</span> ${wooAmount(top)} ${spoken(`Price range: ${now} through ${top}`)}</span>`;
    const items = read(pageOf((now, old, n = 0) => (isRange(n) ? range(now, topOf(n)) : wooNew(now, old)), isOnSale));
    const some = (name: string) => items.some((item) => name in item);
    const oldIf = (n: number) => (some('old_price') && isOnSale(n) ? { old_price: usd(oldOf(n)) } : {});
    const topIf = (n: number) => (some('amount') && isRange(n) ? { amount: topOf(n) } : {});
    expect(items).toEqual(ALL.map((n) => ({ price: usd(nowOf(n)), ...oldIf(n), ...topIf(n) })));
  });

  describe.each<[string, (saving: string) => string]>([
    ['that says Save', (saving) => `Save ${saving}`],
    ['that says off', (saving) => `${saving} off`],
    ['in other words', (saving) => `You keep ${saving}`],
  ])('has a badge with a WooCommerce amount before the price box, %s', (_, words) => {
    const badged: Markup = (now, old) => `${old ? `<span class="badge">${words(wooAmount('$4.00'))}</span>` : ''}${wooOld(now, old)}`;

    it.each<[string, (n: number) => boolean]>([
      ['every item', () => true],
      ['every second item, the first one too,', (n) => n % 2 === 0],
      ['every second item, but not the first,', (n) => n % 2 === 1],
      ['only the last item', (n) => n === ALL.length - 1],
    ])('and the price is the one to pay, with %s on sale', (_sale, isOnSale) => {
      const some = pageOf(badged, isOnSale);
      const now = ALL.map((n) => usd(nowOf(n)));
      expect(read(some).map(({ price }) => price)).toEqual(now);
      expect(read(some, fieldsOf(pageOf(badged, () => false))).map(({ price }) => price)).toEqual(now);
    });
  });

  it('has both prices of an item under one class, without a box around them', () => {
    const both: Markup = (now, old) => `${old ? `<s><span class="amount">${old}</span></s> ` : ''}<span class="amount">${now}</span>`;
    const items = read(pageOf(both, (n) => n % 2 === 0));
    expect(items.slice(1, 3)).toEqual([{ price: '$25.50' }, { price: '$35.50', old_price: '$39.00' }]);
  });

  it('has an old price with a compare-at class', () => {
    const items = read(pageOf((now, old) => `<div><span class="compare-at-price">${old}</span><span class="price">${now}</span></div>`, () => true));
    expect(items[1]).toEqual({ price: '$25.50', old_price: '$29.00' });
  });

  it('keeps crossed-out texts that are no prices', () => {
    const town = (n: number) => `<span class="city">Town ${n}</span>`;
    const html = `<ul>${ALL.map((n) => `<li><h3>Day ${n}</h3>${n % 2 ? town(n) : `<s>${town(n)}</s>`} <s><span class="hour">${n + 1} pm</span></s></li>`).join('')}</ul>`;
    expect(read(html)).toEqual(ALL.map((n) => ({ location: `Town ${n}`, hour: `${n + 1} pm` })));
  });
});
