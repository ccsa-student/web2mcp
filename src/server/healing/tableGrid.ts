import type { Cheerio, CheerioAPI } from 'cheerio';
import type { AnyNode, Element } from 'domhandler';

type Cells = (Element | undefined)[];

const COLUMN_RE = /^:column\((\d+)\)\s*(.*)$/;
const TOTAL_RE = /^(?:(?:grand |sub-? ?)?totals?|total g[eé]n[eé]ral|totale|sum|summe|gesamt|suma|итого|всего|合計|总计|總計)\s*:?$/iu;
const MAX_COLUMNS = 300;
const MAX_HEADINGS = 10;

const grids = new WeakMap<AnyNode, Map<AnyNode, Cells>>();
const detailSections = new WeakMap<AnyNode, boolean>();
const headRows = new WeakMap<AnyNode, Set<Element>>();
const headColumns = new WeakMap<AnyNode, Element[][]>();
const texts = new WeakMap<AnyNode, string>();

function childrenNamed(node: AnyNode, ...names: string[]): Element[] {
  const children = 'children' in node ? (node.children as AnyNode[]) : [];
  return children.filter(
    (child): child is Element => child.type === 'tag' && names.includes(child.name) && child.attribs.hidden === undefined,
  );
}

function spanOf(cell: Element, name: 'colspan' | 'rowspan'): number {
  const span = Number.parseInt(cell.attribs[name] ?? '', 10);
  return span >= 0 ? span : 1;
}

function gridOf(section: AnyNode): Map<AnyNode, Cells> {
  const known = grids.get(section);
  if (known) return known;
  const grid = new Map<AnyNode, Cells>();
  const above: { cell: Element; rowsLeft: number }[] = [];
  for (const row of childrenNamed(section, 'tr')) {
    const cells: Cells = [];
    above.forEach((span, column) => {
      if (span.rowsLeft > 0) cells[column] = span.cell;
      span.rowsLeft -= 1;
    });
    let column = 0;
    for (const cell of childrenNamed(row, 'td', 'th')) {
      while (cells[column]) column += 1;
      const end = Math.max(column + 1, Math.min(column + spanOf(cell, 'colspan'), MAX_COLUMNS));
      const rowsLeft = (spanOf(cell, 'rowspan') || Infinity) - 1;
      for (; column < end && !cells[column]; column += 1) {
        cells[column] = cell;
        if (column < MAX_COLUMNS) above[column] = { cell, rowsLeft };
      }
    }
    grid.set(row, Array.from(cells));
  }
  grids.set(section, grid);
  return grid;
}

export function cellsOf(row: AnyNode): Cells {
  return (row.parent && gridOf(row.parent).get(row)) ?? [];
}

function distinctCells(row: AnyNode): Element[] {
  return [...new Set(cellsOf(row))].filter((cell) => cell !== undefined);
}

export function isWideRow(row: AnyNode): boolean {
  const cells = distinctCells(row);
  return cells.length === 1 && spanOf(cells[0], 'colspan') > 1;
}

const tableOf = ($: CheerioAPI, within: Element) => $(within).closest('table').get(0) as Element | undefined;

function textOf($: CheerioAPI, cell: Element): string {
  const known = texts.get(cell);
  if (known !== undefined) return known;
  const unshown = 'template:not([shadowrootmode]), [hidden]';
  const $shown = $(cell).find(unshown).length > 0 ? $(cell).clone() : $(cell);
  if ($shown[0] !== cell) $shown.find(unshown).remove();
  const text = $shown.text().replace(/\s+/g, ' ').trim();
  texts.set(cell, text);
  return text;
}

function isBare($: CheerioAPI, row: AnyNode): boolean {
  return distinctCells(row).every((cell) => cell.name === 'th' || !textOf($, cell));
}

function isHeadingRow($: CheerioAPI, row: AnyNode): boolean {
  return distinctCells(row).at(-1)?.name === 'th' && isBare($, row);
}

function headsIn(row: AnyNode): number {
  return distinctCells(row).filter((cell) => cell.name === 'th').length;
}

function usualHeads(rows: AnyNode[]): number {
  return rows.map(headsIn).sort((a, b) => a - b)[(rows.length - 1) >> 1];
}

function leadingHeadings($: CheerioAPI, rows: Element[]): Element[] {
  const first = rows.find((row) => distinctCells(row).length > 1);
  const usual = usualHeads(rows);
  const isLabels = (row: Element) => headsIn(row) > usual && (isBare($, row) || (row === first && headsIn(row) >= 2));
  const firstItem = rows.findIndex((row) => !isHeadingRow($, row) && !isLabels(row));
  return rows.slice(0, firstItem < 0 ? undefined : firstItem);
}

function headingRows($: CheerioAPI, table: Element | undefined): Set<Element> {
  if (!table) return new Set();
  const known = headRows.get(table);
  if (known) return known;
  const inHead = childrenNamed(table, 'thead')
    .flatMap((head) => childrenNamed(head, 'tr'))
    .filter((row) => childrenNamed(row, 'th').length > 0);
  const rows = childrenNamed(table, 'tbody').slice(0, 1).flatMap((body) => childrenNamed(body, 'tr'));
  const isComplete = inHead.some((row) => distinctCells(row).length > 1);
  const headings = new Set(isComplete ? inHead : [...inHead, ...leadingHeadings($, rows)]);
  headRows.set(table, headings);
  return headings;
}

export function columnHeadings($: CheerioAPI, within: Element): Element[][] {
  const table = tableOf($, within);
  const known = table && headColumns.get(table);
  if (known) return known;
  const rows = [...headingRows($, table)];
  const hasFullRow = rows.some((row) => distinctCells(row).length > 1);
  const isTitle = (row: Element) => distinctCells(row).length === 1 && (hasFullRow || isWideRow(row));
  const columns: Element[][] = [];
  for (const row of rows.filter((each) => !isTitle(each)).slice(0, MAX_HEADINGS)) {
    cellsOf(row).forEach((cell, column) => {
      const headings = (columns[column] ??= []);
      const isGrouped = headings.every((heading) => spanOf(heading, 'colspan') > 1);
      if (cell && isGrouped && !headings.includes(cell) && textOf($, cell)) headings.push(cell);
    });
  }
  const headings = Array.from(columns, (each) => each ?? []);
  if (table) headColumns.set(table, headings);
  return headings;
}

export function headingText($: CheerioAPI, headings: Element[] = []): string {
  return [...new Set(headings.map((heading) => textOf($, heading)))].join(' ');
}

export function headingsOver($: CheerioAPI, cell: Element): Element[] {
  const column = cell.parent ? cellsOf(cell.parent).indexOf(cell) : -1;
  return (columnHeadings($, cell)[column] ?? []).filter((heading) => heading !== cell);
}

function hasDetailRows($: CheerioAPI, section: AnyNode): boolean {
  const known = detailSections.get(section);
  if (known !== undefined) return known;
  const rows = itemRows($, [...gridOf(section).keys()]);
  const isReached = (row: Element) => distinctCells(row).some((cell) => cell.parent !== row);
  const isStoryOrDetails = (row: Element) => {
    const own = childrenNamed(row, 'td', 'th');
    const single = own.filter((cell) => spanOf(cell, 'rowspan') === 1);
    const isLinked = $(single).find('a[href]').length > 0;
    return isReached(row) ? !isLinked : isLinked && single.length < own.length;
  };
  const hasDetails = rows.some(isReached) && rows.every(isStoryOrDetails);
  detailSections.set(section, hasDetails);
  return hasDetails;
}

export function dataCells($: CheerioAPI, row: Element): Element[] {
  const hasHeadings = columnHeadings($, row).filter((headings) => headings.length > 0).length >= 2;
  const countsSpans = hasHeadings && row.parent !== null && !hasDetailRows($, row.parent);
  return distinctCells(row).filter((cell) => (hasHeadings || cell.name === 'td') && (countsSpans || cell.parent === row));
}

export function itemRows($: CheerioAPI, matches: AnyNode[]): Element[] {
  const nodes = matches as Element[];
  if (!nodes.every((node) => node.name === 'tr')) return nodes;
  const usual = usualHeads(nodes);
  const repeatsHeading = (cell: Element | undefined, column: number, cells: Cells) =>
    cell?.name === 'th' &&
    cell !== cells[column - 1] &&
    (columnHeadings($, cell)[column] ?? []).some((heading) => heading !== cell && textOf($, heading) === textOf($, cell));
  const isHeading = (row: Element) =>
    isHeadingRow($, row) ||
    (headsIn(row) > usual && isBare($, row)) ||
    headingRows($, tableOf($, row)).has(row) ||
    cellsOf(row).some(repeatsHeading);
  const totals = new Set<Element>();
  const isTotal = (row: Element) => {
    const [label, ...others] = distinctCells(row).map((cell) => textOf($, cell)).filter(Boolean);
    if (!TOTAL_RE.test(label ?? '') || others.length === 0 || others.some((text) => /\p{L}/u.test(text) && !/\p{N}/u.test(text))) return false;
    const next = $(row).next('tr').get(0);
    return !next || isWideRow(next) || isHeading(next) || totals.has(next);
  };
  const rows = nodes.filter((row) => !isHeading(row));
  for (const row of [...rows].reverse()) if (isTotal(row)) totals.add(row);
  const sections = new Set(rows.filter(isWideRow));
  const items = rows.filter((row) => !totals.has(row) && !(sections.has(row) && sections.size * 2 < rows.length));
  return items.length > 0 ? items : nodes;
}

export function isIrregular(rows: Element[]): boolean {
  const places: string[] = [];
  return rows.filter((row) => !isWideRow(row)).some((row) => {
    const own = new Map(childrenNamed(row, 'td', 'th').map((cell, at) => [cell, `${cell.name}${at}`]));
    return cellsOf(row).some((cell, column) => {
      if (!cell) return false;
      const place = own.get(cell);
      places[column] ??= place ?? '';
      return !place || places[column] !== place;
    });
  });
}

export function findPart($: CheerioAPI, scope: AnyNode, selector: string): Cheerio<Element> {
  const [, column, inner] = COLUMN_RE.exec(selector) ?? [];
  if (!column) return $(scope).find(selector);
  const cells = isWideRow(scope) ? distinctCells(scope) : cellsOf(scope);
  const $cell = $(cells.slice(Number(column) - 1, Number(column)).filter((cell) => cell !== undefined));
  return inner ? $cell.find(inner) : $cell;
}
