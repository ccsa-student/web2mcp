import * as cheerio from 'cheerio';
import { describe, expect, it } from 'vitest';
import { cellsOf, itemRows } from '../src/server/healing/tableGrid.js';

describe('the grid of a table', () => {
  const grid = (body: string) => {
    const $ = cheerio.load(`<table><tbody>${body}</tbody></table>`);
    return { $, rows: $('tr').toArray() };
  };

  it('stays small when many wide cells reach down a long table', () => {
    const { rows } = grid(`<tr>${'<td colspan="1000" rowspan="0">x</td>'.repeat(100)}</tr>${'<tr><td>a</td></tr>'.repeat(500)}`);

    expect(rows.map((row) => cellsOf(row).length)).toEqual([399, ...Array(500).fill(301)]);
  });

  it('leaves no cell out of a wide table without spans', () => {
    const { rows } = grid(`<tr>${'<td>x</td>'.repeat(400)}</tr>`.repeat(2));

    expect(rows.map((row) => cellsOf(row).length)).toEqual([400, 400]);
  });

  it('takes a label without its hidden part', () => {
    const { $, rows } = grid(
      `<tr><td>river</td><td>4</td></tr><tr><td>stone</td><td>5</td></tr><tr><td>Total<span hidden> of all lands</span></td><td>9</td></tr>`,
    );

    expect(itemRows($, rows)).toEqual(rows.slice(0, 2));
  });
});
