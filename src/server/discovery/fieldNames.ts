import type { CheerioAPI } from 'cheerio';
import type { AnyNode, Element } from 'domhandler';
import { getElementClasses, getElementTag, splitIdentifierTokens } from '../healing/selectorUtils.js';
import { GENERIC_FIELD_STOPWORDS, KNOWN_FIELD_PATTERNS, toSnakeCase } from './domTextUtils.js';

const MOST = 0.8;
const LONGEST_LABEL = 32;
const LONG_TEXT = 35;
const FIGURE_RE = /^[#~+]?\d[\d\s.,]*(?:k|m|b|bn)?\+?$/i;
const YEAR_OR_VERSION_RE = /^(?:(?:19|20)\d{2}|\d+(?:\.\d+){2,})$/;
const MADE_BY_TOOLS_RE = /^(?:data-)?(?:svelte|astro|css|jsx|sc|emotion|tss|jss|ng|v)-/i;
const LABEL_CLASS_RE = /(?:^|[\s_-])label(?:$|[\s_-])/i;
const BADGE_LABEL_RE = /(?:^|\s)Label--|^(?=.*(?:^|\s)label(?:\s|$)).*(?:^|\s)label-/i;
const UNIT_RE = /^(?:\p{L}{1,6}|\p{Sc})$/u;
const CURRENCY_RE = /^(?:\p{Sc}|usd|eur|gbp|jpy|chf|cad|aud|nzd|sek|nok|dkk|pln|inr|cny|brl|kr|zł)$/iu;
const SCORE_RE = /\b(?:out of|of)\s+\d|\d\s*stars?\b|\brated\b/i;
const MADE_BY_RE = /^(?:.*\b(?:asked|created|opened|posted|published|started|submitted|written) )?by$/i;
const AMOUNT_WORDS = new Set(['amount', 'count', 'figure', 'has', 'num', 'number']);
const LINKING_WORDS = new Set('a an and as at for from in is of on since the to was with'.split(' '));
const DEED_WORDS = new Set('add click close copied copy download edit expand go hide learn more open permalink read search see select share show toggle view visit'.split(' '));
const THING_WORDS = new Set('badge box button card cell content field icon image img info item label link list row text tooltip value'.split(' '));

export interface PageNames {
  told?: string;
  beside?: string;
}

export function areFigures(values: string[]): boolean {
  return values.length > 0 && values.filter((value) => FIGURE_RE.test(value)).length >= values.length * MOST;
}

export function areCounts(values: string[]): boolean {
  return areFigures(values) && !values.every((value) => YEAR_OR_VERSION_RE.test(value));
}

function isMadeUp(name: string): boolean {
  if (MADE_BY_TOOLS_RE.test(name)) return true;
  const parts = name.split(/(?<=[a-z])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/);
  return /^[a-z]+$/i.test(name) && parts.length >= 3 && name.length / parts.length < 3;
}

export function withoutMadeUpWords(el: Element, tokens: string[]): string[] {
  const near = [el, ...(el.parent?.type === 'tag' ? [el.parent as Element] : [])];
  const names = near.flatMap((each) => [...getElementClasses(each), ...Object.keys(each.attribs)]);
  const isFieldWord = (token: string) => KNOWN_FIELD_PATTERNS.some((pattern) => pattern.tokens.includes(token));
  const madeUp = new Set(
    names.filter(isMadeUp).flatMap((name) => splitIdentifierTokens(name).filter((token) => !MADE_BY_TOOLS_RE.test(name) || !isFieldWord(token))),
  );
  return tokens.filter((token) => !madeUp.has(token));
}

function asName(raw: string): string | undefined {
  const text = raw.replace(/\s+/g, ' ').trim().replace(/\s*[:：]$/, '');
  if (!text || text.length > LONGEST_LABEL) return undefined;
  if (MADE_BY_RE.test(text)) return 'author';
  const words = toSnakeCase(text).split('_');
  while (LINKING_WORDS.has(words.at(-1) ?? '')) words.pop();
  while (LINKING_WORDS.has(words[0])) words.shift();
  const name = words.join('_');
  if (words.length > 4 || !/^[a-z][a-z\d_]+$/.test(name)) return undefined;
  if (DEED_WORDS.has(words[0]) || words.every((word) => THING_WORDS.has(word))) return undefined;
  return name === 'name' || name === 'headline' ? 'title' : name;
}

function asPartName(id: string): string | undefined {
  const words = splitIdentifierTokens(id);
  while (GENERIC_FIELD_STOPWORDS.has(words.at(-1) ?? '')) words.pop();
  const last = words.at(-1) ?? '';
  const known = KNOWN_FIELD_PATTERNS.find(({ tokens }) => tokens.includes(last))?.name;
  return known === 'title' ? undefined : known ?? asName(words.slice(-3).join(' '));
}

export function namesFromPage($: CheerioAPI, els: Element[], isOutside: (el: Element) => boolean): PageNames {
  const textOf = (node?: AnyNode) => (node ? $(node).text().replace(/\s+/g, ' ').trim() : '');
  const texts = els.map(textOf);
  const hasFigures = areFigures(texts.filter(Boolean));
  const isSole = new Map(
    els.map((el, i) => {
      const around = [el];
      for (let up = el.parent as Element; up?.type === 'tag' && !isOutside(up) && textOf(up) === texts[i]; up = up.parent as Element) around.push(up);
      return [el, around];
    }),
  );
  const agreed = (read: (el: Element, text: string) => string | undefined, toName = asName): string | undefined => {
    const names = els.map((el, i) => {
      for (const each of isSole.get(el) ?? []) {
        const name = toName(read(each, texts[i]) ?? '');
        if (name) return name;
      }
      return undefined;
    });
    return [...new Set(names)].find((name) => name && names.filter((other) => other === name).length >= els.length * MOST);
  };

  const wordsBefore = (el: Element) => {
    const $before = $(el).prev();
    const words = el.prev?.type === 'text' ? textOf(el.prev as AnyNode) : '';
    return words || ($before.find('a, img').length > 0 ? '' : textOf($before[0]));
  };
  const classWords = (el: Element) => withoutMadeUpWords(el, getElementClasses(el).flatMap(splitIdentifierTokens));
  const around = new Map(els.flatMap((el) => isSole.get(el)!.map((each) => [each, isSole.get(el)!] as const)));
  const saysMore = (value: Element, than: Element) => {
    const known = new Set(classWords(than));
    return around
      .get(value)!
      .flatMap(classWords)
      .some((word) => word.length >= 3 && !known.has(word) && !AMOUNT_WORDS.has(word) && !GENERIC_FIELD_STOPWORDS.has(word));
  };
  const isLabel = (value: Element, el?: Element) => {
    if (!el) return false;
    const named = el.attribs.class ?? '';
    return ['label', 'dt'].includes(getElementTag(el)) || (LABEL_CLASS_RE.test(named) && !BADGE_LABEL_RE.test(named) && !saysMore(value, el));
  };
  const unitAfter = (el: Element) => {
    const $after = $(el).next();
    const unit = textOf($after[0]);
    const isPressed = $after.closest('a, button').length > 0 || $after.find('a, button').length > 0;
    if (!UNIT_RE.test(unit) || $after.attr('class') || isPressed) return undefined;
    return CURRENCY_RE.test(unit) ? 'price' : unit;
  };
  const label = (el: Element, text: string) => {
    const before = getElementTag(el) === 'dd' ? $(el).prevAll('dt')[0] : $(el).prev()[0];
    const after = $(el).next()[0];
    const words = wordsBefore(el);
    if (/[:：]$|\bby$/i.test(words)) return words;
    if (isLabel(el, before)) return textOf(before);
    if (hasFigures && isLabel(el, after)) return textOf(after);
    if (text.length >= LONG_TEXT) return undefined;
    const lead = el.children.find(textOf);
    return (lead?.type === 'text' ? /^(\p{L}[^:：]*)[:：](?!\/\/)/u : /^(\p{L}[^:：]*)[:：]$/u).exec(textOf(lead))?.[1];
  };
  const saying = (el: Element, text: string) => {
    const { 'data-label': own, 'aria-label': spoken, title } = el.attribs;
    if (own) return own;
    const link = $(el).closest('a, button')[0] as Element | undefined;
    if (link && !isOutside(link) && !hasFigures) return undefined;
    const said = spoken ?? title ?? (hasFigures ? $(el).find('svg[aria-label]').attr('aria-label') : undefined);
    return said && !SCORE_RE.test(said) ? said.replace(hasFigures ? text : '', '') : undefined;
  };
  const isVaried = new Set(texts).size > 1;
  return {
    told: agreed(label) ?? agreed(saying) ?? agreed((el) => el.attribs['data-testid'], asPartName),
    beside:
      (isVaried ? agreed((el) => (el.prev?.type === 'text' ? textOf(el.prev as AnyNode) : '')) : undefined) ??
      (hasFigures ? agreed(unitAfter) : undefined),
  };
}
