import type { CheerioAPI } from 'cheerio';
import type { AnyNode, Element } from 'domhandler';
import type { FieldRecipe } from '../../shared/types.js';
import { extractFieldFromScope } from '../healing/contractValidator.js';
import { holdersOf, nearbyReader } from '../healing/nearby.js';
import { cssEscapeIdent, extractElementTokens, getElementClasses, getElementTag, isHashedClass } from '../healing/selectorUtils.js';
import { chooseFieldName, freeName, isLeafOrTextElement } from './domTextUtils.js';
import { withoutMadeUpWords } from './fieldNames.js';
import { buildSemanticFingerprint, dateWithin, inferValueType } from './fingerprint.js';
import { extractStructuredData } from './structuredExtractor.js';
import { readingLength } from './textScripts.js';

interface Sign {
  kind: 'date' | 'section' | 'note';
  el: Element;
  attribute?: string;
}

const MOST = 0.9;
const LONGEST_LABEL = 80;
const MAX_SIGNS = 6;
const HEADINGS = 'h1, h2, h3, h4, h5, h6';

export function withNearbyFields($: CheerioAPI, url: string, items: Element[], fields: FieldRecipe[]): FieldRecipe[] {
  const read = nearbyReader($, items);
  const structured = extractStructuredData($, url);
  const all = [...fields];
  const known = new Map<FieldRecipe, string[]>();
  const valuesOf = (field: FieldRecipe): string[] => {
    const values = known.get(field) ?? items.map((item) => String(extractFieldFromScope($, $(item), field, structured, url, read) ?? ''));
    known.set(field, values);
    return values;
  };
  const areMost = (values: string[], test: (value: string) => boolean) => values.filter(test).length >= items.length * MOST;
  const hasDate = () => all.some((field) => field.valueType === 'date' || (field.valueType === 'text' && areMost(valuesOf(field), (value) => dateWithin(value) === value)));
  const datedPart = (field: FieldRecipe): FieldRecipe | undefined => {
    if (field.valueType !== 'text' || field.name === 'title') return undefined;
    const values = valuesOf(field);
    if (!areMost(values, (value) => value.length <= LONGEST_LABEL && dateWithin(value) !== undefined)) return undefined;
    const dates = values.flatMap((value) => dateWithin(value) ?? []);
    const valueType = inferValueType(dates);
    return {
      ...field,
      name: 'date',
      description: `Date within ${field.name}`,
      valueType,
      required: false,
      transform: 'date',
      fingerprint: { ...field.fingerprint, ...buildSemanticFingerprint($, [], dates, { fieldName: 'date', valueType }) },
    };
  };
  const addDateOf = (candidates: FieldRecipe[]) => {
    const dated = hasDate() ? undefined : candidates.map(datedPart).find(Boolean);
    if (dated) all.push({ ...dated, name: freeName('date', new Set(all.map((field) => field.name))) });
  };

  const fieldOf = (sign: Sign, item: Element): FieldRecipe | undefined => {
    const fits = selectorsOf($, sign).flatMap((selector) => {
      if (read(selector, item) !== sign.el) return [];
      const found = items.flatMap((each) => read(selector, each) ?? []);
      const values = found.map((el) => (sign.attribute ? el.attribs[sign.attribute] ?? '' : $(el).text()).replace(/\s+/g, ' ').trim());
      const isTelling = areMost(values, Boolean) && new Set(values).size >= 2 && (sign.kind !== 'note' || new Set(found).size * 2 >= items.length);
      return isTelling && (sign.kind !== 'date' || areMost(values, (value) => dateWithin(value) !== undefined)) ? [{ selector, found, values }] : [];
    });
    if (fits.length === 0) return undefined;
    const [{ selector, found, values }, ...others] = fits;
    const taken = new Set(all.map((field) => field.name));
    const valueType = inferValueType(values);
    const name =
      sign.kind === 'note' || taken.has(sign.kind)
        ? chooseFieldName(withoutMadeUpWords(sign.el, extractElementTokens($, sign.el, false)), valueType, getElementTag(sign.el), taken)
        : sign.kind;
    return {
      name,
      description: `${name} shown beside the item`,
      strategy: 'nearby',
      selector,
      ...(sign.attribute ? { attribute: sign.attribute } : {}),
      fallbackSelectors: others.slice(0, 3).map((other) => other.selector),
      valueType,
      required: false,
      ...(sign.kind === 'date' ? { transform: 'date' as const } : {}),
      fingerprint: buildSemanticFingerprint($, [...new Set(found)], values, { fieldName: name, valueType }),
    };
  };

  const title = all.find((field) => field.name === 'title');
  const repeatsTitle = (field: FieldRecipe) =>
    title !== undefined && field !== title && valuesOf(field).every((value, at) => !value || value === valuesOf(title)[at]);
  all.splice(0, all.length, ...fields.filter((field) => !repeatsTitle(field)));

  addDateOf(fields);
  const sampled = [...new Set([items[0], items[items.length >> 1], items[items.length - 1]])];
  const signs = sampled.flatMap((item) => signsAround($, item, holdersOf(items)).map((sign) => ({ sign, item })));
  for (const kind of ['section', 'date', 'note'] as const) {
    if (kind === 'date' && hasDate()) continue;
    const field = signs
      .filter(({ sign }) => sign.kind === kind)
      .map(({ sign, item }) => fieldOf(sign, item))
      .find(Boolean);
    if (!field) continue;
    if (all.some((other) => valuesOf(other).join('\n') === valuesOf(field).join('\n'))) continue;
    all.push(field);
    addDateOf([field]);
  }
  return all;
}

function signsAround($: CheerioAPI, item: Element, itemHolders: Set<AnyNode>): Sign[] {
  const signs: Sign[] = [];
  const isFull = (kind: Sign['kind']) => signs.filter((sign) => sign.kind === kind).length >= MAX_SIGNS;
  const partsOf = (node: AnyNode) => [node, ...$(node).find('*').toArray()] as Element[];
  const textOf = (el: Element) => $(el).text().replace(/\s+/g, ' ').trim();
  for (let at: Element | null = item; at && getElementTag(at) !== 'body'; at = at.parent as Element | null) {
    for (const [attribute, value] of at === item ? [] : Object.entries(at.attribs ?? {})) {
      if (/^(?:id$|data-|datetime$)/.test(attribute) && value.length <= LONGEST_LABEL && dateWithin(value)) signs.push({ kind: 'date', el: at, attribute });
    }
    const before = $(at).prevAll().toArray().find((sibling) => !itemHolders.has(sibling));
    for (const el of before ? partsOf(before).reverse() : []) {
      if (isFull('section') && isFull('date')) break;
      if ($(el).is(HEADINGS)) signs.push({ kind: 'section', el });
      else if (isLeafOrTextElement($, el) && textOf(el).length <= LONGEST_LABEL && dateWithin(textOf(el))) signs.push({ kind: 'date', el });
    }
    const isLone = !$(at).siblings().toArray().some((sibling) => itemHolders.has(sibling));
    for (const el of isLone ? $(at).nextAll().toArray().flatMap(partsOf) : []) {
      if (isFull('note')) break;
      if (isLeafOrTextElement($, el) && $(el).closest('a, button').length === 0 && readingLength(textOf(el)) > 2) signs.push({ kind: 'note', el });
    }
  }
  return signs;
}

function selectorsOf($: CheerioAPI, { el, attribute }: Sign): string[] {
  if (attribute === 'id') return [`[id^="${el.attribs.id.slice(0, el.attribs.id.indexOf(dateWithin(el.attribs.id)!)).replace(/["\\]/g, '\\$&')}"]`];
  if (attribute) return [`[${attribute}]`];
  const tag = getElementTag(el);
  const byClass = getElementClasses(el).map((cls) => ({ selector: `${tag}.${cssEscapeIdent(cls)}`, isHashed: isHashedClass(cls) }));
  return [...byClass, { selector: tag, isHashed: false }]
    .map((choice) => ({ ...choice, count: $(choice.selector).length }))
    .sort((a, b) => a.count - b.count || Number(a.isHashed) - Number(b.isHashed))
    .map((choice) => choice.selector);
}
