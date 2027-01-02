export type FieldKind = 'text' | 'url' | 'date' | 'price' | 'number';
export type Item = Record<string, unknown>;

export interface RequiredField {
  name: string;
  kind: FieldKind;
}

export interface Expectation {
  category: string;
  name: string;
  url: string;
  needsBrowser: boolean;
  list: string;
  minItems: number;
  itemLinkPattern: string | null;
  requiredFields: RequiredField[];
  decoys: Array<{ text: string; url: string }>;
  fixedFacts: Array<{ title: string; url?: string }>;
}

export interface LivePage {
  text: string;
  links: string[];
}

export interface Run {
  items: Item[];
  images?: string[];
  error?: string;
}

export interface Grade {
  level: 0 | 1 | 2 | 3 | 4;
  reason?: string;
  outOfDate: string[];
}

const MOST = 0.9;
const MONTH = '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\\.?';
const DATE = new RegExp(
  [
    '\\b\\d{4}-\\d{2}(?:-\\d{2})?\\b',
    '\\b\\d{1,2}[/.]\\d{1,2}[/.]\\d{2,4}\\b',
    `\\b${MONTH}\\s+\\d{1,2}\\b`,
    `\\b\\d{1,2}\\s+${MONTH}`,
    `\\b${MONTH}\\s+\\d{4}\\b`,
    '\\b\\d+\\s*(?:s|sec|second|m|min|minute|h|hr|hour|d|day|w|week|mo|month|y|yr|year)s?\\s+ago\\b',
    '\\b(?:yesterday|today|tomorrow|just now)\\b',
    '\\b(?:mon|tues|wednes|thurs|fri|satur|sun)day\\b',
    '\\b(?:19|20)\\d{2}\\b',
  ].join('|'),
  'i',
);
const PRICE = /(?:[$€£¥]|\b(?:USD|EUR|GBP)\b)\s?\d|\d[\d.,]*\s?(?:[$€£¥]|\b(?:USD|EUR|GBP)\b)/;

const plain = (value: unknown): string =>
  typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
export const squash = (value: unknown): string =>
  plain(value).replace(/\s+/g, ' ').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').toLowerCase();
export const isUrl = (value: unknown): boolean => /^https?:\/\/\S+$/.test(plain(value));

const KIND: Record<FieldKind, (value: unknown) => boolean> = {
  text: (value) => !isUrl(value) && squash(value).length >= 2,
  url: isUrl,
  date: (value) => !isUrl(value) && DATE.test(plain(value)),
  price: (value) => !isUrl(value) && PRICE.test(plain(value)),
  number: (value) => !isUrl(value) && /\d/.test(plain(value)),
};

export function linkId(link: unknown): string {
  try {
    const url = new URL(plain(link));
    return url.origin + url.pathname.replace(/\/$/, '') + url.search;
  } catch {
    return '';
  }
}

const share = (items: Item[], test: (item: Item) => boolean): number =>
  items.length === 0 ? 0 : items.filter(test).length / items.length;

const keysOf = (items: Item[]): string[] => [...new Set(items.flatMap((item) => Object.keys(item)))];

function titleKeyOf(items: Item[]): string | undefined {
  return ['title', 'name', ...keysOf(items)].find((key) => share(items, (item) => KIND.text(item[key])) >= 0.5);
}

function linkKeyOf(items: Item[], pattern: RegExp | null): string | undefined {
  const fit = (key: string): number =>
    share(items, (item) => isUrl(item[key]) && (!pattern || pattern.test(plain(item[key]))));
  return ['url', ...keysOf(items)]
    .map((key) => ({ key, fit: fit(key) }))
    .sort((a, b) => b.fit - a.fit)
    .find((candidate) => candidate.fit > 0)?.key;
}

function unmatched(fields: RequiredField[], keys: string[], fits: (field: RequiredField, key: string) => boolean): RequiredField[] {
  const owner = new Map<string, RequiredField>();
  const place = (field: RequiredField, seen: Set<string>): boolean =>
    keys.some((key) => {
      if (seen.has(key) || !fits(field, key)) return false;
      seen.add(key);
      const current = owner.get(key);
      if (current && !place(current, seen)) return false;
      owner.set(key, field);
      return true;
    });
  return fields.filter((field) => !place(field, new Set()));
}

export function grade(expectation: Expectation, run: Run, page: LivePage | undefined): Grade {
  const images = new Set(run.images);
  const items = run.items.map((item) => Object.fromEntries(Object.entries(item).filter(([key]) => !images.has(key))));
  const pageText = page ? squash(page.text) : '';
  const pageLinks = new Set((page?.links ?? []).map(linkId));
  const onPage = (fact: { title: string; url?: string }): boolean =>
    pageText.includes(squash(fact.title)) && (!fact.url || pageLinks.has(linkId(fact.url)));
  const outOfDate = page ? expectation.fixedFacts.filter((fact) => !onPage(fact)).map((fact) => fact.title) : [];
  const stop = (level: Grade['level'], reason: string): Grade => ({ level, reason, outOfDate });

  if (run.error || items.length === 0) return stop(0, run.error ?? 'the tool returned no items');

  const pattern = expectation.itemLinkPattern ? new RegExp(expectation.itemLinkPattern) : null;
  const titleKey = titleKeyOf(items);
  const linkKey = linkKeyOf(items, pattern);
  const titleOf = (item: Item): string => (titleKey ? plain(item[titleKey]) : '');
  const linkOf = (item: Item): string => (linkKey && isUrl(item[linkKey]) ? plain(item[linkKey]) : '');
  const decoyTitles = new Set(expectation.decoys.map((decoy) => squash(decoy.text)));
  const decoyLinks = new Set(expectation.decoys.map((decoy) => linkId(decoy.url)));
  const isWrong = (item: Item): boolean =>
    pattern
      ? !pattern.test(linkOf(item))
      : decoyTitles.has(squash(titleOf(item))) || (linkOf(item) !== '' && decoyLinks.has(linkId(linkOf(item))));

  const wrong = items.filter(isWrong);
  const right = items.filter((item) => !isWrong(item));
  if (wrong.length > items.length * (1 - MOST)) {
    return stop(1, `${wrong.length} of ${items.length} returned items are not ${expectation.list}, such as "${linkOf(wrong[0]) || titleOf(wrong[0])}"`);
  }
  const distinct = new Set(right.map((item) => linkOf(item) || squash(titleOf(item)) || JSON.stringify(item))).size;
  if (distinct < expectation.minItems) {
    return stop(1, `${distinct} distinct ${expectation.list} returned, expected at least ${expectation.minItems}`);
  }

  const named = (name: string): boolean => expectation.requiredFields.some((field) => field.name === name);
  const missing: string[] = [];
  if (share(right, (item) => titleOf(item) !== '') < MOST) missing.push('title (text)');
  if (named('url') && share(right, (item) => linkOf(item) !== '') < MOST) missing.push('url (url)');
  const others = expectation.requiredFields.filter((field) => field.name !== 'title' && field.name !== 'url');
  const repeatsTitle = (key: string): boolean => right.every((item) => plain(item[key]) === '' || squash(item[key]) === squash(titleOf(item)));
  const keys = keysOf(right).filter((key) => key !== titleKey && key !== linkKey && !repeatsTitle(key));
  const fits = (field: RequiredField, key: string): boolean => share(right, (item) => KIND[field.kind](item[key])) >= MOST;
  missing.push(...unmatched(others, keys, fits).map((field) => `${field.name} (${field.kind})`));
  if (missing.length > 0) {
    return stop(2, `no returned field of its own holds ${missing.join(', ')} for 9 of 10 items`);
  }

  if (!page) return stop(3, 'the live page could not be loaded for the truth check');
  const titles = items.map(titleOf).filter((title) => title !== '');
  const strayTitles = titles.filter((title) => !pageText.includes(squash(title)));
  if (strayTitles.length > 0) {
    return stop(3, `${strayTitles.length} of ${titles.length} returned titles are not on the live page, such as "${strayTitles[0]}"`);
  }
  const links = items.map(linkOf).filter((link) => link !== '');
  const strayLinks = links.filter((link) => !pageLinks.has(linkId(link)));
  if (strayLinks.length > 0) {
    return stop(3, `${strayLinks.length} of ${links.length} returned links are not on the live page, such as "${strayLinks[0]}"`);
  }
  const returned = (fact: { title: string; url?: string }): boolean =>
    items.some((item) =>
      fact.url && linkKey ? linkId(linkOf(item)) === linkId(fact.url) : squash(titleOf(item)) === squash(fact.title),
    );
  const notReturned = expectation.fixedFacts.filter((fact) => onPage(fact) && !returned(fact));
  if (notReturned.length > 0) {
    return stop(3, `fixed fact "${notReturned[0].title}" is on the live page but was not returned`);
  }
  return { level: 4, outOfDate };
}

export function gradeBest(expectation: Expectation, runs: Run[], page: LivePage | undefined): Grade & { at: number } {
  return runs
    .map((run, at) => ({ at, ...grade(expectation, run, page) }))
    .reduce((top, next) => (next.level > top.level ? next : top));
}
