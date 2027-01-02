import * as cheerio from 'cheerio';
import { describe, expect, it } from 'vitest';
import { analyzeDomForTools } from '../src/server/discovery/domAnalyzer.js';
import { extractStructuredData } from '../src/server/discovery/structuredExtractor.js';
import { dedupeCollectionItems, extractToolData } from '../src/server/healing/contractValidator.js';
import type { FieldRecipe } from '../src/shared/types.js';

const LINK = 'https://shop.example/tee';
const row = (extra: Record<string, unknown> = {}) => ({ title: 'Tee', url: LINK, ...extra });
const FIELDS = [
  { name: 'image', valueType: 'image', strategy: 'attribute', selector: 'img' },
  { name: 'section', valueType: 'text', strategy: 'nearby', selector: 'h2' },
  { name: 'category', valueType: 'text', strategy: 'css', selector: '^ h2' },
  { name: 'date', valueType: 'date', strategy: 'nearby', selector: 'h3' },
  { name: 'day', valueType: 'text', strategy: 'nearby', selector: 'div.day', transform: 'date' },
] as FieldRecipe[];

describe('rows with the same link', () => {
  it.each<[string, Record<string, unknown>[], number[]]>([
    ['another price', [row({ price: '$10' }), row({ price: '$12' })], [0, 1]],
    ['another size', [row({ size: 'S' }), row({ size: 'M' })], [0, 1]],
    ['another date', [row({ date: '2026-05-01' }), row({ date: '2026-05-02' })], [0, 1]],
    ['another day beside, without a year', [row({ day: 'Monday, 3 March' }), row({ day: 'Tuesday, 4 March' })], [0, 1]],
    ['each with something of its own', [row({ price: '$10' }), row({ size: 'M' })], [0, 1]],
    ['the same in other spacing and case', [row({ price: '$10' }), { title: ' TEE ', url: LINK, price: '$10' }], [0]],
    ['a poorer copy first', [row(), row({ price: '$10' })], [1]],
    ['a poorer copy last', [row({ price: '$10' }), row()], [0]],
    ['a bare link before a title', [{ url: LINK }, row()], [1]],
    ['two date headings above', [row({ section: 'Monday, 3 March 2026' }), row({ section: 'Tuesday, 4 March 2026' })], [0, 1]],
    ['two date categories without a year', [row({ category: 'Monday, 3 March' }), row({ category: 'Tuesday, 4 March' })], [0, 1]],
    ['a featured copy before the dated row', [row({ section: 'Featured' }), row({ section: 'Monday, 3 March' })], [1]],
    ['a featured copy after the dated row', [row({ section: 'Monday, 3 March' }), row({ section: 'Featured' })], [0]],
    ['two headings above', [row({ section: 'Featured' }), row({ section: 'All' })], [0]],
    ['two categories', [row({ category: 'Featured' }), row({ category: 'All' })], [0]],
    ['two ranks', [row({ rank: 1 }), row({ rank: 7 })], [0]],
    ['a ranked copy and a fuller one', [row({ rank: 1 }), row({ price: '$10' })], [1]],
    ['no link and one with less', [{ title: 'Tee' }, { title: 'Tee', price: '$10' }], [0, 1]],
    ['no link and equal', [{ title: 'Tee' }, { title: 'Tee' }], [0]],
    ['no link and another case', [{ title: 'Tee' }, { title: 'TEE' }], [0, 1]],
  ])('%s', (_, items, kept) => {
    const expected = kept.map((at) => ({ ...items[at] }));
    expect(dedupeCollectionItems(items, FIELDS)).toEqual(expected);
  });

  it.each<[string, Record<string, unknown>[], Record<string, unknown>]>([
    ['another picture file', [row({ image: '/small.jpg' }), row({ image: '/large.jpg' })], row({ image: '/small.jpg' })],
    ['a picture link and a text link', [{ url: LINK, image: '/a.jpg' }, row()], row({ image: '/a.jpg' })],
    ['a titled picture link and a fuller text row', [row({ image: '/a.jpg' }), row({ price: '$10' })], row({ price: '$10', image: '/a.jpg' })],
    ['a text row before its picture link', [row(), { url: LINK, image: '/a.jpg' }], row({ image: '/a.jpg' })],
  ])('%s keeps one row with the picture', (_, items, kept) => {
    expect(dedupeCollectionItems(items, FIELDS)).toEqual([kept]);
  });
});

const PAGE = 'https://atlas.example/';
const NAMES = ['river', 'stone', 'cloud', 'ember', 'maple', 'frost'];
const page = (head: string, body: (name: string, n: number) => string) =>
  `<!doctype html><html><body><main><h1>Atlas</h1><table><thead><tr>${head}</tr></thead><tbody>${NAMES.map(body).join('')}</tbody></table></main></body></html>`;
const region = (n: number, text: string) => (n % 2 ? '' : `<td rowspan="2">${text}</td>`);

function linksOf(html: string) {
  const $ = cheerio.load(html);
  const tool = analyzeDomForTools($, PAGE, extractStructuredData($, PAGE)).find((each) => each.kind === 'collection')!;
  return extractToolData(html, tool, PAGE).items.map((item) => item.url);
}

describe('a table with cells that span', () => {
  it('gives the link that its rows share', () => {
    const html = page(
      '<th>Region</th><th>Plan</th><th>Price</th>',
      (name, n) => `<tr>${region(n, `Region ${n}`)}<td><a href="/signup">${name} plan</a></td><td>$${n + 4}</td></tr>`,
    );

    expect(linksOf(html)).toEqual(NAMES.map(() => 'https://atlas.example/signup'));
  });

  it('prefers a column where each row has a link of its own', () => {
    const html = page(
      '<th>Region</th><th>Country</th><th>Capital</th>',
      (name, n) => `<tr>${region(n, `<a href="/region/${n}">Region ${n}</a>`)}<td><a href="/${name}">${name}</a></td><td>${name} city</td></tr>`,
    );

    expect(linksOf(html)).toEqual(NAMES.map((name) => `https://atlas.example/${name}`));
  });

  it('gives no row the link of a cell that spans it', () => {
    const html = page(
      '<th>Region</th><th>Plan</th><th>Price</th>',
      (name, n) => `<tr>${region(n, `<a href="/region/${n}">Region ${n}</a>`)}<td>${name} plan</td><td>$${n + 4}</td></tr>`,
    );

    expect(linksOf(html)).toEqual(NAMES.map(() => undefined));
  });
});
