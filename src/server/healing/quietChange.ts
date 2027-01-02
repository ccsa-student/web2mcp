import { createHash } from 'node:crypto';
import type { CheerioAPI } from 'cheerio';
import type { AnyNode, Element } from 'domhandler';
import type { FieldRecipe, HealAttempt, SelectorDiff, ToolReference, ToolSpec, ValidationResult } from '../../shared/types.js';
import { CROSSED_OUT, extractReadableText, unitOf } from '../discovery/domTextUtils.js';
import { matchesValueType } from '../discovery/fingerprint.js';
import { extractStructuredData } from '../discovery/structuredExtractor.js';
import { verifyHealCanary } from './canaryVerifier.js';
import {
  applyTransform,
  extractFieldFromScope,
  extractJsonToolData,
  extractToolData,
  validateExtraction,
} from './contractValidator.js';
import { isPlainObject, resolvePathAllowingRoot } from './jsonPathMapper.js';
import { nearbyReader } from './nearby.js';
import { stableSerialize } from './responseCache.js';
import { buildCleanSelector, buildFallbackSelectors, getElementClasses, getElementTag } from './selectorUtils.js';
import { buildContainerGroupSelector, computeDiffs } from './tier2Synthesizer.js';
import { buildToolRequestUrl, PAGINATION_AND_SORT_PARAMS } from './toolUrlBuilder.js';

const MOST_ROWS = 60;
const LONGEST_VALUE = 300;
const LEAST_ITEMS = 3;
const LEAST_SHARE = 0.3;
const PROVEN_SHARE = 0.9;
const PAGE_FRAME = 'nav, header, footer, aside, script, style, noscript';
const OTHER_INPUTS = new Set(['url', 'query', 'q', 'search']);
const FORMER = /(^|[^a-z])(old|was|compare|previous|original|crossed|strike(through)?|line-through)($|[^a-z])/;
const REGULAR = /(^|[^a-z])regular($|[^a-z])/;
const CURRENT = /(^|[^a-z])(sale|special|current|now|discount(ed)?|reduced)($|[^a-z])/;

interface Spot {
  text: string;
  place: string;
  isFormer: boolean;
  isRegular: boolean;
  isCurrent: boolean;
  recipe: () => Partial<FieldRecipe>;
}

interface Row {
  values: Record<string, string>;
  spots: (field: FieldRecipe) => Spot[];
  places: () => string[];
}

export interface PageView {
  rows: Row[];
  count: number;
  leftOut: Element[];
  readLeftOut: () => Row[];
}

export interface PageReader {
  read: (tool: ToolSpec) => PageView;
  widen: (tool: ToolSpec, missed: Element[]) => ToolSpec | undefined;
  check: (tool: ToolSpec) => { items: Record<string, unknown>[]; validation: ValidationResult };
}

export interface Finding {
  text: string;
  field?: FieldRecipe;
  lost?: LostValue[];
  missed?: Element[];
}

interface LostValue {
  row: Row;
  known: string;
  spots: Spot[];
}

export interface QuietRepair {
  succeeded: true;
  repairedTool: ToolSpec;
  diffs: SelectorDiff[];
  validation: ValidationResult;
  confidence: number;
  attempt: HealAttempt;
}

const squash = (value: unknown): string =>
  (Array.isArray(value) ? value.join(', ') : String(value ?? '')).replace(/\s+/g, ' ').trim();
const distinct = (values: string[]): number => new Set(values).size;
const isList = ({ kind }: ToolSpec): boolean => kind !== 'detail';
const isCompared = ({ valueType, multiple, transform }: FieldRecipe): boolean =>
  !multiple && transform !== 'join_text' && valueType !== 'boolean' && valueType !== 'currency';
const isTelling = (text: string): boolean => text.length > 1 && !/^\d{1,3}$/.test(text);
const standsByNumber = (text: string, unit: string): boolean => {
  const parts = text.toLowerCase().replace(/[\s.,:]+/g, '').split(unit);
  return parts.slice(1).some((after, at) => /^\d/.test(after) || /\d$/.test(parts[at]));
};

const says = (words: RegExp) => (name: string): boolean => words.test(name.replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase());
const namesFormer = says(FORMER);
const namesRegular = says(REGULAR);
const namesCurrent = says(CURRENT);

export function recipeOf(tool: ToolSpec): string {
  const { containerSelector, itemsJsonPath, requestBodyTemplate, params, fields } = tool;
  const defaults = params.map(({ name, defaultValue }) => [name, defaultValue]);
  const places = fields.map(({ name, strategy, selector, attribute, jsonPath, transform }) => [name, strategy, selector, attribute, jsonPath, transform]);
  const recipe = [tool.urlTemplate, containerSelector, itemsJsonPath, requestBodyTemplate, defaults, places];
  return createHash('sha256').update(stableSerialize(recipe)).digest('hex').slice(0, 16);
}

export function isUsualCall(tool: ToolSpec, params: Record<string, unknown>): boolean {
  return Object.entries(params).every(([name, value]) => {
    const param = tool.params.find((each) => each.name === name);
    if (!param) {
      const isSent = tool.isGraphql || typeof tool.requestBodyTemplate?.query === 'string' || name === tool.jsonPagination?.paramName;
      const isInput = name !== 'limit' && name !== 'maxPages' && (OTHER_INPUTS.has(name) || PAGINATION_AND_SORT_PARAMS.has(name));
      return !isSent && !isInput;
    }
    const usual = param.in === 'url' ? tool.urlTemplate : (param.defaultValue ?? '');
    return name === 'limit' || name === 'maxPages' || param.in === 'filter' || squash(value) === squash(usual);
  });
}

function placeOf(el: Element, root: AnyNode): string {
  if ((el as AnyNode) === root || !el.parent || el.parent.type !== 'tag') return '';
  const tag = getElementTag(el);
  const classes = getElementClasses(el).sort();
  if (classes.length > 0) return [tag, ...classes].join('.');
  const twins = el.parent.children.filter((child) => child.type === 'tag' && getElementTag(child) === tag);
  return `${placeOf(el.parent as Element, root)}>${tag}:${twins.indexOf(el)}`;
}

function leftOutOf($: CheerioAPI, containers: Element[]): { units: Element[]; leftOut: Element[] } {
  const held = new Map<AnyNode, number>();
  for (const container of containers) {
    for (let at: AnyNode | null = container; at; at = at.parent) held.set(at, (held.get(at) ?? 0) + 1);
  }
  const unitOf = (container: Element): Element => {
    let at = container;
    while (at.parent?.type === 'tag' && held.get(at.parent) === 1) at = at.parent as Element;
    return at;
  };
  const tagsOf = (el: Element): Set<string> => new Set($(el).find('*').toArray().map((child) => getElementTag(child as Element)));
  const units = containers.length > 1 ? containers.map(unitOf) : containers;
  const shape = tagsOf(units[0]);
  const isAlike = (el: Element): boolean => {
    const tags = tagsOf(el);
    const shared = [...tags].filter((tag) => shape.has(tag)).length;
    return shared > 0 && shared / (tags.size + shape.size - shared) >= 0.8;
  };
  const leftOut = [...new Set(units.map(({ parent }) => parent))].flatMap((parent) =>
    (parent?.children ?? []).filter(
      (child): child is Element =>
        child.type === 'tag' && !held.has(child) && getElementTag(child) === getElementTag(units[0]) && isAlike(child),
    ),
  );
  return { units, leftOut };
}

export function htmlReader($: CheerioAPI, html: string, url: string): PageReader {
  const structured = extractStructuredData($, url);
  const find = (selector: string): Element[] => {
    try {
      return $(selector).toArray() as Element[];
    } catch {
      return [];
    }
  };

  const spotsIn = (root: AnyNode, field: FieldRecipe, isPage: boolean): Spot[] => {
    const isLink = field.valueType === 'url' || field.valueType === 'image';
    const attributes = isLink
      ? [field.valueType === 'url' ? 'href' : 'src']
      : [undefined, ...new Set([field.attribute, field.valueType === 'date' ? 'datetime' : undefined].filter(Boolean))];
    const elements = $(root).find('*').toArray() as Element[];
    return elements.flatMap((el) => {
      if (isPage && ($(el).closest(`${PAGE_FRAME}, a, li`).length > 0 || !el.children.some((child) => child.type === 'text' && squash(child.data)))) {
        return [];
      }
      return attributes.flatMap((attribute) => {
        const raw = attribute ? ($(el).attr(attribute) ?? '') : extractReadableText($, $(el));
        const text = raw && squash(applyTransform(raw, field, url));
        if (!text) return [];
        const recipe = (): Partial<FieldRecipe> => {
          const selector = buildCleanSelector($, el, root as Element);
          return {
            strategy: attribute ? 'attribute' : 'css',
            selector,
            attribute,
            jsonPath: undefined,
            fallbackSelectors: buildFallbackSelectors($, el, selector, root as Element),
          };
        };
        const own = $(el).add($(el).parentsUntil(root as Element)).not('html, body').toArray() as Element[];
        const classes = own.flatMap(getElementClasses);
        const isFormer = $(el).closest(CROSSED_OUT).length > 0 || classes.some(namesFormer);
        return [{ text, place: `${placeOf(el, root)}${attribute ? `@${attribute}` : ''}`, isFormer, isRegular: classes.some(namesRegular), isCurrent: classes.some(namesCurrent), recipe }];
      });
    });
  };

  const read = (tool: ToolSpec): PageView => {
    const isPage = !isList(tool);
    const found = tool.containerSelector ? find(tool.containerSelector) : [];
    const scopes: AnyNode[] = isPage ? [found[0] ?? $.root()[0]] : found;
    const rowsOf = (roots: AnyNode[]): Row[] => {
      const readNearby = nearbyReader($, roots);
      return roots.slice(0, MOST_ROWS).map((scope) => ({
        values: Object.fromEntries(
          tool.fields
            .map((field) => [field.name, squash(extractFieldFromScope($, $(scope), field, structured, url, readNearby))])
            .filter(([, value]) => value),
        ),
        spots: (field) => spotsIn(scope, field, isPage),
        places: () => $(scope).find('*').toArray().map((el) => placeOf(el as Element, scope)),
      }));
    };
    const leftOut = isPage || found.length === 0 ? [] : leftOutOf($, found).leftOut;
    return { rows: rowsOf(scopes), count: found.length, leftOut, readLeftOut: () => rowsOf(leftOut) };
  };

  return {
    read,
    widen(tool, missed) {
      const found = find(tool.containerSelector!);
      const sameAs = (selector: string, elements: Element[]): boolean => {
        const matched = new Set(find(selector));
        return matched.size === elements.length && elements.every((el) => matched.has(el));
      };
      const all = [...leftOutOf($, found).units, ...missed];
      const both = `${tool.containerSelector}, ${buildContainerGroupSelector($, missed)}`;
      const together = buildContainerGroupSelector($, all);
      const selector = sameAs(both, [...found, ...missed]) ? both : sameAs(together, all) ? together : undefined;
      return selector ? { ...tool, containerSelector: selector } : undefined;
    },
    check(tool) {
      const extraction = extractToolData(html, tool, url, {}, $);
      return { items: extraction.items, validation: validateExtraction(tool, extraction, html) };
    },
  };
}

export function jsonReader(payload: unknown, body: string, url: string): PageReader {
  const leavesOf = (value: unknown, path = ''): [string, unknown][] =>
    isPlainObject(value)
      ? Object.entries(value).flatMap(([key, child]) => leavesOf(child, path ? `${path}.${key}` : key))
      : value === null || typeof value === 'object'
        ? []
        : [[path, value]];

  return {
    read(tool) {
      const list = resolvePathAllowingRoot(payload, tool.itemsJsonPath ?? '$');
      const nodes = (Array.isArray(list) ? list : [list]).filter(isPlainObject);
      const single: ToolSpec = { ...tool, kind: 'detail', itemsJsonPath: '$' };
      const rows = nodes.slice(0, MOST_ROWS).map((node): Row => {
        const [item = {}] = extractJsonToolData(node, single, url).items;
        const leaves = leavesOf(node);
        return {
          values: Object.fromEntries(Object.entries(item).map(([name, value]) => [name, squash(value)])),
          spots: (field) =>
            leaves.map(([path, value]) => ({
              text: squash(typeof value === 'string' ? applyTransform(value, field, url) : value),
              place: path,
              isFormer: namesFormer(path) || namesRegular(path),
              isRegular: false,
              isCurrent: false,
              recipe: () => ({ selector: path, jsonPath: path, fallbackSelectors: [] }),
            })),
          places: () => leaves.map(([path]) => path),
        };
      });
      return { rows, count: nodes.length, leftOut: [], readLeftOut: () => [] };
    },
    widen: () => undefined,
    check(tool) {
      const extraction = extractJsonToolData(payload, tool, url);
      return { items: extraction.items, validation: validateExtraction(tool, extraction, body) };
    },
  };
}

function firstReference(tool: ToolSpec, url: string): ToolReference {
  const known = tool.fields
    .filter((field) => field.required && isCompared(field) && ['text', 'url'].includes(field.valueType))
    .map((field) => ({ field, samples: field.fingerprint.sampleValues }));
  const size = Math.max(0, ...known.map(({ samples }) => samples.length));
  const rows = Array.from({ length: size }, (_, at) =>
    Object.fromEntries(
      known
        .filter(({ samples }) => samples.length === size && !samples[at].endsWith('...'))
        .map(({ field, samples }) => [field.name, squash(applyTransform(samples[at], field, url))]),
    ),
  );
  return { recipe: '', learnedAt: '', count: tool.baselineSampleCount ?? 0, rows };
}

export function referenceFor(tool: ToolSpec, stored: ToolReference | undefined): ToolReference | undefined {
  if (stored?.recipe === recipeOf(tool)) return stored;
  return isList(tool) && !tool.editedByUser ? firstReference(tool, buildToolRequestUrl(tool)) : undefined;
}

function pairRows(tool: ToolSpec, rows: Row[], reference: ToolReference): [Row, Record<string, string>][] {
  if (!isList(tool)) return rows.length > 0 && reference.rows.length > 0 ? [[rows[0], reference.rows[0]]] : [];
  const pairings = ['url', 'text'].flatMap((type) =>
    tool.fields
      .filter((field) => field.valueType === type && isCompared(field))
      .map(({ name }) => {
        const known = new Map(reference.rows.filter((row) => row[name]).map((row) => [row[name], row]));
        if (known.size < reference.rows.length * PROVEN_SHARE) return [];
        return rows.flatMap((row): [Row, Record<string, string>][] => {
          const match = known.get(row.values[name] ?? '');
          return match ? [[row, match]] : [];
        });
      }),
  );
  return pairings.reduce((best, pairs) => (pairs.length > best.length ? pairs : best), []);
}

function amountOf(text: string): number {
  const [digits = ''] = /\d[\d.,\s]*/.exec(text) ?? [];
  return Number.parseFloat(digits.replace(/\s/g, '').replace(/[.,](?=\d{3}(?!\d))/g, '').replace(',', '.'));
}

function isAmount({ valueType }: FieldRecipe, known: string, value = known): boolean {
  if (valueType === 'date' || valueType === 'url' || valueType === 'image') return false;
  const [unit, other] = [unitOf(known), unitOf(value)];
  if (!/\d/.test(known) || !/\d/.test(value)) return false;
  if (other === unit || (unit !== '' && standsByNumber(value, unit))) return true;
  return other.length <= 5 && (valueType !== 'text' || unit.includes(other) || other.includes(unit));
}

function isKnownAmount(field: FieldRecipe, known: string, rows: Record<string, string>[]): boolean {
  const numbered = rows.map((row) => row[field.name] ?? '').filter((value) => /\d/.test(value));
  const alike = numbered.filter((value) => unitOf(value) === unitOf(known));
  return isAmount(field, known) && (field.valueType === 'price' || alike.length * 2 > numbered.length);
}

function stillHolds(value: string, known: string): boolean {
  const at = value.indexOf(known);
  return at >= 0 && !(/^\d/.test(known) && /\d[\s.,]*$/.test(value.slice(0, at)));
}

function marksOldPrices(field: FieldRecipe, rows: Row[]): boolean {
  return rows.some((row) => {
    const spots = row.spots(field).filter(({ text, isFormer }) => !isFormer && /\d/.test(text) && unitOf(text) !== '');
    const isLower = (text: string, than: string): boolean => unitOf(text) === unitOf(than) && amountOf(text) < amountOf(than);
    return spots.some((regular) => regular.isRegular && spots.some(({ text, isCurrent }) => isCurrent && isLower(text, regular.text)));
  });
}

function lostValues(
  field: FieldRecipe,
  tool: ToolSpec,
  pairs: [Row, Record<string, string>][],
  rows: Row[],
  { places, rows: earlier }: ToolReference,
): LostValue[] {
  let isRegularOld: boolean | undefined;
  const isOld = ({ isFormer, isRegular }: Spot): boolean => isFormer || (isRegular && (isRegularOld ??= marksOldPrices(field, rows)));
  const showsAmounts = rows.some((row) => pairs.some(([, before]) => isAmount(field, before[field.name] ?? '', row.values[field.name] ?? '')));
  return pairs.flatMap(([row, before]) => {
    const known = before[field.name];
    const value = row.values[field.name];
    if (!known || !isTelling(known) || known === value) return [];
    if (!isList(tool) && !(/^(title|name|headline)$/.test(field.name) || known.length >= 40)) return [];
    if (field.valueType === 'text' && value && stillHolds(value, known)) return [];
    const hasAmounts = isAmount(field, known, value);
    if (hasAmounts && value && amountOf(value) <= amountOf(known)) return [];
    const isNote = Boolean(value) && !hasAmounts && isKnownAmount(field, known, earlier);
    if (isNote && showsAmounts) return [];

    const all = row.spots(field);
    const isNew = ({ place }: Spot): boolean => (places ? !places.includes(place) : !hasAmounts && field.valueType === 'text');
    const others = tool.fields.filter((other) => other !== field && row.values[other.name] === known);
    const isSwapped = Boolean(value) && others.some((other) => before[other.name] === value);
    const isHeld = hasAmounts && others.some((other) => before[other.name] === known);
    const spots = all.filter((spot) => spot.text === known && (isSwapped || isNew(spot)) && !(isAmount(field, known) && isOld(spot)));
    if (hasAmounts && !value && all.some((spot) => isNew(spot) && isAmount(field, known, spot.text) && amountOf(spot.text) < amountOf(known))) {
      return [];
    }
    if (isHeld || spots.length === 0 || (!isList(tool) && spots.length > 1)) return [];
    return [{ row, known, spots }];
  });
}

function missedItems(tool: ToolSpec, { rows, count, leftOut, readLeftOut }: PageView, reference: ToolReference): Element[] {
  if (leftOut.length - (reference.leftOut ?? 0) < 2 || count >= reference.count * 0.7) return [];
  const here = new Set(pairRows(tool, rows, reference).map(([, before]) => before));
  const missing = reference.rows.slice(0, reference.count).filter((before) => !here.has(before));
  const beside = readLeftOut();
  const known = pairRows(tool, beside, reference).filter(([row, before]) => {
    const both = Object.keys(before).filter((name) => row.values[name]);
    return missing.includes(before) && both.filter((name) => row.values[name] === before[name]).length * 2 > both.length;
  });
  const shown = new Set(known.map(([, before]) => before)).size;
  if (shown < 2 || shown * 2 < missing.length) return [];

  const looks = known.map(([row]) => getElementClasses(leftOut[beside.indexOf(row)]));
  const seen = new Set(looks.flat());
  const shared = [...seen].filter((name) => looks.every((classes) => classes.includes(name)));
  const missed = leftOut.filter((el) => {
    const classes = getElementClasses(el);
    return classes.every((name) => seen.has(name)) && shared.every((name) => classes.includes(name));
  });
  return missed.length * 2 >= reference.count - count ? missed : [];
}

export function findQuietChanges(tool: ToolSpec, view: PageView, reference: ToolReference): Finding[] {
  const { rows, count } = view;
  const findings: Finding[] = [];
  const missed = missedItems(tool, view, reference);
  if (missed.length > 0) {
    findings.push({ text: `Only ${count} items were read, but ${missed.length} more that look the same stand next to them`, missed });
  }

  const pairs = pairRows(tool, rows, reference);
  for (const field of tool.fields.filter(isCompared)) {
    const known = pairs.filter(([, before]) => before[field.name]);
    const lost = lostValues(field, tool, pairs, rows, reference);
    if (lost.length >= (isList(tool) ? Math.max(LEAST_ITEMS, known.length * LEAST_SHARE) : 1)) {
      const [{ row, known: before }] = lost;
      const now = row.values[field.name];
      const where = isList(tool) ? ` for ${lost.length} of ${known.length} known items` : '';
      findings.push({
        text: now
          ? `"${field.name}" has changed${where}, but the page still shows the earlier value elsewhere, such as "${now}" instead of "${before}"`
          : `"${field.name}" is missing${where}, but the page still shows it elsewhere, such as "${before}"`,
        field,
        lost,
      });
      continue;
    }
    const values = rows.map((row) => row.values[field.name]).filter(Boolean);
    const earlier = reference.rows.map((row) => row[field.name]).filter(Boolean);
    const differed = earlier.length >= 5 && distinct(earlier) >= earlier.length * PROVEN_SHARE;
    const isNote = field.valueType === 'price' && /\d/.test(values[0]) && !matchesValueType(values[0], 'price') && Number.isNaN(Number(values[0]));
    if (isList(tool) && (isNote || ['text', 'url'].includes(field.valueType)) && differed && values.length >= 5 && distinct(values) === 1) {
      findings.push({ text: `"${field.name}" is "${values[0]}" for every item, but used to differ`, field });
    }
  }
  return findings;
}

function relocate(tool: ToolSpec, { field, lost = [] }: Finding, view: PageView, reference: ToolReference, reader: PageReader): ToolSpec {
  const isGuess = lost.some(({ row, known }) => {
    const value = row.values[field!.name];
    return value && (isAmount(field!, known, value) || (/\d/.test(value) && isKnownAmount(field!, known, reference.rows)));
  });
  if (!field || lost.length === 0 || isGuess) return tool;

  const known = pairRows(tool, view.rows, reference).filter(([, before]) => before[field.name]);
  const recipes = lost.slice(0, 5).flatMap(({ spots }) => spots.map((spot) => spot.recipe()));
  const selectors = new Map(recipes.map((recipe) => [`${recipe.selector}|${recipe.attribute}`, recipe]));
  const hasRight = known.some(([row, before]) => row.values[field.name] === before[field.name]);
  const candidates = [...selectors.values()].flatMap((recipe) => [
    recipe,
    ...(hasRight && field.strategy === recipe.strategy && field.attribute === recipe.attribute && !recipe.jsonPath
      ? [{ ...recipe, selector: `${field.selector}, ${recipe.selector}` }]
      : []),
  ]);

  const filled = (rows: Row[]) => rows.filter((row) => row.values[field.name]).length;
  let best = { right: 0, tool };
  for (const recipe of candidates) {
    const next = { ...tool, fields: tool.fields.map((each) => (each.name === field.name ? { ...each, ...recipe } : each)) };
    const rowsNow = reader.read(next).rows;
    const right = known.filter(([row, before]) => rowsNow[view.rows.indexOf(row)]?.values[field.name] === before[field.name]).length;
    if (right > best.right && filled(rowsNow) >= filled(view.rows)) best = { right, tool: next };
  }
  return best.right >= known.length * PROVEN_SHARE ? best.tool : tool;
}

export function repairQuietChange(
  tool: ToolSpec,
  view: PageView,
  findings: Finding[],
  reference: ToolReference,
  reader: PageReader,
): QuietRepair | undefined {
  if (!isList(tool)) return undefined;
  const startedAt = Date.now();
  let next = tool;
  let found = findings;
  let seen = view;
  const [{ missed }] = findings;
  if (missed) {
    const wider = reader.widen(tool, missed);
    if (wider) {
      const all = reader.read(wider);
      const needed = tool.fields.filter((field) => field.required);
      const isFull = (field: FieldRecipe) => all.rows.filter((row) => row.values[field.name]).length >= all.rows.length * PROVEN_SHARE;
      if (needed.every(isFull)) {
        next = wider;
        seen = all;
        found = findQuietChanges(wider, all, reference);
      }
    }
  }
  for (const finding of found) next = relocate(next, finding, seen, reference, reader);
  const diffs = computeDiffs(tool, next);
  if (diffs.length === 0) return undefined;

  const { items, validation } = reader.check(next);
  const confidence = PROVEN_SHARE;
  if (!verifyHealCanary(tool, next, items, validation, confidence).passed) return undefined;
  const attempt: HealAttempt = {
    tier: 2,
    strategyName: 'known_values',
    succeeded: true,
    confidence,
    durationMs: Date.now() - startedAt,
    reason: `Found the known values again with ${diffs.length} changed selector(s)`,
    diffs,
    validationSummary: validation,
  };
  return { succeeded: true, repairedTool: structuredClone(next), diffs, validation, confidence, attempt };
}

export function learn(tool: ToolSpec, view: PageView, now: string, earlier?: ToolReference): ToolReference {
  const fields = tool.fields.filter(isCompared);
  const pairs = earlier ? pairRows(tool, view.rows, earlier) : [];
  const lost = fields.flatMap((field) => (earlier ? lostValues(field, tool, pairs, view.rows, earlier).map((each) => ({ field, ...each })) : []));
  const rows = view.rows.map((row) => ({
    ...Object.fromEntries(
      fields.map(({ name }) => [name, row.values[name]]).filter(([, value]) => value && value.length <= LONGEST_VALUE),
    ),
    ...Object.fromEntries(lost.filter((each) => each.row === row).map(({ field, known }) => [field.name, known])),
  }));
  const paired = pairs.map(([, before]) => before);
  const unseen = isList(tool) ? (earlier?.rows ?? []).filter((row) => !paired.includes(row)) : [];
  const seenIn = new Map<string, number>();
  for (const row of view.rows) for (const place of new Set(row.places())) seenIn.set(place, (seenIn.get(place) ?? 0) + 1);
  const leftOut = Math.min(view.leftOut.length, earlier?.leftOut ?? view.leftOut.length);
  return {
    recipe: recipeOf(tool),
    learnedAt: now,
    count: view.leftOut.length > leftOut ? Math.max(view.count, earlier!.count) : view.count,
    leftOut,
    ...(isList(tool) ? { places: [...seenIn].filter(([, times]) => times * 2 >= view.rows.length).map(([place]) => place) } : {}),
    rows: [...rows, ...unseen].slice(0, MOST_ROWS),
  };
}
