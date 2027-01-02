import * as cheerio from 'cheerio';
import { describe, expect, it } from 'vitest';
import type { Item } from '../scripts/benchmark-grade.js';
import { describeTotals, gradeRepair, type Answer, type PagePair } from '../scripts/benchmark-repair-grade.js';
import { madePairs } from '../scripts/benchmark-repair-pages.js';
import { runPair } from '../scripts/benchmark-repair-run.js';

const truth: Item[] = [
  { title: 'Oak Lamp', url: 'https://shop.example/p/1', price: '$20.00', rating: '4.5' },
  { title: 'Pine Desk', url: 'https://shop.example/p/2', price: '$30.00' },
  { title: 'Wool Rug', url: 'https://shop.example/p/3', price: '$40.00', rating: '3.5' },
];
const pair: PagePair = { page: 'shop', change: 'any', url: 'https://shop.example/', before: '', after: '', truthBefore: truth, truthAfter: truth };
const read = (rows: Item[]): Item[] => rows.map(({ title, ...row }) => ({ name: title, ...row }));
const right = read(truth);
const oldPrice = right.map((row) => ({ ...row, price: '$99.00' }));
const noRating = right.map(({ rating: _, ...row }) => row);
const answer = (items: Item[], rest: Partial<Answer> = {}): Answer => ({ ok: true, healed: false, items, issues: [], ...rest });

describe('grading what a tool made from the old page does on the new page', () => {
  it.each<[string, Item[], Answer, object]>([
    ['leaves a readable page alone', right, answer(right), { needed: false, outcome: 'fine' }],
    ['repairs without need', right, answer(right, { healed: true }), { needed: false, outcome: 'false alarm' }],
    ['warns without need', right, answer(right, { issues: ['price is odd'] }), { needed: false, outcome: 'false alarm', reason: 'price is odd' }],
    ['fails without need', right, answer(right, { ok: false }), { needed: false, outcome: 'false alarm', reason: 'the run failed' }],
    ['breaks a readable page', right, answer(oldPrice, { healed: true }), { needed: false, outcome: 'repaired wrongly' }],
    [
      'returns wrong values as good',
      oldPrice,
      answer(oldPrice),
      { needed: true, outcome: 'missed', reason: 'price is wrong for 3 of 3 items, such as "$99.00" instead of "$20.00"' },
    ],
    ['returns some of the items as good', right.slice(0, 1), answer(right.slice(0, 1)), { needed: true, outcome: 'missed', reason: '1 items returned, the page shows 3' }],
    ['returns wrong values with a warning', oldPrice, answer(oldPrice, { issues: ['price is odd'] }), { needed: true, outcome: 'warned' }],
    ['gives up', [], answer([], { ok: false, issues: ['no items'] }), { needed: true, outcome: 'failed honestly', reason: 'no items' }],
    ['repairs everything', [], answer(right, { healed: true }), { needed: true, outcome: 'repaired rightly' }],
    ['loses an optional field', [], answer(noRating, { healed: true }), { needed: true, outcome: 'repaired in part', reason: 'rating is missing for 2 of 3 items' }],
    ['takes another value', [], answer(oldPrice, { healed: true }), { needed: true, outcome: 'repaired wrongly' }],
    ['returns things that are not items', [], answer([...right, { name: 'About us' }], { healed: true }), { needed: true, outcome: 'repaired wrongly' }],
    ['returns fewer items, one of them wrong', [], answer(oldPrice.slice(1), { healed: true }), { needed: true, outcome: 'repaired wrongly' }],
  ])('a run that %s', (_, unrepaired, result, expected) => {
    expect(gradeRepair(pair, right, unrepaired, result)).toEqual('reason' in expected ? expected : expect.objectContaining(expected));
  });

  it('does not measure a tool that never read a field of the truth', () => {
    expect(gradeRepair(pair, noRating, right, answer(right))).toEqual({
      needed: false,
      outcome: 'not measured',
      reason: 'the tool did not read rating on the old page',
    });
  });

  it('compares text without regard to case and spacing, and links without the part after #', () => {
    const shown = right.map((row) => ({ ...row, name: ` ${String(row.name).toUpperCase()} `, url: `${row.url}/#top` }));
    expect(gradeRepair(pair, shown, shown, answer(shown)).outcome).toBe('fine');
  });
});

describe('the totals', () => {
  it('count what broke apart from what did not', () => {
    const totals = describeTotals([
      { needed: true, outcome: 'missed' },
      { needed: true, outcome: 'repaired rightly' },
      { needed: true, outcome: 'repaired wrongly' },
      { needed: false, outcome: 'repaired wrongly' },
      { needed: false, outcome: 'fine' },
      { needed: false, outcome: 'not measured' },
    ]);
    expect(totals).toBe(
      [
        'Pages that broke the old tool: 3',
        '  noticed 2, missed 1',
        '  repaired rightly 1, in part 0, wrongly 1; only warned 0; failed honestly 0',
        'Pages the old tool still read: 2',
        '  left alone 1, false alarms 1',
        'Answers that said ok with wrong or incomplete data: 3',
        'Not measured: 1',
      ].join('\n'),
    );
  });
});

describe('the made page pairs', () => {
  it('show every value of the truth on both pages', () => {
    const absent = madePairs().flatMap(({ page, change, before, after, truthBefore, truthAfter }) =>
      [[before, truthBefore] as const, [after, truthAfter] as const].flatMap(([html, rows]) => {
        const $ = cheerio.load(html);
        const shown = new Set([
          ...$('main *').toArray().map((el) => $(el).text()),
          ...$('main a').toArray().map((el) => $(el).attr('href')),
        ]);
        return rows.flatMap((row) => Object.values(row).filter((value) => !shown.has(String(value))).map((value) => `${page} | ${change} | ${value}`));
      }),
    );
    expect(absent).toEqual([]);
  });

  it('are read in full by the tool made from them, without a network', async () => {
    const unchanged = madePairs().filter(({ change }) => change === 'nothing');
    expect(unchanged).toHaveLength(5);
    for (const each of unchanged) expect(await runPair(each), each.page).toEqual({ needed: false, outcome: 'fine' });
  });
});
