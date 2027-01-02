import querystring from 'node:querystring';
import type { CheerioAPI } from 'cheerio';
import type { ToolParam, ToolSpec } from '../../shared/types.js';
import { extractReadableText } from '../discovery/domTextUtils.js';

export const WORD_INPUT = /^(?:q|s|k|query|search(?:_?[a-z]+)?|terms?|text|keywords?|phrase)$/i;
export const NOTHING_FOUND_RE = /(?<![\d.,])\b(?:no|0|zero)\s+(?:(?!more\b)\w+\s+)?(?:results?|matches|hits)\b|\bno\s+(?:(?!more\b)\w+\s+)?(?:items?|products?|matches)\s+(?:were\s+|was\s+)?found\b|\bnothing\s+(?:was\s+)?found\b|\b(?:did|could)(?:\s+not|n['’]t)\s+(?:match|find)\s+any|keine\s+(?:ergebnisse|treffer)|nichts\s+gefunden|aucun\s+résultat|(?:sin|ning[uú]n)\s+resultados?|nessun\s+risultato|nenhum\s+resultado|не\s+найдено|見つかりません|没有找到|未找到|결과가\s?없/i;
export const NOT_RESULTS = 'script, style, noscript, template, nav, footer, aside, dialog, select, [hidden], [aria-hidden="true"], .hidden:not([class*=":"]), .d-none, [style*="display:none"], [style*="display: none"]';

export const STOP_WORDS = [
  'about after all also and any are because been before being between both but can did does each for from had has have her here his how into its just more most not now off only other our out over own same she should some such than that the their them then there these they this those through too under until very was were what when where which while who whom why will with would you your',
  'aber als auch auf aus bei das dem den der des die ein eine einem einen einer eines für ich ist mit nach nicht oder sich sie sind über und vom von was wie wir zum zur',
  'aux avec ces cette dans des est les par pas plus pour que qui ses son sont sur une',
  'como con del las los más para por que sus una unos',
  'che con della delle dei gli nel per sono una',
  'com das dos não para por que seu sua uma',
  'een het met niet van voor zijn',
  'а в во для за и из к как на не но о он от по с со у что это я',
  '的 了 在 是 和 与 及 の は を に が で と も へ や から まで します です ます した する',
].join(' ').split(' ');

export interface KnownItem { word: string; titles: string[]; }

const squash = (text: string): string => text.replace(/\s+/g, ' ').trim().toLowerCase();
const stopWords = new Set(STOP_WORDS);
const isTellingWord = (word: string): boolean => !stopWords.has(word.toLowerCase()) && ([...word].length > 2 || !/\p{Script=Latin}/u.test(word));

export function wordInputOf({ kind, sourceMode, params }: ToolSpec): ToolParam | undefined {
  const isJson = sourceMode === 'json_api';
  if (kind !== 'search' && !(isJson && kind === 'collection')) return undefined;
  const inputs = params.filter(({ type, in: place = 'url', required, defaultValue = '' }) => type === 'string' && place !== 'url' && place !== 'filter' && defaultValue === '' && (required || !isJson));
  return inputs.find(({ name, queryParamName = '' }) => WORD_INPUT.test(name) || WORD_INPUT.test(queryParamName));
}

export function titleFieldOf({ fields }: ToolSpec) {
  const texts = fields.filter(({ valueType, multiple, transform }) => valueType === 'text' && !multiple && transform !== 'join_text');
  return texts.find(({ name }) => /^(?:title|name|headline)$/.test(name)) ?? texts[0];
}

function titlesIn(tool: ToolSpec, rows: Record<string, unknown>[]): string[] {
  const name = titleFieldOf(tool)?.name;
  return name ? rows.map((row) => String(row?.[name] ?? '')) : [];
}

export function knownIn(list: ToolSpec, search: ToolSpec, rows: unknown): KnownItem | undefined {
  if (!Array.isArray(rows)) return undefined;
  const needed = new Set([...list.fields, ...search.fields].filter(({ required }) => required).map(({ name }) => name));
  const names = list.fields.map(({ name }) => name).filter((name) => needed.has(name));
  const isComplete = (row: Record<string, unknown>) => names.every((name) => String(row?.[name] ?? '').trim() !== '');
  return pickKnown(titlesIn(list, rows.filter(isComplete)), titlesIn(list, rows.filter((row) => !isComplete(row))));
}

export function savedTitles(tool: ToolSpec): string[] { return (titleFieldOf(tool)?.fingerprint.sampleValues ?? []).filter((text) => text.length < 117); }

function wordsIn(title: string): string[] {
  const parts = [...new Intl.Segmenter('en', { granularity: 'word' }).segment(title)];
  return parts.filter(({ isWordLike, segment }) => isWordLike && /\p{L}/u.test(segment) && isTellingWord(segment)).map(({ segment }) => segment);
}

export function pickKnown(found: string[], lacking: string[] = []): KnownItem | undefined {
  const spoiled = new Set(lacking.flatMap(wordsIn));
  const titles = [...new Set(found.map((title) => title.trim()).filter(Boolean))];
  if (titles.length * 2 <= found.length) return undefined;
  const words = titles.map((title) => new Set(wordsIn(title)));
  const ranked = [...new Set(words.flatMap((each) => [...each]))].map((word) => {
    const holding = titles.filter((_, at) => words[at].has(word));
    const telling = holding.map(squash).filter((title) => title !== squash(word));
    const rank = telling.length === 0 ? 2 : Number(telling.length < 2 || holding.length * 2 > titles.length);
    return { word, titles: telling, rank };
  });
  const [best] = ranked.sort(
    (a, b) => Number(spoiled.has(a.word)) - Number(spoiled.has(b.word)) || a.rank - b.rank || b.word.length - a.word.length,
  );
  return best && { word: best.word, titles: best.titles };
}

export function pageText($: CheerioAPI): string {
  const $body = $('body').clone();
  $body.find(NOT_RESULTS).remove();
  return extractReadableText($, $body);
}

export function jsonText(payload: unknown): string {
  if (typeof payload === 'string') return payload;
  return payload && typeof payload === 'object' ? Object.values(payload).map(jsonText).join('\n') : '';
}

export function showsKnown(text: string, { titles }: KnownItem): boolean { return titles.some((title) => squash(text).includes(title)); }

export function findsKnown(rows: Record<string, unknown>[], known: KnownItem): boolean {
  const holds = rows.map((row) => squash(jsonText(row)).includes(squash(known.word)));
  return showsKnown(jsonText(rows), known) && holds.filter(Boolean).length * 2 >= rows.length;
}

export function isAnswerOf(askedUrl: string, finalUrl: string, params: Record<string, unknown>): boolean {
  const pathOf = (url: string) => querystring.unescape(new URL(url).pathname.replace(/\/$/, ''));
  const sent = Object.values(params).map((value) => squash(String(value ?? ''))).filter(Boolean);
  const parts = [...new URL(finalUrl).searchParams.values(), ...pathOf(finalUrl).split('/')];
  return pathOf(askedUrl) === pathOf(finalUrl) || parts.some((part) => sent.includes(squash(part)));
}
