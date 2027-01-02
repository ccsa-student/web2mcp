import type { CheerioAPI } from 'cheerio';
import type { AnyNode } from 'domhandler';
import { addedPrices, amountOf, codesOf, DECIMALS_RE, homeCurrency, readPrice, thousandsIn } from '../../shared/prices.js';
import type { FieldRecipe } from '../../shared/types.js';

type Row = Record<string, unknown>;
type Found = { value?: number; code?: string };
type Column = { thousands: Set<string>; hasCents: boolean };

export interface PricePage {
  fields: FieldRecipe[];
  rows: Row[];
  $?: CheerioAPI;
}

const notes = new WeakMap<object, { page: PricePage; scope?: AnyNode }>();

export function noteRow(page: PricePage, row: Row, scope?: AnyNode): void {
  page.rows.push(row);
  notes.set(row, { page, scope });
}

function piecesOf(node: AnyNode): string {
  if (node.type === 'text') return `${node.data.replace(/\s+/g, '')}\t`;
  if (node.type !== 'tag' && node.type !== 'root') return '';
  const inside = node.children.map(piecesOf).join('');
  return node.type === 'tag' && /^(?:td|th|tr|li|p|dt|dd|h[1-6])$/.test(node.name) ? `\n${inside}\n` : inside;
}

function arePrices(pieces: string, first: string, second: string): boolean {
  const gap = '[^\\p{L}\\d\\n]*';
  const signBefore = `\\p{Sc}\\t*${first}${gap}\\p{Sc}\\t*${second}(?!\\d)`;
  const signBehind = `${first}\\t*\\p{Sc}${gap}${second}\\t*\\p{Sc}(?!\\d)`;
  return new RegExp(`${signBefore}|${signBehind}`, 'u').test(pieces);
}

function isWhole(scope: AnyNode, written: string, isShown: boolean): boolean {
  const number = written.replace(/\s|[.,][^\d.,]+$/g, '');
  const pieces = piecesOf(scope);
  if (!pieces.includes(number)) return !isShown && !pieces.replaceAll('\t', '').includes(number);
  if (DECIMALS_RE.test(written)) return true;
  const exact = number.replaceAll('.', '\\.');
  const centsAfter = new RegExp(`${exact}[^\\p{L}\\d\\n]{1,9}\\d\\d(?![^\\t\\n])`, 'u');
  const wholeBefore = new RegExp(`(?<![^\\t\\n])\\d{1,7}[.,]?\\t[^\\p{L}\\d\\n]{0,9}${exact}`, 'u');
  const hasCentsBeside = centsAfter.test(pieces) && !arePrices(pieces, exact, '\\d\\d');
  const isItsCents = number.length === 2 && wholeBefore.test(pieces) && !arePrices(pieces, '\\d{1,7}[.,]?', exact);
  return !hasCentsBeside && !isItsCents;
}

function currencyOfPage({ $ }: PricePage): { stated?: string; likely?: string } {
  if (!$) return {};
  const linked = $('script[type="application/ld+json"]').text().matchAll(/"priceCurrency"\s*:\s*"([A-Z]{3})"/g);
  const tagged = $('meta[property$="price:currency"], [itemprop="priceCurrency"]').toArray();
  const codes = new Set([...linked].map(([, code]) => code).concat(tagged.flatMap((el) => $(el).attr('content') ?? [])));
  const stated = codes.size === 1 ? [...codes][0] : undefined;
  return { stated, likely: codes.size > 0 ? stated : homeCurrency($('html').attr('lang')) };
}

function ownCodes(row: Row, fields: FieldRecipe[]): string[] | undefined {
  const named = fields.filter(({ name, valueType }) => valueType === 'currency' || /currency/i.test(name));
  const text = named.length === 1 ? String(row[named[0].name] ?? '').trim() : '';
  const codes = codesOf(text);
  if (codes.length > 0) return codes;
  return /^[A-Z]{3}$/.test(text) ? [text] : undefined;
}

export function withPrices(data: unknown): unknown {
  const rows = (Array.isArray(data) ? data : [data]) as Row[];
  const pages = [...new Set(rows.flatMap((row) => notes.get(row)?.page ?? []))];
  const currencies = new Map(pages.map((page) => [page, currencyOfPage(page)]));
  const columns = new Map<string, Column>();
  const readColumn = (name: string): Column => {
    const texts = pages.flatMap((page) => page.rows.map((row) => String(row[name] ?? '')));
    const numbers = texts.flatMap((text) => readPrice(text)?.number ?? []);
    return { thousands: thousandsIn(numbers), hasCents: texts.some((text) => /^\d+\.\d+$/.test(text)) };
  };
  const read = (row: Row, { name, attribute, strategy }: FieldRecipe): Found => {
    const { page, scope } = notes.get(row)!;
    const { stated, likely } = currencies.get(page)!;
    if (!columns.has(name)) columns.set(name, readColumn(name));
    const { thousands, hasCents } = columns.get(name)!;
    const own = ownCodes(row, page.fields);
    const value = row[name];
    const price = typeof value === 'string' ? readPrice(value) : undefined;
    if (!price) {
      const isPlain = typeof value === 'number' ? value >= 0 : /^\d+(?:\.\d{1,2})?$/.test(String(value));
      return isPlain && (hasCents || strategy === 'jsonld') ? { value: Number(value), code: own?.length === 1 ? own[0] : own ? undefined : stated } : {};
    }
    const isShown = !attribute && !['jsonld', 'opengraph', 'hydration'].includes(strategy);
    if (scope && !isWhole(scope, price.number, isShown)) return {};
    const codes = own ? price.codes.filter((code) => own.includes(code)) : price.codes;
    const code = codes.length === 1 ? codes[0] : codes.find((each) => each === likely);
    return { value: amountOf(price.number, thousands, code ? [code] : codes), code };
  };
  const filled = rows.map((row) => {
    const note = notes.get(row);
    if (!note) return row;
    const added = addedPrices(note.page.fields).flatMap(({ field, amount, currency }) => {
      const { value, code } = read(row, field);
      return [[amount, value], [currency, code]];
    });
    return { ...row, ...Object.fromEntries(added.filter(([name, value]) => name !== undefined && value !== undefined)) };
  });
  return Array.isArray(data) ? filled : filled[0];
}
