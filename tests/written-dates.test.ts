import http from 'node:http';
import * as cheerio from 'cheerio';
import { describe, expect, it } from 'vitest';
import { dateWithin, inferValueType } from '../src/server/discovery/fingerprint.js';
import { buildPortableExportBundle } from '../src/server/export/portableExporter.js';
import { extractJsonToolData, extractToolData } from '../src/server/healing/contractValidator.js';
import { executeTool } from '../src/server/healing/healingEngine.js';
import type { FieldRecipe, SiteBlueprint, ToolSpec } from '../src/shared/types.js';

const PAGE = 'https://news.example/';

const field = (name: string, rest: Partial<FieldRecipe> = {}): FieldRecipe => ({
  name,
  description: '',
  strategy: 'css',
  selector: `.${name}`,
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
const DATE = field('date', { transform: 'date' });
const toolWith = (rest: Partial<ToolSpec> = {}): ToolSpec => ({
  id: 'tool',
  name: 'read',
  description: '',
  kind: 'collection',
  method: 'GET',
  urlTemplate: PAGE,
  containerSelector: 'li',
  params: [],
  fields: [field('name'), DATE],
  minItems: 1,
  ...rest,
});
const siteWith = (tool: ToolSpec, origin = 'https://news.example'): SiteBlueprint => ({
  id: 'site',
  slug: 'news',
  name: 'News',
  url: `${origin}/`,
  origin,
  description: '',
  status: 'healthy',
  version: 1,
  allowLocalhost: true,
  tools: [tool],
  createdAt: '2026-12-31T12:00:00.000Z',
  updatedAt: '2026-12-31T12:00:00.000Z',
});
const pageOf = (dates: string[], lang = '') =>
  `<!doctype html><html${lang && ` lang="${lang}"`}><body><ul>${dates
    .map((date, n) => `<li><b class="name">Story ${date} ${n}</b><span class="date">${date}</span></li>`)
    .join('')}</ul></body></html>`;
const datesOf = (data: unknown) => (data as Record<string, unknown>[]).map(({ date }) => date);

const code = buildPortableExportBundle(siteWith(toolWith())).files.find(({ path }) => path === 'server.mjs')!.content;
const exported = new Function(
  'cheerio',
  `${code.slice(code.indexOf('const PRICE_RE'), code.indexOf('function logStderr('))}
  ${code.slice(code.indexOf('function resolveJsonPath('), code.indexOf('function buildZodInputShape('))}
  return { extractHtmlToolData, extractJsonToolData };`,
)(cheerio);

const LISTS: Array<[string, string, string[], string[]]> = [
  ['a day above 12 makes the column day first', '', ['Posted 08/04/2025', 'Posted 14/04/2025'], ['2025-04-08', '2025-04-14']],
  ['a day above 12 makes the column month first', '', ['04/08/2025', '04/14/2025'], ['2025-04-08', '2025-04-14']],
  ['the values win over the language', 'en-US', ['08-04-2025', '14-04-2025'], ['2025-04-08', '2025-04-14']],
  ['a day-first language decides', 'en-GB', ['08/04/2025', '09/04/2025'], ['2025-04-08', '2025-04-09']],
  ['a language without a region decides', 'fr', ['08/04/2025'], ['2025-04-08']],
  ['a month-first language decides', 'en_US', ['08/04/2025', '09/04/2025'], ['2025-08-04', '2025-09-04']],
  ['English without a region leaves it open', 'en', ['Posted 08/04/2025'], ['08/04/2025']],
  ['a language that puts the year first leaves it open', 'ja', ['08/04/2025'], ['08/04/2025']],
  ['an unknown language leaves it open', 'xx', ['08/04/2025'], ['08/04/2025']],
  ['no language leaves it open', '', ['08/04/2025'], ['08/04/2025']],
  ['values that contradict each other stay as written', 'en-GB', ['14/04/2025', '04/15/2025', '08/04/2025'], ['14/04/2025', '04/15/2025', '08/04/2025']],
  ['a day that does not exist stays as written', 'en-GB', ['31/02/2025', '08/04/2025'], ['31/02/2025', '2025-04-08']],
  ['dotted dates are day first', 'en-US', ['10.03.2025', '1. 4. 2025'], ['2025-03-10', '2025-04-01']],
  ['dotted dates and slashes share one order', 'en-US', ['10.03.2025', '08/04/2025'], ['2025-03-10', '2025-04-08']],
  ['a year of two digits stays as written', 'en-GB', ['08/04/25'], ['08/04/25']],
  [
    'dates that were right stay the same',
    '',
    ['2025-04-08', 'Jan 5, 2026', '5 January 2026', 'Monday, 5 May 2025', 'February 2025', '2025/04/08', 'Mar 10', 'Lamps 2026'],
    ['2025-04-08', '2026-01-05', '2026-01-05', '2025-05-05', '2025-02-01', '2025-04-08', 'Mar 10', '2026'],
  ],
  ['German months', 'de', ['Montag, 3. März 2025', '4. Dez. 2025', '5. April 2025', 'Jänner 2025'], ['2025-03-03', '2025-12-04', '2025-04-05', '2025-01-01']],
  ['French months', 'fr', ['Publié le 3 février 2025', '1er AOÛT 2025', 'mar. 3 juin 2025', '9 déc. 2025'], ['2025-02-03', '2025-08-01', '2025-06-03', '2025-12-09']],
  ['Spanish months', 'es', ['3 de enero de 2025', '4 ago 2025', '5 de septiembre del 2025'], ['2025-01-03', '2025-08-04', '2025-09-05']],
  ['Italian months', 'it', ['3 maggio 2025', '4 gen 2025', '1º luglio 2025'], ['2025-05-03', '2025-01-04', '2025-07-01']],
  ['Portuguese months', 'pt-BR', ['3 de março de 2025', '4 out. 2025', '5 de dezembro, 2025'], ['2025-03-03', '2025-10-04', '2025-12-05']],
  ['Dutch months', 'nl', ['3 maart 2025', '4 mrt. 2025', '5 mei 2025'], ['2025-03-03', '2025-03-04', '2025-05-05']],
  ['a named day that does not exist stays as written', 'fr', ['31 avril 2025'], ['31 avril 2025']],
];

describe('Dates of a list', () => {
  it.each(LISTS)('%s', (_, lang, dates, expected) => {
    const html = pageOf(dates, lang);

    expect(datesOf(extractToolData(html, toolWith(), PAGE).data)).toEqual(expected);
    expect(datesOf(exported.extractHtmlToolData(cheerio.load(html), toolWith(), PAGE).data)).toEqual(expected);
  });

  it('are worked out from the whole page when only a part is asked for', () => {
    const html = pageOf(['08/04/2025', '14/04/2025']);

    expect(datesOf(extractToolData(html, toolWith(), PAGE, { limit: 1 }).data)).toEqual(['2025-04-08']);
  });

  it('are worked out per column', () => {
    const fields = [DATE, field('ends', { transform: 'date' })];
    const html = '<li><i class="date">08/04/2025</i><i class="ends">04/14/2025</i></li><li><i class="date">14/04/2025</i><i class="ends">05/06/2025</i></li>';
    const expected = [
      { date: '2025-04-08', ends: '2025-04-14' },
      { date: '2025-04-14', ends: '2025-05-06' },
    ];

    expect(extractToolData(html, toolWith({ fields }), PAGE).data).toEqual(expected);
    expect(exported.extractHtmlToolData(cheerio.load(html), toolWith({ fields }), PAGE).data).toEqual(expected);
  });

  it('are worked out from every date of an item that holds several', () => {
    const fields = [{ ...DATE, multiple: true }];
    const html = '<li><i class="date">08/04/2025</i><i class="date">14/04/2025</i></li>';
    const expected = [{ date: ['2025-04-08', '2025-04-14'] }];

    expect(extractToolData(html, toolWith({ fields }), PAGE).data).toEqual(expected);
    expect(exported.extractHtmlToolData(cheerio.load(html), toolWith({ fields }), PAGE).data).toEqual(expected);
  });

  it('are worked out in the answer of a JSON API', () => {
    const tool = toolWith({ sourceMode: 'json_api', itemsJsonPath: '$', fields: [{ ...DATE, selector: 'date' }] });
    const answer = [{ date: '08/04/2025' }, { date: '14/04/2025' }];

    expect(datesOf(extractJsonToolData(answer, tool, PAGE).data)).toEqual(['2025-04-08', '2025-04-14']);
    expect(datesOf(exported.extractJsonToolData(answer, tool, PAGE).data)).toEqual(['2025-04-08', '2025-04-14']);
  });
});

describe('The single date of a detail page', () => {
  it.each([
    ['08/04/2025', 'en-GB', '2025-04-08'],
    ['08/04/2025', 'en', '08/04/2025'],
    ['14/04/2025', 'en', '2025-04-14'],
    ['10.03.2025', '', '2025-03-10'],
  ])('%s on a page in "%s"', (date, lang, expected) => {
    const html = pageOf([date], lang);

    for (const kind of ['detail', 'structured'] as const) {
      const tool = toolWith({ kind, containerSelector: undefined, fields: [DATE] });
      expect(extractToolData(html, tool, PAGE).data).toMatchObject({ date: expected });
      expect(exported.extractHtmlToolData(cheerio.load(html), tool, PAGE).data).toMatchObject({ date: expected });
    }
  });
});

describe('Dates of a list of several pages', () => {
  const PAGES = [['08/04/2025', '09/04/2025'], ['14/04/2025'], ['05/06/2025']];
  const EXPECTED = ['2025-04-08', '2025-04-09', '2025-04-14', '2025-06-05'];
  const maxPages = { name: 'maxPages', type: 'number' as const, description: '', required: false, in: 'filter' as const };

  const readAll = async (tool: ToolSpec, answer: (page: number) => string) => {
    const server = http.createServer((req, res) => {
      const page = Number(new URL(req.url!, PAGE).searchParams.get('page') ?? 1);
      res.setHeader('content-type', tool.sourceMode ? 'application/json' : 'text/html').end(answer(page));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const local = { ...tool, urlTemplate: `${origin}/`, params: [maxPages] };
    try {
      return await executeTool({ blueprint: siteWith(local, origin), toolName: 'read', params: { maxPages: 3 }, allowLocalhost: true });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  };

  it('have one order across the pages, whatever the language says', async () => {
    const tool = toolWith({ paginationSelector: 'a.next' });
    const result = await readAll(tool, (page) => `${pageOf(PAGES[page - 1], 'en-US')}${page < 3 ? `<a class="next" href="/?page=${page + 1}">Next</a>` : ''}`);

    expect(result.pagesFetched).toBe(3);
    expect(datesOf(result.data)).toEqual(EXPECTED);
  });

  it('have one order across the pages of a JSON API', async () => {
    const tool = toolWith({
      sourceMode: 'json_api',
      itemsJsonPath: '$',
      fields: [{ ...DATE, selector: 'date' }],
      jsonPagination: { mode: 'page', paramName: 'page' },
    });
    const result = await readAll(tool, (page) => JSON.stringify((PAGES[page - 1] ?? []).map((date) => ({ date }))));

    expect(result.pagesFetched).toBe(3);
    expect(datesOf(result.data)).toEqual(EXPECTED);
  });
});

describe('Recognising dates', () => {
  it.each([
    ['Erstellt am 10.03.2025 um 9:30', '10.03.2025'],
    ['Publié le 3 février 2025 à 9h', '3 février 2025'],
    ['4 out of 5 stars', undefined],
    ['Laptop Gen 5', undefined],
    ['Box set 2025', '2025'],
    ['Version 1.2.3', undefined],
  ])('finds the date within "%s"', (text, expected) => {
    expect(dateWithin(text)).toBe(expected);
  });

  it.each(['10.03.2025', '3 février 2025', '3. März 2025'])('takes a column of "%s" for dates', (text) => {
    expect(inferValueType([text])).toBe('date');
  });
});
