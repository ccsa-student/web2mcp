import * as cheerio from 'cheerio';
import { describe, expect, it } from 'vitest';
import { analyzeDomForTools } from '../src/server/discovery/domAnalyzer.js';
import { extractStructuredData } from '../src/server/discovery/structuredExtractor.js';
import { previewPickerSelector } from '../src/server/discovery/visualPicker.js';
import { extractToolData } from '../src/server/healing/contractValidator.js';
import { runTier2Synthesizer } from '../src/server/healing/tier2Synthesizer.js';
import type { ToolSpec } from '../src/shared/types.js';

const PAGE = 'https://atlas.example/';
const NAMES = ['river', 'stone', 'cloud', 'ember', 'maple', 'frost'];
const HEAD = '<tr><th>Country</th><th>Population</th><th>Capital</th></tr>';

const page = (table: string) => `<!doctype html><html><body><main><h1>Atlas</h1><table>${table}</table></main></body></html>`;
const rows = (each: (name: string, n: number) => string) => NAMES.map(each).join('');
const headed = (name: string, n: number) => `<tr><th scope="row">${name}</th><td>${n + 40} million</td><td>${name} city</td></tr>`;
const countries = NAMES.map((name, n) => ({ country: name, population: `${n + 40} million`, capital: `${name} city` }));

function listOf(html: string): ToolSpec {
  const $ = cheerio.load(html);
  return analyzeDomForTools($, PAGE, extractStructuredData($, PAGE)).find((tool) => tool.kind === 'collection')!;
}
const itemsOf = (html: string, tool = listOf(html)) => extractToolData(html, tool, PAGE).items;
const selectorsOf = (tool: ToolSpec) => Object.fromEntries(tool.fields.map((field) => [field.name, field.selector]));

const linked = (name: string, n: number) => `<tr><td>${name} land</td><td>${n + 400}</td><td><a href="/${name}">Visit ${name}</a></td></tr>`;
const lands = NAMES.map((name, n) => ({ country: `${name} land`, area: `${n + 400}`, url: `https://atlas.example/${name}` }));

const shifted = `<thead><tr><th>Region</th><th>Country</th><th>Capital</th></tr></thead><tbody>${rows(
  (name, n) => `<tr>${n % 2 ? '' : `<td rowspan="2">Region ${n}</td>`}<td><a href="/${name}">${name}</a></td><td>${name} city</td></tr>`,
)}</tbody>`;
const shiftedItems = NAMES.map((name, n) => ({
  region: `Region ${n - (n % 2)}`,
  country: name,
  url: `https://atlas.example/${name}`,
  capital: `${name} city`,
}));

const TABLES: [string, string, Record<string, unknown>[]][] = [
  ['row headings', `<thead>${HEAD}</thead><tbody>${rows(headed)}</tbody>`, countries],
  ['row headings and no head section', `<tbody>${HEAD}${rows(headed)}</tbody>`, countries],
  [
    'row headings in only some rows',
    `<thead>${HEAD}</thead><tbody>${rows((name, n) => (n % 2 ? headed(name, n).replace(/th/g, 'td') : headed(name, n)))}</tbody>`,
    countries,
  ],
  [
    'a row heading and one value',
    `<thead><tr><th>Country</th><th>Motto</th></tr></thead><tbody>${rows((name) => `<tr><th>${name}</th><td>Always the ${name}</td></tr>`)}</tbody>`,
    NAMES.map((name) => ({ country: name, motto: `Always the ${name}` })),
  ],
  [
    'an empty corner',
    `<thead><tr><td></td><th>Population</th><th>Capital</th></tr></thead><tbody>${rows(headed)}</tbody>`,
    countries.map(({ country, ...rest }) => ({ title: country, ...rest })),
  ],
  [
    'an empty cell at the end of its heading row',
    `<tbody><tr><th>Country</th><th>Area</th><td></td></tr>${rows(linked)}</tbody>`,
    lands.map((land, n) => ({ ...land, title: `Visit ${NAMES[n]}` })),
  ],
  [
    'a plain cell at the end of its heading row',
    `<tbody><tr><th>Country</th><th>Area</th><td>Guide</td></tr>${rows(linked)}</tbody>`,
    lands.map((land, n) => ({ ...land, guide: `Visit ${NAMES[n]}` })),
  ],
  [
    'an empty cell at the end of its heading row and of every row with a row heading',
    `<tbody>${HEAD.replace('</tr>', '<td></td></tr>')}${rows((name, n) => headed(name, n).replace('</tr>', '<td></td></tr>'))}</tbody>`,
    countries,
  ],
  [
    'an empty cell at the end of both heading rows',
    `<tbody><tr><th>Country</th><th>Area</th><td></td></tr><tr><th></th><th>(km²)</th><td></td></tr>${rows(linked)}</tbody>`,
    lands.map((land, n) => ({ ...land, title: `Visit ${NAMES[n]}` })),
  ],
  [
    'a heading row like that over each of its sections',
    `<tbody><tr><th>Country</th><th>Area</th><td>Guide</td></tr>${NAMES.slice(0, 3).map(linked).join('')}</tbody><tbody><tr><th>Island</th><th>Area</th><td>Guide</td></tr>${NAMES.slice(3)
      .map((name, n) => linked(name, n + 3))
      .join('')}</tbody>`,
    lands.map((land, n) => ({ ...land, guide: `Visit ${NAMES[n]}` })),
  ],
  [
    'a section named in the first cell of a row',
    `<tbody><tr><th>Country</th><th>Area</th><td>Guide</td></tr>${NAMES.slice(0, 3).map(linked).join('')}<tr><th>South</th><td></td><td></td></tr>${NAMES.slice(3)
      .map((name, n) => linked(name, n + 3))
      .join('')}</tbody>`,
    lands.map((land, n) => ({ ...land, guide: `Visit ${NAMES[n]}` })),
  ],
  [
    'two row headings in every row and no headings above',
    `<tbody>${rows((name, n) => `<tr><th>${n + 1}</th><th>${name} land</th><td>${n + 40} million</td><td>${name} city</td></tr>`)}</tbody>`,
    NAMES.map((name, n) => ({ rank: `${n + 1}`, title: `${name} land`, field_1: `${n + 40} million`, field_2: `${name} city` })),
  ],
  [
    'two heading rows',
    `<thead><tr><th rowspan="2">Country</th><th colspan="2">Population</th><th rowspan="2">Capital</th></tr><tr><th>2010</th><th>2020</th></tr></thead><tbody>${rows(
      (name, n) => `<tr><td>${name}</td><td>${n + 40} million</td><td>${n + 50} million</td><td>${name} city</td></tr>`,
    )}</tbody>`,
    NAMES.map((name, n) => ({ country: name, population_2010: `${n + 40} million`, population_2020: `${n + 50} million`, capital: `${name} city` })),
  ],
  [
    'a second heading row that only adds units',
    `<thead><tr><th>Country</th><th>Area</th></tr><tr><th></th><th>(km²)</th></tr></thead><tbody>${rows((name, n) => `<tr><td>${name} land</td><td>${n + 400}</td></tr>`)}</tbody>`,
    NAMES.map((name, n) => ({ country: `${name} land`, area: `${n + 400}` })),
  ],
  ['a head section that only holds a title', `<thead><tr><th colspan="3">Countries</th></tr></thead><tbody>${HEAD}${rows(headed)}</tbody>`, countries],
  ['a title as its first row', `<tbody><tr><th colspan="3">Countries</th></tr>${HEAD}${rows(headed)}</tbody>`, countries],
  [
    'one heading over two columns',
    `<thead><tr><th colspan="2">Country</th><th>Capital</th></tr></thead><tbody>${rows((name, n) => `<tr><td>C${n}x</td><td>${name} land</td><td>${name} city</td></tr>`)}</tbody>`,
    NAMES.map((name, n) => ({ country: `C${n}x`, country_2: `${name} land`, capital: `${name} city` })),
  ],
  [
    'cells as wide as their heading',
    `<thead><tr><th colspan="2">Country</th><th>Capital</th></tr></thead><tbody>${rows((name) => `<tr><td colspan="2">${name}</td><td>${name} city</td></tr>`)}</tbody>`,
    NAMES.map((name) => ({ country: name, capital: `${name} city` })),
  ],
  ['a cell that spans rows', shifted, shiftedItems],
  [
    'a cell that spans columns',
    `<thead><tr><th>Flight</th><th>Leaves</th><th>Lands</th><th>Gate</th></tr></thead><tbody>${rows(
      (name, n) => `<tr><td>${name} air</td>${n === 2 ? '<td colspan="2">Cancelled</td>' : `<td>1${n}:00</td><td>1${n}:45</td>`}<td>G${n}</td></tr>`,
    )}</tbody>`,
    NAMES.map((name, n) => ({
      flight: `${name} air`,
      leaves: n === 2 ? 'Cancelled' : `1${n}:00`,
      lands: n === 2 ? 'Cancelled' : `1${n}:45`,
      gate: `G${n}`,
    })),
  ],
  [
    'a caption and a footer',
    `<caption>Countries</caption><thead>${HEAD}</thead><tbody>${rows(headed)}</tbody><tfoot><tr><th>Total</th><td>255 million</td><td>6</td></tr></tfoot>`,
    countries,
  ],
  [
    'section rows, a repeated heading and a total',
    `<tbody>${HEAD}<tr><th colspan="3">North</th></tr>${NAMES.slice(0, 3).map(headed).join('')}${HEAD}<tr><td colspan="3">South</td></tr>${NAMES.slice(3)
      .map((name, n) => headed(name, n + 3))
      .join('')}<tr><th>Total</th><td>255 million</td><td>6</td></tr></tbody>`,
    countries,
  ],
];

describe('a table with', () => {
  it.each(TABLES)('%s has every value under its own heading', (_, table, expected) => {
    expect(itemsOf(page(table))).toEqual(expected);
  });

  it.each(TABLES)('%s is repaired to the same values', (_, table, expected) => {
    const html = page(table);
    const tool = listOf(html);
    const broken = {
      ...tool,
      containerSelector: '.gone',
      fields: tool.fields.map((field) => ({ ...field, selector: '.gone', fallbackSelectors: [] })),
    };
    const { repairedTool } = runTier2Synthesizer(cheerio.load(html), html, broken, PAGE);

    expect(itemsOf(html, repairedTool)).toEqual(expected);
  });
});

describe('how a column is found', () => {
  it('stays the place of the cell where every row has it in the same place', () => {
    const plain = page(`<thead>${HEAD}</thead><tbody>${rows((name, n) => headed(name, n).replace(/th/g, 'td'))}</tbody>`);

    expect(selectorsOf(listOf(plain))).toEqual({ country: 'td:nth-child(1)', population: 'td:nth-child(2)', capital: 'td:nth-child(3)' });
  });

  it('is the number of the column where cells span rows', async () => {
    expect(selectorsOf(listOf(page(shifted)))).toEqual({
      region: ':column(1)',
      country: ':column(2)',
      url: ':column(2) a[href]',
      capital: ':column(3)',
    });
    const preview = await previewPickerSelector({ url: PAGE, html: page(shifted), containerSelector: 'tbody > tr', fieldSelector: ':column(1)' });
    expect(preview.samples).toEqual(shiftedItems.map((item) => item.region));
  });

  it('does not count cells the page marks hidden', () => {
    const hidden = shifted.replace(/<td><a/g, '<td hidden>x</td><td><a');

    expect(itemsOf(page(hidden))).toEqual(shiftedItems);
  });

  it('follows a stored place as before', () => {
    const html = page(`<thead>${HEAD}</thead><tbody>${rows(headed)}</tbody>`);
    const tool = listOf(html);
    const stored = { ...tool, fields: [{ ...tool.fields[1], selector: 'td:nth-child(3)' }] };

    expect(itemsOf(html, stored)).toEqual(countries.map(({ capital }) => ({ population: capital })));
  });
});

describe('a row of one wide cell', () => {
  const HEADINGS = '<thead><tr><th>Release</th><th>Version</th><th>Date</th></tr></thead>';
  const release = (name: string, n: number) => `<tr><td>${name} release</td><td>${n + 1}.0.${n}</td><td>2024-0${n + 1}-11</td></tr>`;
  const withdrawn = (name: string, n: number) => (n === 2 ? `<tr><td>${name} release</td><td colspan="2">Withdrawn</td></tr>` : release(name, n));
  const wide = (text: string) => `<tr><td colspan="3">${text}</td></tr>`;
  const releases = NAMES.map((name, n) => ({ release: `${name} release`, version: `${n + 1}.0.${n}`, date: `2024-0${n + 1}-11` }));
  const notes = `${HEADINGS}<tbody>${rows((name, n) => release(name, n) + wide(`Notes about ${name}`))}</tbody>`;
  const notesAndSpan = `${HEADINGS}<tbody>${rows((name, n) => withdrawn(name, n) + wide(`Notes about ${name}`))}</tbody>`;
  const sections = `${HEADINGS}<tbody>${rows((name, n) => wide(`${name} group of releases`) + release(name, n))}</tbody>`;

  it.each([
    ['a note below every row', notes, 0, releases.map((item, n) => ({ ...item, title: `Notes about ${NAMES[n]}` }))],
    ['a section name above every row', sections, 1, releases],
    [
      'a note below every row, where another cell covers two columns',
      notesAndSpan,
      0,
      releases.map((item, n) => ({ ...item, ...(n === 2 && { version: 'Withdrawn', date: 'Withdrawn' }), title: `Notes about ${NAMES[n]}` })),
    ],
  ])('is read under the first heading only: %s', (_, table, firstRelease, expected) => {
    const items = itemsOf(page(table));
    const isRelease = (_item: unknown, at: number) => at % 2 === firstRelease;

    expect(items.filter(isRelease)).toEqual(expected);
    expect(items.filter((item, at) => !isRelease(item, at)).map(({ version, date }) => [version, date])).toEqual(
      NAMES.map(() => [undefined, undefined]),
    );
  });

  it('changes no selector of an ordinary table', () => {
    expect(selectorsOf(listOf(page(notes)))).toEqual({
      release: 'td:nth-child(1)',
      version: 'td:nth-child(2)',
      date: 'td:nth-child(3)',
      title: '+ tr td:nth-child(1)',
    });
  });

  it('is passed over in the preview of another column', async () => {
    const preview = await previewPickerSelector({ url: PAGE, html: page(notes), containerSelector: 'tbody > tr', fieldSelector: ':column(2)' });

    expect(preview).toMatchObject({ matchCount: 6, samples: releases.map((item) => item.version) });
  });
});

describe('what stays an item', () => {
  const company = (name: string, sales: number, country: string) => `<tr><td>${name}</td><td>${sales} bn</td><td>${country}</td></tr>`;
  const headings = '<thead><tr><th>Company</th><th>Sales</th><th>Country</th></tr></thead>';

  it.each([
    ['without headings', '', 'title', 'field_2'],
    ['with headings', '<tr><th>Rank</th><th>Story</th></tr>', 'story', 'story_2'],
  ])('is a story with its details in a second row, %s', (_, head, title, details) => {
    const stories = rows(
      (name, n) => `<tr><td rowspan="2">${n + 1}.</td><td><a href="/${name}">The ${name} story</a></td></tr><tr><td>${n + 7} points by ${name}</td></tr>`,
    );

    expect(itemsOf(page(`<tbody>${head}${stories}</tbody>`))).toEqual(
      NAMES.map((name, n) => ({
        rank: `${n + 1}.`,
        [title]: `The ${name} story`,
        url: `https://atlas.example/${name}`,
        [details]: `${n + 7} points by ${name}`,
      })),
    );
  });

  it('is every row of a group, linked or not', () => {
    const html = page(
      `<tbody><tr><th>Region</th><th>Country</th></tr><tr><td rowspan="2">North</td><td><a href="/river">river land</a></td></tr><tr><td>stone land</td></tr>${NAMES.slice(2)
        .map((name) => `<tr><td>${name} region</td><td><a href="/${name}">${name} land</a></td></tr>`)
        .join('')}</tbody>`,
    );

    expect(itemsOf(html).map((item) => item.country)).toEqual(NAMES.map((name) => `${name} land`));
  });

  it('is a company called Total', () => {
    const html = page(`${headings}<tbody>${rows((name, n) => company(name, n + 40, `${name} land`))}${company('Total', 200, 'France')}</tbody>`);

    expect(itemsOf(html).at(-1)).toEqual({ company: 'Total', sales: '200 bn', country: 'France' });
  });

  it('is a wide row that comes as often as the others', () => {
    const html = page(`<tbody>${rows((name) => `<tr><td colspan="2">${name}</td></tr><tr><td>${name} city</td><td>${name} land</td></tr>`)}</tbody>`);
    const tool = { ...listOf(page(`<thead>${HEAD}</thead><tbody>${rows(headed)}</tbody>`)), containerSelector: 'tbody > tr' };
    const stored = { ...tool, fields: [{ ...tool.fields[1], name: 'text', selector: 'td' }] };

    expect(itemsOf(html, stored)).toHaveLength(12);
  });
});
