import crypto from 'node:crypto';
import type { CheerioAPI } from 'cheerio';
import type { AnyNode, Element } from 'domhandler';
import type { FieldRecipe, ToolParam, ToolSpec, ValueType } from '../../shared/types.js';
import {
  buildCleanSelector,
  buildFallbackSelectors,
  cssEscapeIdent,
  extractElementTokens,
  getElementClasses,
  getElementTag,
} from '../healing/selectorUtils.js';
import { cellsOf, columnHeadings, dataCells, findPart, headingText, isIrregular, isWideRow } from '../healing/tableGrid.js';
import {
  chooseFieldName,
  CROSSED_OUT,
  DOMAIN_STATUS_TOKENS,
  extractReadableText,
  freeName,
  isBoilerplateHeadingText,
  isConstantFillerSeries,
  isCopyHelper,
  isInsideSkippedLandmark,
  isLeafOrTextElement,
  isRankValueSeries,
  KNOWN_FIELD_PATTERNS,
  pruneConstantFillerFields,
  RANK_VALUE_RE,
  TITLE_SYNONYM_TOKENS,
  toSnakeCase,
} from './domTextUtils.js';
import { areCounts, namesFromPage, type PageNames, withoutMadeUpWords } from './fieldNames.js';
import { buildSemanticFingerprint, inferValueType, matchesValueType, nameTypeOf } from './fingerprint.js';
import { findPriceToPay, PAYABLE_ONLY, readSalePrices, SHOP_AMOUNT, shopSelectorOf } from './salePrices.js';
import {
  extractStructuredData,
  type ExtractedStructuredData,
} from './structuredExtractor.js';
import { hasNonLatinLetter, isNameHeading, readingLength } from './textScripts.js';

export function extractTableFields($: CheerioAPI, rows: Element[], allRows: Element[] = rows): FieldRecipe[] {
  const hasShifts = isIrregular(allRows);
  const columns = extractColumnFields($, rows, hasShifts);
  const sample = rows.slice(0, 20);
  const found = (row: Element, field: FieldRecipe) => findPart($, row, field.selector).first();
  const read = (field: FieldRecipe) =>
    sample
      .map((row) => (field.attribute ? found(row, field).attr(field.attribute) : found(row, field).text()) ?? '')
      .map((value) => value.replace(/\s+/g, ' ').trim());
  const shown = columns.map(read);
  const repeats = (part: string[]) =>
    shown.some((column) => part.filter((value, row) => value && value === column[row]).length >= part.filter(Boolean).length * 0.8);
  const hasLink = columns.some((column) => column.name === 'url');
  const columnOf = (row: Element, part: FieldRecipe) => {
    const $el = found(row, part);
    const inWideRow = $el.closest('tr').toArray().find(isWideRow);
    return cellsOf(inWideRow ?? row).findIndex((cell) => cell && $el.closest(cell).length > 0);
  };
  const staysInColumn = (part: FieldRecipe) => {
    const column = columnOf(rows[0], part);
    return column >= 0 && rows.every((row) => columnOf(row, part) === column);
  };
  const parts = extractListFields($, rows).filter(
    (part) => !(hasLink && part.name === 'url') && !repeats(read(part)) && (!hasShifts || staysInColumn(part)),
  );
  const isSplit = (column: FieldRecipe) => {
    const cell = found(rows[0], column)[0];
    return column.strategy === 'css' && parts.filter((part) => $.contains(cell, found(rows[0], part)[0])).length >= 2;
  };
  const kept = columns.filter((column) => !isSplit(column));
  const names = new Set(kept.map((column) => column.name));
  return [
    ...kept,
    ...parts.map((part) => {
      const name = freeName(part.name, names);
      names.add(name);
      return { ...part, name };
    }),
  ];
}

const SENTENCE_RE = /[。！？؟।]|[\p{L}\p{M}]{3}[.!?]$/u;

function isFigure(value: string): boolean {
  const digits = value.match(/\p{N}/gu)?.length ?? 0;
  return /^\p{N}/u.test(value) || (digits > 0 && digits >= (value.match(/\p{L}/gu)?.length ?? 0));
}

function isCountingUp(values: string[]): boolean {
  const numbers = values.map((value) => Number(value.replace(/\D/g, '')));
  const isRising = numbers.every((number, i) => i === 0 || number >= numbers[i - 1]);
  return isRising && numbers[numbers.length - 1] - numbers[0] < values.length * 2;
}

function isMostlyFigures(values: string[]): boolean {
  return values.filter(isFigure).length * 2 > values.length;
}

function extractColumnFields($: CheerioAPI, rows: Element[], hasShifts: boolean): FieldRecipe[] {
  const firstRow =
    rows.find((row) => {
      const cells = dataCells($, row);
      const nonEmpty = cells.filter((c) => $(c).text().replace(/\s+/g, ' ').trim().length > 0);
      return nonEmpty.length >= 2 && $(row).find('a[href]').length > 0;
    }) ??
    rows.find((row) => {
      const cells = dataCells($, row);
      const nonEmpty = cells.filter((c) => $(c).text().replace(/\s+/g, ' ').trim().length > 0);
      return nonEmpty.length >= 2;
    }) ??
    rows[0];
  const headings = columnHeadings($, firstRow);
  const sharesHeading = (colIdx: number) => {
    const heading = headings[colIdx]?.at(-1);
    return heading !== undefined && headings.some((others, at) => at !== colIdx && others.at(-1) === heading);
  };
  const firstCells = cellsOf(firstRow);
  const fields: FieldRecipe[] = [];
  const usedNames = new Set<string>();

  interface TableColumnCandidate {
    colIdx: number;
    colSelector: string;
    cellElements: Element[];
    values: string[];
    coverage: number;
    headerText?: string;
    firstCell: Element;
    tokens: string[];
    valueType: ValueType;
    isRank: boolean;
    hasTitleToken: boolean;
    primaryLinkEls: Element[];
    primaryLinkVals: string[];
    avgLinkTextLen: number;
    avgTextLen: number;
    isSentences: boolean;
  }

  const columns: TableColumnCandidate[] = [];

  for (let colIdx = 0; colIdx < firstCells.length; colIdx++) {
    const cells = rows.map((row) => cellsOf(row)[colIdx]);
    if (colIdx > 0 && rows.every((row, at) => cells[at] === cellsOf(row)[colIdx - 1])) continue;
    const cell = firstCells[colIdx];
    const colSelector =
      hasShifts || !cell ? `:column(${colIdx + 1})` : `${getElementTag(cell)}:nth-child(${$(cell).index() + 1})`;
    const cellElements: Element[] = [];
    const values: string[] = [];

    for (const each of cells) {
      if (each) {
        cellElements.push(each);
        const text = $(each).text().replace(/\s+/g, ' ').trim();
        if (text) values.push(text);
      }
    }

    if (values.length === 0) continue;
    const coverage = values.length / rows.length;
    if (coverage < 0.5) continue;

    const headerText = headingText($, headings[colIdx]) || undefined;
    const firstCell = cellElements[0];
    const tokens = extractElementTokens($, firstCell);
    const valueType = inferValueType(values, { tagName: 'td', tokens });
    const isRank = isRankValueSeries(values);
    const isRowHeading = !headerText && getElementTag(firstCell) === 'th';
    const hasTitleToken = isRowHeading || tokens.some((t) => TITLE_SYNONYM_TOKENS.has(t));

    const primaryLinkEls: Element[] = [];
    const primaryLinkVals: string[] = [];
    const primaryLinkTextLens: number[] = [];
    for (const each of cells) {
      const $rowLink = $(each).find('a[href]').first();
      if ($rowLink.length > 0) {
        const href = $rowLink.attr('href')?.trim();
        if (href && !href.startsWith('#') && !href.startsWith('javascript:')) {
          primaryLinkEls.push($rowLink[0]);
          primaryLinkVals.push(href);
          primaryLinkTextLens.push(readingLength($rowLink.text().replace(/\s+/g, ' ').trim()));
        }
      }
    }

    const avgLinkTextLen =
      primaryLinkTextLens.length > 0
        ? primaryLinkTextLens.reduce((s, n) => s + n, 0) / primaryLinkTextLens.length
        : 0;
    const sentences = values.filter((v) => hasNonLatinLetter(v) && SENTENCE_RE.test(v)).length;
    const isSentences = sentences * 2 > values.length;
    const avgTextLen = values.reduce((s, v) => s + readingLength(v), 0) / values.length;

    columns.push({
      colIdx,
      colSelector,
      cellElements,
      values,
      coverage,
      headerText,
      firstCell,
      tokens,
      valueType,
      isRank,
      hasTitleToken,
      primaryLinkEls,
      primaryLinkVals,
      avgLinkTextLen,
      avgTextLen,
      isSentences,
    });
  }

  let preferredTitleColIdx: number | undefined;
  const nonRankTextCols = columns.filter(
    (c) =>
      !c.isRank &&
      c.valueType !== 'number' &&
      c.valueType !== 'price' &&
      c.valueType !== 'date' &&
      c.valueType !== 'url' &&
      c.valueType !== 'image',
  );

  const titleTokenCols = nonRankTextCols.filter((c) => c.hasTitleToken);
  const namedCols = nonRankTextCols.filter((c) => isNameHeading(c.headerText ?? '') && new Set(c.values).size > 1);
  const candidates = [titleTokenCols, namedCols, nonRankTextCols].find((pool) => pool.length > 0) ?? [];
  const hasDescriptiveLink = (c: TableColumnCandidate) =>
    c.primaryLinkVals.length / rows.length >= 0.6 && c.avgLinkTextLen >= 6;
  const words = candidates.filter((c) => !isMostlyFigures(c.values));
  const distinctShare = (c: TableColumnCandidate) => new Set(c.values).size / c.values.length;
  const hasOtherScript = candidates.some((c) => c.values.some(hasNonLatinLetter));
  const figuresGiveWay = hasOtherScript && words.some((c) => distinctShare(c) >= 0.8);
  const repeatsGiveWay =
    hasOtherScript &&
    words.some((c) => !c.isSentences && distinctShare(c) >= 0.8);
  const varied = candidates.filter(
    (c) =>
      new Set(c.values).size > 1 &&
      (!repeatsGiveWay || distinctShare(c) >= 0.8) &&
      (!figuresGiveWay || !isMostlyFigures(c.values) || hasDescriptiveLink(c)),
  );
  const titlePool = varied.length > 0 ? varied : candidates;
  let bestTitleScore = -1;
  for (const col of titlePool) {
    const cleanHeader = col.headerText ? toSnakeCase(col.headerText) : '';
    const hasNonTitleExplicitHeader =
      cleanHeader.length >= 2 && !TITLE_SYNONYM_TOKENS.has(cleanHeader);
    if (hasNonTitleExplicitHeader && titleTokenCols.length === 0) {
      continue;
    }
    const givesWay = col.isSentences && words.some((c) => !c.isSentences && distinctShare(c) > 0.8);
    const score =
      (hasDescriptiveLink(col) ? 1000 + col.avgLinkTextLen * 2 : 0) +
      (givesWay ? 0 : col.avgTextLen) +
      (col.hasTitleToken ? 50 : 0);
    if (score > bestTitleScore) {
      bestTitleScore = score;
      preferredTitleColIdx = col.colIdx;
    }
  }

  const isLinkColumn = (c: TableColumnCandidate) =>
    !c.isRank &&
    (!hasShifts || new Set(c.primaryLinkEls).size === c.primaryLinkEls.length) &&
    c.primaryLinkVals.length > 0 &&
    c.primaryLinkVals.length / rows.length >= 0.6 &&
    (preferredTitleColIdx === undefined || c.colIdx === preferredTitleColIdx || c.avgLinkTextLen >= 4);
  const sharesLinks = (c: TableColumnCandidate) => new Set(c.primaryLinkVals).size < c.primaryLinkVals.length;
  const hasOwnLinks = hasShifts && columns.some((c) => isLinkColumn(c) && !sharesLinks(c));

  for (const col of columns) {
    const cleanHeader = col.headerText ? toSnakeCase(col.headerText) : '';
    let effectiveTokens = col.tokens;
    const fromPage = col.headerText ? {} : namesFromPage($, col.cellElements, (el) => getElementTag(el) === 'tr');
    let implicitHint = col.headerText ?? fromPage.told;

    if (col.isRank) {
      effectiveTokens = col.tokens.filter((t) => !TITLE_SYNONYM_TOKENS.has(t));
      implicitHint =
        cleanHeader.length >= 2 && !TITLE_SYNONYM_TOKENS.has(cleanHeader)
          ? col.headerText
          : 'rank';
    } else if (col.colIdx === preferredTitleColIdx) {
      const keepHeader =
        cleanHeader.length >= 2 && !['title', 'name', 'headline'].includes(cleanHeader);
      implicitHint = keepHeader ? col.headerText : 'title';
    } else if (col.hasTitleToken && preferredTitleColIdx !== undefined) {
      effectiveTokens = col.tokens.filter((t) => !TITLE_SYNONYM_TOKENS.has(t));
    }

    if (sharesHeading(col.colIdx)) {
      for (let n = 2; usedNames.has(toSnakeCase(implicitHint ?? '')); n++) implicitHint = `${col.headerText} ${n}`;
    }
    const name = chooseFieldName(withoutMadeUpWords(col.firstCell, effectiveTokens), nameTypeOf(col.valueType, col.values), 'td', usedNames, implicitHint);
    let primarySel = hasShifts ? col.colSelector : buildCleanSelector($, col.firstCell, firstRow);
    try {
      if (!hasShifts && $(firstRow).find(primarySel).first()[0] !== col.firstCell) {
        primarySel = col.colSelector;
      }
    } catch {
      primarySel = col.colSelector;
    }

    const rawFallbacks = hasShifts ? [] : buildFallbackSelectors($, col.firstCell, primarySel, firstRow);
    const fallbacks = rawFallbacks.filter((fb) => {
      try {
        return $(firstRow).find(fb).first()[0] === col.firstCell;
      } catch {
        return false;
      }
    });
    if (!fallbacks.includes(col.colSelector) && primarySel !== col.colSelector) {
      fallbacks.push(col.colSelector);
    }

    const fingerprint = buildSemanticFingerprint($, col.cellElements, col.values, {
      rootEl: firstRow,
      fieldName: name,
      valueType: col.valueType,
    });

    fields.push({
      name,
      description: col.headerText ? `Table column "${col.headerText}"` : `Extracted ${name} field`,
      strategy: 'css',
      selector: primarySel,
      fallbackSelectors: fallbacks,
      valueType: col.valueType,
      required: col.coverage >= 0.85,
      fingerprint,
    });

    if (isLinkColumn(col) && !(hasOwnLinks && sharesLinks(col)) && !usedNames.has('url')) {
      usedNames.add('url');
      let linkSel = hasShifts ? `${col.colSelector} a[href]` : buildCleanSelector($, col.primaryLinkEls[0], firstRow);
      try {
        if (!hasShifts && $(firstRow).find(linkSel).first()[0] !== col.primaryLinkEls[0]) {
          linkSel = `${col.colSelector} a[href]`;
        }
      } catch {
        linkSel = `${col.colSelector} a[href]`;
      }
      const linkFallbacks = (hasShifts ? [] : buildFallbackSelectors($, col.primaryLinkEls[0], linkSel, firstRow)).filter(
        (fb) => {
          try {
            return $(firstRow).find(fb).first()[0] === col.primaryLinkEls[0];
          } catch {
            return false;
          }
        },
      );
      const scopedColLink = `${col.colSelector} a[href]`;
      if (linkSel !== scopedColLink && !linkFallbacks.includes(scopedColLink)) {
        linkFallbacks.push(scopedColLink);
      }

      fields.push({
        name: 'url',
        description: 'Item detail link URL',
        strategy: 'attribute',
        selector: linkSel,
        attribute: 'href',
        fallbackSelectors: linkFallbacks,
        valueType: 'url',
        required: col.primaryLinkVals.length / rows.length >= 0.9,
        transform: 'url',
        fingerprint: buildSemanticFingerprint($, col.primaryLinkEls, col.primaryLinkVals, {
          rootEl: firstRow,
          attribute: 'href',
          fieldName: 'url',
          valueType: 'url',
        }),
      });
    }
  }

  return pruneConstantFillerFields($, fields, rows);
}

function findItemLinks(
  $: CheerioAPI,
  containers: Element[],
  selector: string,
): { elements: Element[]; hrefs: string[] } | undefined {
  const elements: Element[] = [];
  const hrefs: string[] = [];
  for (const container of containers) {
    try {
      const match =
        selector === ':scope' || ($(container).find(selector).length === 0 && $(container).is(selector))
          ? container
          : $(container).find(selector)[0];
      if (!match || match.type !== 'tag' || getElementTag(match) !== 'a') continue;
      const href = (match.attribs?.href ?? match.attribs?.['xlink:href'] ?? '').trim();
      if (href && !href.startsWith('#') && !href.startsWith('javascript:')) {
        elements.push(match);
        hrefs.push(href);
      }
    } catch {
      void 0;
    }
  }
  const coversMost = hrefs.length / containers.length >= 0.6;
  const differs = containers.length < 3 || new Set(hrefs).size * 5 >= hrefs.length;
  return coversMost && differs ? { elements, hrefs } : undefined;
}

const MAX_ITEM_PARTS = 400;
const MAX_LIST_FIELDS = 12;
const SAMPLED_ITEMS = 5;
const MAX_FOLLOWERS = 3;
const USUAL_PRICE_LENGTH = 6;
const PART_TAGS = new Set(
  'h1 h2 h3 h4 h5 a img time p span strong small ins div dd bdi li td'.split(' '),
);
const TITLE_CLASS_RE = /title|headline|heading|name/i;

const ANY_HEADING = 'h1, h2, h3, h4, h5';

interface ItemRoot {
  root: Element;
  reach: string;
}

export function extractListFields($: CheerioAPI, containers: Element[]): FieldRecipe[] {
  const firstContainer = containers[0];
  const usedNames = new Set<string>();
  const usedSelectors = new Set<string>();
  const seenValueSignatures = new Set<string>();
  const fields: FieldRecipe[] = [];

  const definition = getElementTag(firstContainer) === 'dt' ? $(firstContainer).next('dd')[0] : undefined;
  const isContainer = new Set(containers);
  const around = new Set(containers.flatMap((container) => $(container).parents().toArray()));
  const holdsContainer = (el: Element) => around.has(el);
  const followers = (container: Element): Element[] => {
    const own: Element[] = [];
    for (
      let next = $(container).next()[0];
      next && own.length < MAX_FOLLOWERS && !isContainer.has(next) && !holdsContainer(next);
      next = $(next).next()[0]
    ) {
      own.push(next);
    }
    return own;
  };
  const shared = Math.min(...containers.map((container) => followers(container).length));
  const rootsOf = (container: Element): ItemRoot[] => {
    let reach = '';
    return [
      { root: container, reach },
      ...followers(container)
        .slice(0, shared)
        .map((root) => ({ root, reach: (reach += `+ ${getElementTag(root)} `) })),
    ];
  };
  const salePrices = readSalePrices($, (el) => isContainer.has(el) || holdsContainer(el));
  const every = Math.max(1, Math.floor(containers.length / SAMPLED_ITEMS));
  const sampled = containers.filter((_, at) => at % every === 0).slice(0, SAMPLED_ITEMS);
  const rootOf = new Map<Element, ItemRoot>();
  for (const from of sampled.flatMap(rootsOf)) {
    const inside = $(from.root).find('*').toArray() as Element[];
    const helpers = new Set<AnyNode>(inside.filter(isCopyHelper).flatMap((helper) => [helper, ...$(helper).find('*').toArray()]));
    const parts = [...(from.reach ? [from.root] : []), ...inside]
      .filter((el) => {
        if (helpers.has(el) || salePrices.isRepeated(el)) return false;
        if (salePrices.isOld(el)) return true;
        const tag = getElementTag(el);
        return (PART_TAGS.has(tag) || tag.includes('-')) && (tag !== 'a' || el.attribs?.href) && (tag !== 'img' || el.attribs?.src);
      })
      .slice(0, MAX_ITEM_PARTS);
    for (const el of parts) rootOf.set(el, from);
  }
  const descendants = [...rootOf.keys()];
  const made = new Map<FieldRecipe, { el: Element; matchedEls: Element[]; values: string[]; tokens: string[]; tag: string; names: PageNames; asked: string }>();

  const sortKeys = new Map(
    descendants.map((el) => {
      const t = getElementTag(el);
      const txt = $(el).text().replace(/\s+/g, ' ').trim();
      const priority =
        txt && RANK_VALUE_RE.test(txt)
          ? 6
          : ['h1', 'h2', 'h3', 'h4'].includes(t)
            ? 0
            : el.attribs?.['data-testid'] || el.attribs?.itemprop
              ? 1
              : t === 'time' || t === 'img'
                ? 2
                : t === 'p' || t === 'span' || t === 'strong'
                  ? 3
                  : t === 'a'
                    ? 4
                    : 5;
      return [el, { priority, length: $(el).is(SHOP_AMOUNT) ? USUAL_PRICE_LENGTH : txt.length }];
    }),
  );
  const sortKey = (el: Element) => sortKeys.get(el) ?? { priority: 5, length: 0 };
  const isFollower = (el: Element) => (rootOf.get(el)?.reach ? 1 : 0);
  descendants.sort(
    (a, b) =>
      isFollower(a) - isFollower(b) ||
      sortKey(a).priority - sortKey(b).priority ||
      sortKey(b).length - sortKey(a).length,
  );

  const firsts = new Map<string, Map<Element, Element | undefined>>();
  const first = (container: Element, candidate: string): Element => {
    const known = firsts.get(candidate) ?? new Map<Element, Element | undefined>();
    firsts.set(candidate, known);
    if (!known.has(container)) known.set(container, $(container).find(candidate)[0]);
    return known.get(container) as Element;
  };
  const heldBy = new Map<string, number>();
  const held = (candidate: string) => {
    const known = heldBy.get(candidate);
    if (known !== undefined) return known;
    const count = containers.filter((container) => $(first(container, candidate)).text().trim()).length;
    heldBy.set(candidate, count);
    return count;
  };

  const plainest = (selector: string, el: Element) => {
    const own = getElementClasses(el);
    const added = new Set(containers.flatMap((container) => getElementClasses(first(container, selector) ?? el)).filter((cls) => !own.includes(cls)));
    const plainer = [...added].map((cls) => `:not(.${cssEscapeIdent(cls)})`).join('');
    const isWhole = (container: Element) => !first(container, selector) || first(container, selector + plainer);
    return own.length > 0 && plainer && /\.[^\s>+~,]+$/.test(selector) && containers.every(isWhole) ? selector + plainer : selector;
  };

  const notCrossedOut = (selector: string, el: Element) => {
    const isCrossedOut = (container: Element) => $(first(container, selector)).parent().closest(CROSSED_OUT).length > 0;
    if (salePrices.isOld(el) || !($(el).is(SHOP_AMOUNT) || containers.some(isCrossedOut))) return selector;
    const current = selector + PAYABLE_ONLY;
    return containers.every((container) => !first(container, selector) || first(container, current)) ? current : selector;
  };

  for (const el of descendants) {
    const isOld = salePrices.isOld(el);
    if (!isOld && !isLeafOrTextElement($, el)) continue;

    const tag = getElementTag(el);
    const { root, reach } = rootOf.get(el) as ItemRoot;
    const plain = isOld ? ($(root).find(tag)[0] === el ? tag : undefined) : shopSelectorOf($, el, root);
    const ownSelector = el === root ? '' : (plain ?? buildCleanSelector($, el, root));
    if (!ownSelector && el !== root) continue;
    const narrow = notCrossedOut(plainest((reach + ownSelector).trim(), el), el);
    const isNew = !usedSelectors.has(`${narrow}|text`) && tag !== 'img';
    const isRare = isNew && !isOld && el !== root && held(narrow) >= containers.length * 0.4 && held(narrow) < containers.length * 0.9;
    const parent = el.parent as Element;
    const wider = !isRare
      ? []
      : [
          ...(/^h[1-5]$/.test(tag) && !reach ? [ANY_HEADING] : []),
          ...(parent === root
            ? []
            : [`${narrow}, ${reach}${buildCleanSelector($, parent, root)} > ${tag}:nth-of-type(${$(parent).children(tag).index(el) + 1})`]),
        ];
    const keepsChoice = (wide: string) =>
      containers.every((container) => !first(container, narrow) || first(container, wide) === first(container, narrow));
    const wide = wider.find((each) => held(each) > held(narrow) && keepsChoice(each));
    let selector = wide ? notCrossedOut(wide, el) : narrow;
    const fallbacksOf = () =>
      el === root ? [] : buildFallbackSelectors($, el, ownSelector, root).map((sel) => notCrossedOut(reach + sel, el));

    if (tag !== 'img' && fields.length < MAX_LIST_FIELDS) {
      if (tag === 'a' && el.parent?.type === 'tag' && getElementTag(el.parent as Element) === 'p') {
        const parentLen = extractReadableText($, $(el.parent as Element)).length;
        const linkLen = extractReadableText($, $(el)).length;
        if (parentLen >= 40 && parentLen > linkLen * 1.8) {
          continue;
        }
      }
      const attr = tag === 'time' && el.attribs?.datetime ? 'datetime' : undefined;
      let selKey = `${selector}|${attr ?? 'text'}`;
      if (!usedSelectors.has(selKey)) {
        const collectForSelector = (candSel: string) => {
          const els: Element[] = [];
          const vals: string[] = [];
          for (const container of containers) {
            try {
              const $m = $(container).find(candSel).first();
              if ($m.length > 0) {
                els.push($m[0]);
                const v = attr ? ($m.attr(attr) ?? '') : extractReadableText($, $m);
                const clean = v.replace(/\s+/g, ' ').trim();
                if (clean) vals.push(clean);
              }
            } catch {
              void 0;
            }
          }
          return { els, vals };
        };

        let { els: matchedEls, vals: values } = collectForSelector(selector);
        let coverage = values.length / containers.length;
        if (coverage < 0.4) {
          const retryCandidates = buildFallbackSelectors($, el, selector, firstContainer).map((sel) => notCrossedOut(sel, el));
          if (['h1', 'h2', 'h3', 'h4', 'time'].includes(tag) && !retryCandidates.includes(tag)) {
            retryCandidates.push(tag);
          }
          for (const cand of retryCandidates) {
            const candKey = `${cand}|${attr ?? 'text'}`;
            if (usedSelectors.has(candKey)) continue;
            const retry = collectForSelector(cand);
            const retryCov = retry.vals.length / containers.length;
            if (retryCov >= 0.4) {
              selector = cand;
              selKey = candKey;
              matchedEls = retry.els;
              values = retry.vals;
              coverage = retryCov;
              break;
            }
          }
        }

        const valSig = values.slice(0, 3).join('||');
        if (values.length > 0 && coverage >= 0.4 && !seenValueSignatures.has(valSig)) {
          const allGenericCta =
            tag === 'a' &&
            values.every((v) =>
              /^(?:view|read\s+more|details|buy\s+now|add\s+to\s+cart|learn\s+more|more|open)$/i.test(
                v,
              ),
            );
          if (!allGenericCta) {
            const rawTokens = extractElementTokens($, el, false);
            const valueType = inferValueType(values, {
              attribute: attr,
              tagName: tag,
              tokens: rawTokens,
            });
            const describes = $(root)
              .find('[aria-describedby]')
              .toArray()
              .some((named) => (named as Element).attribs['aria-describedby'].split(/\s+/).includes(el.attribs?.id ?? ''));
            const isExplicitTaxonomyClass =
              rawTokens.some((t) =>
                ['category', 'tag', 'topic', 'section', 'eyebrow', 'kicker', 'badge'].includes(t),
              ) &&
              !values.every((v) =>
                /^(?:read\s+more|learn\s+more|view\s+more|see\s+more|more|details|open)$/i.test(v),
              );
            const isConstantFiller =
              !attr &&
              !describes &&
              !isExplicitTaxonomyClass &&
              isConstantFillerSeries(values, valueType, containers.length);
            const avgValLen =
              values.reduce((sum, v) => sum + v.length, 0) / Math.max(1, values.length);
            const isTinyNoise =
              !attr &&
              valueType === 'text' &&
              ((avgValLen <= 3 && !values.some((v) => /\p{N}/u.test(v) || hasNonLatinLetter(v))) ||
                values.every((v) => !/[\p{L}\p{N}]/u.test(v)));
            const isDuplicateOfExisting =
              !attr &&
              valueType === 'text' &&
              fields.some((existing) => {
                if (existing.valueType !== 'text' || existing.fingerprint.sampleValues.length === 0) {
                  return false;
                }
                const exSamples = existing.fingerprint.sampleValues.map((s) => s.toLowerCase().trim());
                let overlap = 0;
                const checkCount = Math.min(values.length, exSamples.length);
                if (checkCount === 0) return false;
                for (let k = 0; k < checkCount; k++) {
                  const v = values[k].toLowerCase().trim();
                  const e = exSamples[k];
                  if (v === e) {
                    overlap++;
                  } else if (
                    v.length >= 16 &&
                    e.length >= 16 &&
                    Math.abs(v.length - e.length) <= 40 &&
                    Math.min(v.length, e.length) / Math.max(v.length, e.length) >= 0.6 &&
                    (v.startsWith(e) || e.startsWith(v))
                  ) {
                    overlap++;
                  } else if (
                    v.length >= 8 &&
                    e.length >= 8 &&
                    Math.min(v.length, e.length) / Math.max(v.length, e.length) >= 0.85 &&
                    (v.includes(e) || e.includes(v))
                  ) {
                    overlap++;
                  }
                }
                return overlap / checkCount >= 0.9;
              });
            if (!isConstantFiller && !isTinyNoise && !isDuplicateOfExisting) {
              seenValueSignatures.add(valSig);
              usedSelectors.add(selKey);
              const isRank = !attr && isRankValueSeries(values);
              const telling = withoutMadeUpWords(el, rawTokens);
              const tokens = isRank ? telling.filter((t) => !TITLE_SYNONYM_TOKENS.has(t)) : telling;
              const names = /^h[1-5]$/.test(tag)
                ? {}
                : namesFromPage($, matchedEls, (each) => isContainer.has(each) || holdsContainer(each));
              const avgLenForHint =
                values.reduce((s, v) => s + v.length, 0) / Math.max(1, values.length);
              const uniqueLowerCount = new Set(values.map((v) => v.toLowerCase())).size;
              const matchesKnownPattern = KNOWN_FIELD_PATTERNS.some((p) =>
                rawTokens.some((tok) => p.tokens.includes(tok)),
              );
              const isDomainStatus = values.some((v) =>
                DOMAIN_STATUS_TOKENS.has(v.toLowerCase()),
              );
              const isShortTaxonomyLabel =
                !usedNames.has('category') &&
                usedNames.has('title') &&
                valueType === 'text' &&
                !matchesKnownPattern &&
                !isDomainStatus &&
                !el.attribs?.itemprop &&
                values.length >= 3 &&
                avgLenForHint >= 3 &&
                avgLenForHint <= 28 &&
                values.every((v) => v.split(/\s+/).length <= 4 && !/[.!?。！？؟।]/.test(v)) &&
                (uniqueLowerCount / values.length <= 0.75 ||
                  /eyebrow|kicker|subject|pill|badge|topic|cat|tag/i.test(el.attribs?.class ?? '') ||
                  (tag === 'a' && /\/(?:tag|tags|category|categories|topic|topics)\//i.test(el.attribs?.href ?? '')));
              const explicitHint = isRank
                ? (names.told ?? (isCountingUp(values) ? 'rank' : undefined))
                : el.attribs?.itemprop?.replace(/([a-z])([A-Z])/g, '$1_$2') ||
                  el.attribs?.['data-field'] ||
                  names.told ||
                  (isShortTaxonomyLabel
                    ? 'category'
                    : !tokens.some((t) => TITLE_SYNONYM_TOKENS.has(t)) &&
                        (tag === 'p' || tag === 'div' || tag === 'span') &&
                        valueType === 'text' &&
                        !usedNames.has('description') &&
                        values.some((v) => readingLength(v) >= 35)
                      ? 'description'
                      : undefined);
              const name = isOld ? freeName('old_price', usedNames) : chooseFieldName(tokens, nameTypeOf(valueType, values), tag, usedNames, explicitHint, names.beside);
              usedNames.add(name);
              const fallbacks = fallbacksOf();

              fields.push({
                name,
                description: `Extracted ${name} (${valueType})`,
                strategy: attr ? 'attribute' : 'css',
                selector,
                ...(attr ? { attribute: attr } : {}),
                fallbackSelectors: fallbacks,
                valueType,
                required: !isOld && coverage >= 0.85 && fields.length < 5,
                fingerprint: buildSemanticFingerprint($, matchedEls, values, {
                  rootEl: firstContainer,
                  attribute: attr,
                  fieldName: name,
                  valueType,
                }),
              });
              const asked = isOld ? name : toSnakeCase(explicitHint ?? '') || names.beside || valueType;
              if (!attr) made.set(fields[fields.length - 1], { el, matchedEls, values, tokens, tag, names, asked });
            }
          }
        }
      }
    }

    if (tag === 'img' && el.attribs?.src && !usedNames.has('image')) {
      const selKey = `${selector}|src`;
      if (!usedSelectors.has(selKey)) {
        const matchedEls: Element[] = [];
        const values: string[] = [];
        for (const container of containers) {
          try {
            const $m = $(container).find(selector).first();
            const src = $m.attr('src')?.trim();
            if (src) {
              matchedEls.push($m[0]);
              values.push(src);
            }
          } catch {
            void 0;
          }
        }
        if (values.length / containers.length >= 0.6) {
          usedSelectors.add(selKey);
          usedNames.add('image');
          fields.push({
            name: 'image',
            description: 'Item image URL',
            strategy: 'attribute',
            selector,
            attribute: 'src',
            fallbackSelectors: fallbacksOf(),
            valueType: 'image',
            required: false,
            transform: 'url',
            fingerprint: buildSemanticFingerprint($, matchedEls, values, {
              rootEl: firstContainer,
              attribute: 'src',
              fieldName: 'image',
              valueType: 'image',
            }),
          });
        }
      }
    }
  }

  const shownIn = $(firstContainer).find('*').toArray();
  const spot = (field: FieldRecipe) => {
    if (field.selector.startsWith('^ ')) return shownIn.length;
    const at = field.selector === ':scope' ? 0 : shownIn.indexOf(first(firstContainer, field.selector));
    return at < 0 ? shownIn.length : at;
  };
  const wraps = (field: FieldRecipe) => {
    const whole = first(firstContainer, field.selector);
    if (!made.has(field) || !whole || /^h[1-5]$/.test(getElementTag(whole))) return false;
    const isPart = (other: FieldRecipe) => other !== field && made.has(other) && !salePrices.isOld(made.get(other)!.el);
    const inside = fields.filter((other) => isPart(other) && $.contains(whole, first(firstContainer, other.selector)));
    return inside.length >= 2;
  };
  for (const wrapper of fields.filter(wraps)) {
    fields.splice(fields.indexOf(wrapper), 1);
    usedNames.delete(wrapper.name);
  }
  const rename = (field: FieldRecipe, name: string) => {
    const part = made.get(field)!;
    field.name = name;
    field.description = `Extracted ${name} (${field.valueType})`;
    field.fingerprint = buildSemanticFingerprint($, part.matchedEls, part.values, {
      rootEl: firstContainer,
      fieldName: name,
      valueType: field.valueType,
    });
  };
  for (const field of fields) {
    const asked = made.get(field)?.asked;
    const isStandIn = field.name.replace(/_\d+$/, '') === asked || (/^(?:amount|field_\d+)$/.test(field.name) && asked === 'price');
    if (!asked || usedNames.has(asked) || !isStandIn) continue;
    usedNames.delete(field.name);
    usedNames.add(asked);
    rename(field, asked);
  }
  const toPay = findPriceToPay($, containers, fields, first);
  if (toPay && made.has(toPay) && toPay.name !== 'price') {
    const other = fields.find((field) => field.name === 'price');
    usedNames.delete(toPay.name);
    usedNames.add('price');
    rename(toPay, 'price');
    const part = other && made.get(other);
    if (part) rename(other, chooseFieldName(part.tokens, other.valueType, part.tag, usedNames, part.names.told, part.names.beside));
  }
  const spread = (field: FieldRecipe) => {
    const { values } = made.get(field)!;
    return { held: values.length / containers.length, distinct: new Set(values).size / values.length };
  };
  const isLinked = (field: FieldRecipe) => {
    const { el } = made.get(field)!;
    const link = $(el).closest('a[href]')[0] as Element | undefined;
    return $(el).find('a[href]').length > 0 || (link !== undefined && !isContainer.has(link) && !holdsContainer(link));
  };
  const standing = (field: FieldRecipe) => {
    const { el, tokens } = made.get(field)!;
    const isNamed = !tokens.includes('author') && TITLE_CLASS_RE.test(`${el.attribs?.class ?? ''} ${el.attribs?.itemprop ?? ''} ${el.attribs?.['data-qa'] ?? ''}`);
    return (isLinked(field) ? 2 : 0) + (isNamed ? 2 : 0);
  };
  const tellsApart = (f: FieldRecipe) => made.has(f) && spread(f).held >= 0.85 && spread(f).distinct >= 0.8;
  const words = fields.filter((f) => {
    if (f.valueType !== 'text' || !tellsApart(f)) return false;
    const { values } = made.get(f)!;
    return !isMostlyFigures(values) && values.some(hasNonLatinLetter);
  });
  const hasWords = fields.some((f) => f.valueType === 'text' && tellsApart(f) && !isMostlyFigures(made.get(f)!.values));
  const isBareCount = (field: FieldRecipe) => hasWords && made.has(field) && areCounts(made.get(field)!.values);
  const givesWay = (field: FieldRecipe) =>
    isBareCount(field) ||
    (made.has(field) &&
      isMostlyFigures(made.get(field)!.values) &&
      words.some((word) => standing(word) >= standing(field) && (isLinked(word) || !isLinked(field))));
  const named = fields.find((f) => f.name === 'title' && made.has(f));
  const isWeak =
    named !== undefined &&
    !/^h[1-5]$/.test(made.get(named)!.tag) &&
    (isBareCount(named) || (containers.length >= 5 && (spread(named).held < 0.85 || spread(named).distinct < 0.6)));
  if (!fields.some((f) => f.name === 'title') || isWeak) {
    const fit = (field: FieldRecipe) => {
      const { values } = made.get(field)!;
      const length = values.reduce((sum, value) => sum + value.length, 0) / values.length;
      return standing(field) + ((length >= 3 || values.some(hasNonLatinLetter)) && length <= 150 ? 1 : 0);
    };
    const best = fields
      .filter((f) => f !== named && f.valueType === 'text' && tellsApart(f) && !givesWay(f))
      .sort((a, b) => fit(b) - fit(a) || spot(a) - spot(b))[0];
    if (best && (fit(best) >= 2 || (named && isBareCount(named)))) {
      usedNames.delete(best.name);
      if (named) {
        const part = made.get(named)!;
        const rest = part.tokens.filter((token) => !TITLE_SYNONYM_TOKENS.has(token));
        rename(named, chooseFieldName(rest, named.valueType, part.tag, usedNames, part.names.told, part.names.beside));
      }
      usedNames.add('title');
      rename(best, 'title');
    }
  }

  const isLongEnough = ({ fingerprint }: FieldRecipe) =>
    fingerprint.lengthAvg >= 3 || fingerprint.sampleValues.some(hasNonLatinLetter);

  if (!usedNames.has('title') && !usedNames.has('name')) {
    const unnamed = fields.filter(
      (f) =>
        f.valueType === 'text' &&
        /^(?:field_\d+|description)$/.test(f.name) &&
        isLongEnough(f) &&
        f.fingerprint.lengthAvg <= 160 &&
        !givesWay(f),
    );
    const candidateIdx = fields.indexOf(unnamed.find(tellsApart) ?? unnamed.filter((f) => f.name !== 'description')[0]);
    if (candidateIdx >= 0) {
      usedNames.add('title');
      fields[candidateIdx] = {
        ...fields[candidateIdx],
        name: 'title',
        description: 'Primary item label',
      };
    } else {
      const altTextIdx = fields.findIndex(
        (f) =>
          f.valueType === 'text' &&
          !['description', 'category', 'author', 'location', 'stock', 'sku', 'company'].includes(f.name) &&
          isLongEnough(f) &&
          f.fingerprint.lengthAvg <= 160 &&
          !givesWay(f),
      );
      if (altTextIdx >= 0) {
        usedNames.add('title');
        fields[altTextIdx] = {
          ...fields[altTextIdx],
          name: 'title',
          description: 'Primary item label',
        };
      } else {
        const $ariaLink = $(firstContainer).find('a[aria-label]').first();
        if ($ariaLink.length > 0) {
          const ariaSel = buildCleanSelector($, $ariaLink[0], firstContainer);
          const ariaVals = containers
            .map((c) => $(c).find(ariaSel).first().attr('aria-label')?.trim() ?? '')
            .filter((v) => readingLength(v) >= 4);
          if (ariaVals.length / containers.length >= 0.6) {
            usedNames.add('title');
            fields.unshift({
              name: 'title',
              description: 'Primary item label',
              strategy: 'attribute',
              selector: ariaSel,
              attribute: 'aria-label',
              fallbackSelectors: buildFallbackSelectors($, $ariaLink[0], ariaSel, firstContainer),
              valueType: 'text',
              required: ariaVals.length / containers.length >= 0.85,
              fingerprint: buildSemanticFingerprint(
                $,
                containers.map((c) => $(c).find(ariaSel).first()[0]).filter((e): e is Element => Boolean(e)),
                ariaVals,
                {
                  rootEl: firstContainer,
                  attribute: 'aria-label',
                  fieldName: 'title',
                  valueType: 'text',
                },
              ),
            });
          }
        }
      }
    }
  }

  if (!usedNames.has('title') && fields.every((f) => f.valueType === 'url' || f.valueType === 'image')) {
    const matchedEls: Element[] = [];
    const values: string[] = [];
    for (const container of containers) {
      const text = extractReadableText($, $(container));
      if (readingLength(text) >= 2) {
        matchedEls.push(container);
        values.push(text);
      }
    }
    if (values.length / containers.length >= 0.6) {
      usedNames.add('title');
      fields.unshift({
        name: 'title',
        description: 'Primary item label',
        strategy: 'css',
        selector: ':scope',
        fallbackSelectors: [],
        valueType: 'text',
        required: values.length / containers.length >= 0.85,
        fingerprint: buildSemanticFingerprint($, matchedEls, values, {
          rootEl: firstContainer,
          fieldName: 'title',
          valueType: 'text',
        }),
      });
    }
  }

  if (!usedNames.has('category') && (usedNames.has('title') || usedNames.has('name'))) {
    const promoIdx = fields.findIndex((f) => {
      if (!/^field_\d+$/.test(f.name) || f.valueType !== 'text') return false;
      const samples = f.fingerprint.sampleValues;
      if (samples.length < 3) return false;
      if (f.fingerprint.lengthAvg < 3 || f.fingerprint.lengthAvg > 28) return false;
      if (samples.some((v) => v.split(/\s+/).length > 4 || /[.!?。！？؟।]/.test(v))) return false;
      if (samples.some((v) => DOMAIN_STATUS_TOKENS.has(v.toLowerCase()))) return false;
      const uniqueRatio = new Set(samples.map((v) => v.toLowerCase())).size / samples.length;
      return uniqueRatio <= 0.75;
    });
    if (promoIdx >= 0) {
      usedNames.add('category');
      fields[promoIdx] = {
        ...fields[promoIdx],
        name: 'category',
        description: 'Extracted category (text)',
      };
    }
  }

  const written = fields.find((f) => f.name === 'url' && f.attribute !== 'href' && f.selector !== ':scope');
  if (written) {
    written.name = freeName('link', usedNames);
    usedNames.add(written.name);
    written.description = 'Extracted link (url)';
  }

  const title = fields.find((f) => f.name === 'title' && f.strategy === 'css' && f.selector !== ':scope');
  const current = fields.findIndex((f) => f.name === 'url');
  const heads = title && /^h[1-5]\b/.test(title.selector);
  const isSelfLink = current < 0 ? getElementTag(firstContainer) === 'a' : fields[current].selector === ':scope';
  const distinctLinks = (selector: string) => new Set(findItemLinks($, containers, selector)?.hrefs).size;
  const isTaxonomyLink = ({ attribs }: Element) =>
    /category|tag/i.test(attribs.rel ?? '') || /\/(?:tags?|categor(?:y|ies)|topics?)\//i.test(attribs.href);
  const itemLinks = $(firstContainer).find('a[href]').toArray() as Element[];
  const ownLinks = itemLinks
    .filter((a) => !isTaxonomyLink(a) || itemLinks.every(isTaxonomyLink))
    .slice(0, 8)
    .map((a) => buildCleanSelector($, a, firstContainer))
    .filter((selector): selector is string => Boolean(selector));
  const mostDistinct = [...(itemLinks[0] && isTaxonomyLink(itemLinks[0]) ? [] : ['a[href]']), ...ownLinks, 'a[href]'].sort((a, b) => distinctLinks(b) - distinctLinks(a))[0];
  const choices = isSelfLink
    ? [':scope']
    : definition
      ? ['a[href]']
      : [
          ...(title ? [title.selector, `${title.selector} a[href]`] : []),
          ...(heads ? [`a:has(${title.selector})`] : []),
          ...(current < 0 ? [mostDistinct] : []),
        ];
  for (const selector of choices) {
    const links = findItemLinks($, containers, selector);
    if (!links) continue;
    if (current < 0) fields.push(linkField(selector, links, []));
    else if (fields[current].selector !== selector) fields[current] = linkField(selector, links, []);
    break;
  }
  const link = fields.findIndex((f) => f.name === 'url');
  if (link >= 0) usedNames.add('url');
  if (link >= 0 && fields[link].selector !== ':scope') {
    const narrow = fields[link].selector;
    const wide = `${narrow}, a[href]`;
    const keepsChoice = containers.every((container) => {
      const chosen = $(container).find(narrow)[0];
      return !chosen || $(container).find(wide)[0] === chosen;
    });
    const before = findItemLinks($, containers, narrow)?.hrefs.length ?? 0;
    const widened = keepsChoice ? findItemLinks($, containers, wide) : undefined;
    if (widened && widened.hrefs.length > before) fields[link] = linkField(wide, widened, []);
  }

  if (!usedNames.has('date') && ['h2', 'h3'].includes(getElementTag(firstContainer))) {
    const nextEls = containers
      .map((c) => $(c).next()[0])
      .filter((e): e is Element => Boolean(e && e.type === 'tag'));
    if (nextEls.length >= containers.length * 0.7) {
      const dateLikeNext = nextEls.filter((el) => {
        const cls = (el.attribs?.class ?? '').toLowerCase();
        const txt = extractReadableText($, $(el));
        return (
          cls.includes('date') ||
          getElementTag(el) === 'time' ||
          /\b(?:20\d{2}|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z.]*\s+\d{1,2})/i.test(txt)
        );
      });
      if (dateLikeNext.length >= containers.length * 0.7) {
        const firstDateEl = dateLikeNext[0];
        const nextSel = buildCleanSelector($, firstDateEl);
        if (nextSel) {
          usedNames.add('date');
          const vals = dateLikeNext.map((el) => extractReadableText($, $(el)));
          fields.push({
            name: 'date',
            description: 'Adjacent publication date',
            strategy: 'css',
            selector: `+ ${nextSel}`,
            fallbackSelectors: [],
            valueType: 'date',
            required: false,
            transform: 'date',
            fingerprint: buildSemanticFingerprint($, dateLikeNext, vals, {
              fieldName: 'date',
              valueType: 'date',
            }),
          });
        }
      }
    }
  }

  if (
    !usedNames.has('category') &&
    (usedNames.has('title') || usedNames.has('name')) &&
    usedNames.has('url') &&
    containers.length >= 4 &&
    fields.every((f) => ['title', 'name', 'url', 'image'].includes(f.name))
  ) {
    const hasH3OrH4 = $(firstContainer).find('h3, h4').length > 0;
    const hasH4 = $(firstContainer).find('h4').length > 0;
    const headingTags = hasH3OrH4 ? (hasH4 ? ['h3', 'h2'] : ['h2']) : ['h2', 'h3'];
    const pageH1Text = extractReadableText($, $('h1').first()).toLowerCase();
    const resolveAncestorHeading = (container: Element, headingSel: string): Element | undefined => {
      let curr = $(container).parent();
      for (let depth = 0; depth < 5 && curr.length > 0; depth++) {
        const tag = curr.prop('tagName')?.toLowerCase() ?? '';
        if (tag === 'body' || tag === 'html') break;
        const prevDirect = curr.prevAll(headingSel).first();
        if (prevDirect.length > 0) return prevDirect[0] as Element;
        const prevNested = curr.prevAll().find(headingSel).last();
        if (prevNested.length > 0) return prevNested[0] as Element;
        const childHeading = curr.children(headingSel).first();
        if (childHeading.length > 0 && childHeading[0] !== container) {
          return childHeading[0] as Element;
        }
        const descHeading = curr
          .find(headingSel)
          .filter((_, node) => !$.contains(container, node) && node !== container)
          .first();
        if (descHeading.length > 0) return descHeading[0] as Element;
        curr = curr.parent();
      }
      return undefined;
    };

    for (const hTag of headingTags) {
      const matchedEls: Element[] = [];
      const vals: string[] = [];
      for (const container of containers) {
        const hEl = resolveAncestorHeading(container, hTag);
        if (!hEl) continue;
        const txt = extractReadableText($, $(hEl));
        const cardTitle = extractReadableText($, $(container)).toLowerCase();
        if (
          txt.length >= 2 &&
          txt.length <= 45 &&
          !isBoilerplateHeadingText(txt) &&
          txt.toLowerCase() !== pageH1Text &&
          txt.toLowerCase() !== cardTitle
        ) {
          matchedEls.push(hEl);
          vals.push(txt);
        }
      }
      if (vals.length >= containers.length * 0.8) {
        usedNames.add('category');
        fields.push({
          name: 'category',
          description: 'Parent section heading category',
          strategy: 'css',
          selector: `^ ${hTag}`,
          fallbackSelectors: [],
          valueType: 'text',
          required: false,
          fingerprint: buildSemanticFingerprint($, matchedEls, vals, {
            fieldName: 'category',
            valueType: 'text',
          }),
        });
        break;
      }
    }
  }

  const isTitle = (field: FieldRecipe) => (field.name === 'title' ? 0 : 1);
  fields.sort((a, b) => isTitle(a) - isTitle(b) || spot(a) - spot(b));

  return fields;

  function linkField(
    selector: string,
    links: { elements: Element[]; hrefs: string[] },
    fallbackSelectors: string[],
  ): FieldRecipe {
    return {
      name: 'url',
      description: 'Item link URL',
      strategy: 'attribute',
      selector,
      attribute: 'href',
      fallbackSelectors,
      valueType: 'url',
      required: links.hrefs.length / containers.length >= 0.9,
      transform: 'url',
      fingerprint: buildSemanticFingerprint($, links.elements, links.hrefs, {
        rootEl: firstContainer,
        attribute: 'href',
        fieldName: 'url',
        valueType: 'url',
      }),
    };
  }
}

function formatHydrationSampleValue(val: unknown): string | undefined {
  if (val === undefined || val === null) return undefined;
  if (typeof val === 'string') {
    const clean = val.replace(/\s+/g, ' ').trim();
    return clean.length > 0 ? clean : undefined;
  }
  if (typeof val === 'number' || typeof val === 'boolean') {
    return String(val);
  }
  if (Array.isArray(val)) {
    const parts = val
      .map((item) => {
        if (typeof item === 'string') return item.trim();
        if (typeof item === 'number' || typeof item === 'boolean') return String(item);
        if (item && typeof item === 'object' && !Array.isArray(item)) {
          const rec = item as Record<string, unknown>;
          const nameVal = rec.full_name ?? rec.name ?? rec.title ?? rec.label;
          const roleVal =
            typeof rec.title === 'string' && nameVal !== rec.title ? rec.title.trim() : '';
          if (typeof nameVal === 'string' && nameVal.trim()) {
            return roleVal ? `${nameVal.trim()} (${roleVal})` : nameVal.trim();
          }
        }
        return '';
      })
      .filter((s) => s.length > 0);
    return parts.length > 0 ? parts.join(', ') : undefined;
  }
  if (typeof val === 'object') {
    const rec = val as Record<string, unknown>;
    const label = rec.full_name ?? rec.name ?? rec.title ?? rec.label;
    if (typeof label === 'string' && label.trim()) {
      return label.trim();
    }
  }
  return undefined;
}

function buildHydrationDetailFields(
  structured: ExtractedStructuredData,
): FieldRecipe[] {
  const roots: Array<{ prefix: string; obj: Record<string, unknown> }> = [];
  const asRecord = (v: unknown): Record<string, unknown> | null =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

  const inertiaRoot = asRecord(structured.inertiaData);
  const inertiaProps = asRecord(inertiaRoot?.props);
  if (inertiaProps) {
    roots.push({ prefix: 'props', obj: inertiaProps });
  }
  const nextRoot = asRecord(structured.nextData);
  const nextProps = asRecord(nextRoot?.props);
  const pageProps = asRecord(nextProps?.pageProps);
  if (pageProps) {
    roots.push({ prefix: 'props.pageProps', obj: pageProps });
  }
  const nuxtRoot = asRecord(structured.nuxtData);
  if (nuxtRoot) {
    roots.push({ prefix: '', obj: nuxtRoot });
  }

  let bestEntity: { path: string; obj: Record<string, unknown>; score: number } | null = null;
  const titleKeys = new Set(['name', 'title', 'headline']);
  const descKeys = new Set([
    'long_description',
    'description',
    'one_liner',
    'summary',
    'bio',
    'about',
  ]);

  for (const root of roots) {
    for (const [key, value] of Object.entries(root.obj)) {
      const entity = asRecord(value);
      if (!entity) continue;
      const entityKeys = Object.keys(entity);
      const hasTitle = entityKeys.some((k) => titleKeys.has(k) && formatHydrationSampleValue(entity[k]));
      const hasDesc = entityKeys.some((k) => descKeys.has(k) && formatHydrationSampleValue(entity[k]));
      if (!hasTitle || !hasDesc) continue;
      let scalarCount = 0;
      for (const v of Object.values(entity)) {
        if (typeof v === 'string' && v.trim().length > 0) scalarCount++;
        else if (typeof v === 'number' || typeof v === 'boolean') scalarCount++;
      }
      if (scalarCount < 4) continue;
      const fullPath = root.prefix ? `${root.prefix}.${key}` : key;
      const score = scalarCount + entityKeys.length;
      if (!bestEntity || score > bestEntity.score) {
        bestEntity = { path: fullPath, obj: entity, score };
      }
    }
  }

  if (!bestEntity) return [];

  const fieldDefs: Array<{
    name: string;
    keys: string[];
    valueType: ValueType;
    required: boolean;
    transform?: 'url';
  }> = [
    { name: 'title', keys: ['name', 'title', 'headline'], valueType: 'text', required: true },
    { name: 'tagline', keys: ['one_liner', 'tagline', 'subtitle'], valueType: 'text', required: false },
    {
      name: 'description',
      keys: ['long_description', 'description', 'summary', 'bio', 'about'],
      valueType: 'text',
      required: false,
    },
    {
      name: 'website',
      keys: ['website', 'homepage', 'url'],
      valueType: 'url',
      required: false,
      transform: 'url',
    },
    { name: 'batch', keys: ['batch_name', 'batch'], valueType: 'text', required: false },
    { name: 'founded', keys: ['year_founded', 'founded'], valueType: 'number', required: false },
    { name: 'team_size', keys: ['team_size', 'employees'], valueType: 'number', required: false },
    { name: 'status', keys: ['ycdc_status', 'status'], valueType: 'text', required: false },
    { name: 'location', keys: ['location', 'city'], valueType: 'text', required: false },
    { name: 'primary_partner', keys: ['primary_group_partner', 'partner'], valueType: 'text', required: false },
    { name: 'tags', keys: ['tags', 'categories'], valueType: 'text', required: false },
    { name: 'founders', keys: ['founders', 'authors'], valueType: 'text', required: false },
  ];

  const fields: FieldRecipe[] = [];
  for (const def of fieldDefs) {
    if (fields.length >= 12) break;
    let matchedKey: string | undefined;
    let formatted: string | undefined;
    for (const k of def.keys) {
      const sample = formatHydrationSampleValue(bestEntity.obj[k]);
      if (sample) {
        matchedKey = k;
        formatted = sample;
        break;
      }
    }
    if (!matchedKey || !formatted) continue;
    const dotPath = `${bestEntity.path}.${matchedKey}`;
    fields.push({
      name: def.name,
      description: `Hydrated ${def.name} field`,
      strategy: 'hydration',
      selector: dotPath,
      jsonPath: dotPath,
      fallbackSelectors: [],
      valueType: def.valueType,
      required: def.required,
      ...(def.transform ? { transform: def.transform } : {}),
      fingerprint: {
        valueType: def.valueType,
        lengthMin: formatted.length,
        lengthMax: formatted.length,
        lengthAvg: formatted.length,
        semanticTokens: [def.name, matchedKey],
        preferredTags: ['script'],
        attributeHints: ['data-page'],
        structuralDepth: 2,
        sampleValues: [formatted.slice(0, 160)],
      },
    });
  }

  return fields;
}

const KNOWN_DETAIL_LABELS = new Map<string, string>([
  ['founded', 'founded'],
  ['batch', 'batch'],
  ['team size', 'team_size'],
  ['employees', 'team_size'],
  ['status', 'status'],
  ['location', 'location'],
  ['primary partner', 'primary_partner'],
  ['category', 'category'],
  ['price', 'price'],
  ['author', 'author'],
  ['company', 'company'],
]);

const DETAIL_JSONLD_TYPES = new Set([
  'article',
  'newsarticle',
  'blogposting',
  'techarticle',
  'report',
  'pressrelease',
  'person',
  'profilepage',
  'organization',
  'corporation',
  'product',
  'softwareapplication',
]);

function matchesDetailJsonLdType(rawType: unknown): boolean {
  const types = Array.isArray(rawType) ? rawType : [rawType];
  return types.some(
    (t) => typeof t === 'string' && DETAIL_JSONLD_TYPES.has(t.toLowerCase().trim()),
  );
}

function formatJsonLdPreview(val: unknown): string | undefined {
  if (val === undefined || val === null) return undefined;
  if (typeof val === 'string') {
    const clean = val.replace(/\s+/g, ' ').trim();
    return clean.length > 0 ? clean : undefined;
  }
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  if (Array.isArray(val)) {
    const parts = val.map((item) => formatJsonLdPreview(item)).filter((s): s is string => Boolean(s));
    return parts.length > 0 ? parts.join(', ') : undefined;
  }
  if (typeof val === 'object') {
    const rec = val as Record<string, unknown>;
    for (const k of ['name', 'headline', 'title', 'url', 'contentUrl']) {
      if (typeof rec[k] === 'string' && rec[k].trim().length > 0) {
        return rec[k].replace(/\s+/g, ' ').trim();
      }
    }
  }
  return undefined;
}

function buildJsonLdDetailFields(structured: ExtractedStructuredData): {
  fields: FieldRecipe[];
  hasLongBody: boolean;
} {
  const fields: FieldRecipe[] = [];
  let entity: Record<string, unknown> | undefined;
  let entityPrefix = '';
  let entityIsOrg = false;
  let entityIsStandalonePerson = false;

  for (const block of structured.jsonLdBlocks) {
    if (!matchesDetailJsonLdType(block['@type'])) continue;
    const rawTypes = (Array.isArray(block['@type']) ? block['@type'] : [block['@type']])
      .filter((t): t is string => typeof t === 'string')
      .map((t) => t.toLowerCase().trim());
    if (
      block.mainEntity &&
      typeof block.mainEntity === 'object' &&
      !Array.isArray(block.mainEntity) &&
      matchesDetailJsonLdType((block.mainEntity as Record<string, unknown>)['@type'])
    ) {
      entity = block.mainEntity as Record<string, unknown>;
      entityPrefix = 'mainEntity.';
      entityIsOrg = false;
      entityIsStandalonePerson = false;
      break;
    }
    entity = block;
    entityPrefix = '';
    entityIsOrg = rawTypes.every((t) => t === 'organization' || t === 'corporation');
    entityIsStandalonePerson = rawTypes.every((t) => t === 'person');
    break;
  }

  if (!entity) return { fields, hasLongBody: false };

  const specs: Array<{
    name: string;
    keys: string[];
    valueType: ValueType;
    required: boolean;
    transform?: 'url' | 'join_text';
  }> = [
    ...(entityIsOrg || entityIsStandalonePerson
      ? []
      : [{ name: 'title', keys: ['headline', 'name'], valueType: 'text' as ValueType, required: true }]),
    { name: 'date', keys: ['datePublished', 'dateCreated'], valueType: 'date', required: false },
    { name: 'updated_at', keys: ['dateModified'], valueType: 'date', required: false },
    { name: 'author', keys: ['author'], valueType: 'text', required: false },
    { name: 'category', keys: ['articleSection'], valueType: 'text', required: false },
    { name: 'role', keys: ['jobTitle'], valueType: 'text', required: false },
    { name: 'organization', keys: ['worksFor', 'affiliation'], valueType: 'text', required: false },
    ...(entityIsOrg || entityIsStandalonePerson
      ? []
      : [{ name: 'website', keys: ['url'], valueType: 'url' as ValueType, required: false, transform: 'url' as const }]),
    { name: 'image', keys: ['image'], valueType: 'image', required: false, transform: 'url' },
    { name: 'description', keys: ['articleBody'], valueType: 'text', required: false, transform: 'join_text' },
  ];

  let hasLongBody = false;
  for (const spec of specs) {
    let matchedKey: string | undefined;
    let preview: string | undefined;
    for (const k of spec.keys) {
      const val = formatJsonLdPreview(entity[k]);
      if (val) {
        if (spec.name === 'title' && isBoilerplateHeadingText(val)) continue;
        matchedKey = k;
        preview = val;
        break;
      }
    }
    if (!matchedKey || !preview) continue;
    if (spec.name === 'description' && preview.length >= 250) {
      hasLongBody = true;
    }
    const jsonPath = `${entityPrefix}${matchedKey}`;
    const jsonLdFallbacks =
      spec.name === 'title'
        ? ['article h1', 'main h1', 'h1']
        : spec.name === 'date'
          ? ['time[datetime]', 'time']
          : spec.name === 'author'
            ? ['a[rel="author"]', '[itemprop="author"]']
            : spec.name === 'category'
              ? ['a[rel="category tag"]', '[itemprop="articleSection"]']
              : [];
    fields.push({
      name: spec.name,
      description: `JSON-LD ${spec.name} field`,
      strategy: 'jsonld',
      selector: jsonPath,
      jsonPath,
      fallbackSelectors: jsonLdFallbacks,
      valueType: spec.valueType,
      required: spec.required,
      ...(spec.transform ? { transform: spec.transform } : spec.valueType === 'date' ? { transform: 'date' } : {}),
      fingerprint: {
        valueType: spec.valueType,
        lengthMin: Math.min(preview.length, 40),
        lengthMax: Math.max(preview.length, 200),
        lengthAvg: preview.length,
        semanticTokens: [spec.name, matchedKey.toLowerCase()],
        preferredTags: ['script'],
        attributeHints: ['application/ld+json'],
        structuralDepth: 2,
        sampleValues: [preview.slice(0, 160)],
      },
    });
  }

  return { fields, hasLongBody };
}

function makeMetaDetailField(
  name: string,
  key: string,
  value: string,
  valueType: ValueType,
  required = false,
): FieldRecipe {
  const metaFallbacks =
    name === 'date'
      ? ['time[datetime]', 'time']
      : name === 'author'
        ? ['a[rel="author"]', '[itemprop="author"]']
        : name === 'category'
          ? ['a[rel="category tag"]', '[itemprop="articleSection"]']
          : [];
  return {
    name,
    description: `Structured metadata (${key})`,
    strategy: 'opengraph',
    selector: key,
    jsonPath: key,
    fallbackSelectors: metaFallbacks,
    valueType,
    required,
    ...(valueType === 'url' || valueType === 'image' ? { transform: 'url' as const } : {}),
    ...(valueType === 'date' ? { transform: 'date' as const } : {}),
    fingerprint: {
      valueType,
      lengthMin: Math.min(value.length, 40),
      lengthMax: Math.max(value.length, 200),
      lengthAvg: value.length,
      semanticTokens: [name, key],
      preferredTags: ['meta'],
      attributeHints: ['content'],
      structuralDepth: 2,
      sampleValues: [value.slice(0, 160)],
    },
  };
}

export function buildDetailTool(
  $: CheerioAPI,
  url: string,
  toolName = 'get_page_detail',
  params: ToolParam[] = [],
  structuredInput?: ExtractedStructuredData,
): ToolSpec | undefined {
  const structured = structuredInput ?? extractStructuredData($, url);
  const hydrationFields = buildHydrationDetailFields(structured);
  if (hydrationFields.length >= 3) {
    return {
      id: `tool_${crypto.randomUUID().slice(0, 8)}`,
      name: toolName,
      description: 'Extract primary details from the page',
      kind: 'detail',
      method: 'GET',
      urlTemplate: url,
      params,
      fields: hydrationFields,
    };
  }

  const articles = $('article').toArray();
  let bestArticle: Element | undefined;
  let bestArticleProseLen = 0;
  for (const art of articles) {
    if (isInsideSkippedLandmark($, art)) continue;
    const proseLen = $(art)
      .find('p')
      .toArray()
      .reduce((sum, p) => sum + extractReadableText($, $(p)).length, 0);
    if (proseLen > bestArticleProseLen) {
      bestArticleProseLen = proseLen;
      bestArticle = art;
    }
  }
  const $root =
    bestArticle && bestArticleProseLen >= 200
      ? $(bestArticle)
      : $('main').first().length > 0
        ? $('main').first()
        : bestArticle
          ? $(bestArticle)
          : $('body');
  const rootEl = $root[0];
  if (!rootEl) return undefined;

  const fields: FieldRecipe[] = [];
  const usedNames = new Set<string>();

  const jsonLdDetail = buildJsonLdDetailFields(structured);
  for (const jf of jsonLdDetail.fields) {
    if (!usedNames.has(jf.name)) {
      usedNames.add(jf.name);
      fields.push(jf);
    }
  }

  if (!usedNames.has('title')) {
    const h1El = $root
      .find('h1')
      .toArray()
      .find((el) => {
        if (isInsideSkippedLandmark($, el)) return false;
        const t = extractReadableText($, $(el));
        return readingLength(t) >= 2 && !isBoilerplateHeadingText(t);
      });
    const fallbackH1 =
      h1El ??
      $('h1')
        .toArray()
        .find((el) => {
          if (isInsideSkippedLandmark($, el)) return false;
          const t = extractReadableText($, $(el));
          return readingLength(t) >= 2 && !isBoilerplateHeadingText(t);
        });
    if (fallbackH1) {
      const text = extractReadableText($, $(fallbackH1));
      usedNames.add('title');
      const sel = buildCleanSelector($, fallbackH1);
      fields.push({
        name: 'title',
        description: 'Page primary heading',
        strategy: 'css',
        selector: sel,
        fallbackSelectors: buildFallbackSelectors($, fallbackH1, sel),
        valueType: 'text',
        required: true,
        fingerprint: buildSemanticFingerprint($, [fallbackH1], [text], {
          fieldName: 'title',
          valueType: 'text',
        }),
      });
    } else if (structured.openGraph['og:title'] && !isBoilerplateHeadingText(structured.openGraph['og:title'])) {
      usedNames.add('title');
      fields.push(makeMetaDetailField('title', 'og:title', structured.openGraph['og:title'], 'text', true));
    } else {
      const h2El = $root
        .find('h2')
        .toArray()
        .find((el) => {
          if (isInsideSkippedLandmark($, el)) return false;
          const t = extractReadableText($, $(el));
          return readingLength(t) >= 2 && !isBoilerplateHeadingText(t);
        });
      if (h2El) {
        const text = extractReadableText($, $(h2El));
        usedNames.add('title');
        const sel = buildCleanSelector($, h2El);
        fields.push({
          name: 'title',
          description: 'Page primary heading',
          strategy: 'css',
          selector: sel,
          fallbackSelectors: buildFallbackSelectors($, h2El, sel),
          valueType: 'text',
          required: true,
          fingerprint: buildSemanticFingerprint($, [h2El], [text], {
            fieldName: 'title',
            valueType: 'text',
          }),
        });
      }
    }
  }

  if (!usedNames.has('date')) {
    const metaDateKey = [
      'article:published_time',
      'publish-date',
      'pubdate',
      'date',
      'dc.date',
    ].find((k) => structured.metaTags[k] || structured.openGraph[k]);
    if (metaDateKey) {
      const val = structured.metaTags[metaDateKey] ?? structured.openGraph[metaDateKey];
      usedNames.add('date');
      fields.push(makeMetaDetailField('date', metaDateKey, val, 'date', false));
    } else {
      const $timeDt = $root
        .find('time[datetime]')
        .filter((_, el) => !isInsideSkippedLandmark($, el))
        .first();
      const $mainTimeDt =
        $timeDt.length > 0
          ? $timeDt
          : $('main time[datetime]')
              .filter((_, el) => !isInsideSkippedLandmark($, el))
              .first();
      if ($mainTimeDt.length > 0) {
        const dt = ($mainTimeDt.attr('datetime') ?? '').trim();
        if (dt) {
          usedNames.add('date');
          const sel = buildCleanSelector($, $mainTimeDt[0]);
          fields.push({
            name: 'date',
            description: 'Published date',
            strategy: 'attribute',
            selector: 'time[datetime]',
            attribute: 'datetime',
            fallbackSelectors: ['main time[datetime]', 'article time[datetime]', 'time'],
            valueType: 'date',
            required: false,
            transform: 'date',
            fingerprint: buildSemanticFingerprint($, [$mainTimeDt[0]], [dt], {
              attribute: 'datetime',
              fieldName: 'date',
              valueType: 'date',
            }),
          });
        }
      } else {
        const $timeEl = ($root.find('time').length > 0 ? $root.find('time') : $('article time, main time'))
          .filter((_, el) => !isInsideSkippedLandmark($, el) && readingLength(extractReadableText($, $(el))) >= 4)
          .first();
        if ($timeEl.length > 0) {
          const txt = extractReadableText($, $timeEl);
          usedNames.add('date');
          fields.push({
            name: 'date',
            description: 'Published date',
            strategy: 'css',
            selector: 'time',
            fallbackSelectors: ['main time', 'article time'],
            valueType: 'date',
            required: false,
            transform: 'date',
            fingerprint: buildSemanticFingerprint($, [$timeEl[0]], [txt], {
              fieldName: 'date',
              valueType: 'date',
            }),
          });
        } else {
          const dateEl = $root
            .find('[class*="date" i], [class*="publish" i]')
            .toArray()
            .find((el) => {
              if (isInsideSkippedLandmark($, el)) return false;
              const txt = extractReadableText($, $(el));
              const prefix = txt.split(/\s*[·|•—–]\s*/)[0].trim();
              return (
                prefix.length >= 6 &&
                prefix.length <= 40 &&
                matchesValueType(prefix, 'date')
              );
            });
          if (dateEl) {
            const txt = extractReadableText($, $(dateEl));
            usedNames.add('date');
            const sel = buildCleanSelector($, dateEl);
            fields.push({
              name: 'date',
              description: 'Published date',
              strategy: 'css',
              selector: sel,
              fallbackSelectors: [],
              valueType: 'date',
              required: false,
              transform: 'date',
              fingerprint: buildSemanticFingerprint($, [dateEl], [txt], {
                fieldName: 'date',
                valueType: 'date',
              }),
            });
          }
        }
      }
    }
  }

  if (!usedNames.has('category')) {
    const metaCat = structured.metaTags['article:section'] ?? structured.openGraph['article:section'];
    if (metaCat && metaCat.length >= 2 && metaCat.length <= 80) {
      usedNames.add('category');
      fields.push(makeMetaDetailField('category', 'article:section', metaCat, 'text', false));
    } else {
      const $catEl = $root
        .find('a[rel="category tag"], [itemprop="articleSection"]')
        .filter((_, el) => !isInsideSkippedLandmark($, el))
        .first();
      if ($catEl.length > 0) {
        const txt = extractReadableText($, $catEl);
        if (txt.length >= 2 && txt.length <= 60) {
          usedNames.add('category');
          const sel = buildCleanSelector($, $catEl[0]);
          fields.push({
            name: 'category',
            description: 'Article category or section',
            strategy: 'css',
            selector: sel,
            fallbackSelectors: ['a[rel="category tag"]', '[itemprop="articleSection"]'],
            valueType: 'text',
            required: false,
            fingerprint: buildSemanticFingerprint($, [$catEl[0]], [txt], {
              fieldName: 'category',
              valueType: 'text',
            }),
          });
        }
      }
    }
  }

  if (!usedNames.has('author')) {
    const metaAuthor = structured.metaTags['author'] ?? structured.metaTags['article:author'];
    if (metaAuthor && metaAuthor.length >= 2 && metaAuthor.length <= 100) {
      usedNames.add('author');
      fields.push(makeMetaDetailField('author', 'author', metaAuthor, 'text', false));
    } else {
      const $authorEl = $root
        .find('a[rel="author"], [itemprop="author"]')
        .filter((_, el) => !isInsideSkippedLandmark($, el))
        .first();
      if ($authorEl.length > 0) {
        const txt = extractReadableText($, $authorEl);
        if (txt.length >= 2 && txt.length <= 100) {
          usedNames.add('author');
          const sel = buildCleanSelector($, $authorEl[0]);
          fields.push({
            name: 'author',
            description: 'Author or byline',
            strategy: 'css',
            selector: sel,
            fallbackSelectors: ['a[rel="author"]', '[itemprop="author"]'],
            valueType: 'text',
            required: false,
            fingerprint: buildSemanticFingerprint($, [$authorEl[0]], [txt], {
              fieldName: 'author',
              valueType: 'text',
            }),
          });
        }
      }
    }
  }

  if (!usedNames.has('description') || !jsonLdDetail.hasLongBody) {
    const proseParagraphs = $root
      .find('p')
      .toArray()
      .filter((el) => {
        if (isInsideSkippedLandmark($, el)) return false;
        if (
          $(el).closest('.references, .reflist, .navbox, .hatnote, .metadata, .infobox, .citation, table, form').length > 0
        ) {
          return false;
        }
        const t = extractReadableText($, $(el));
        return readingLength(t) >= 30;
      });
    const joinedPreviewRaw = proseParagraphs
      .map((el) => extractReadableText($, $(el)))
      .join('\n\n')
      .slice(0, 5000);
    if (proseParagraphs.length > 0 && readingLength(joinedPreviewRaw) >= 40) {
      const rootTag = getElementTag(rootEl);
      const bodySel =
        rootTag === 'article' ? 'article p' : rootTag === 'main' ? 'main p' : 'p';
      const joinedPreview = joinedPreviewRaw;
      if (readingLength(joinedPreview) >= 40) {
        const existingIdx = fields.findIndex((f) => f.name === 'description');
        if (existingIdx >= 0) fields.splice(existingIdx, 1);
        usedNames.add('description');
        fields.push({
          name: 'description',
          description: 'Primary page prose body',
          strategy: 'css',
          selector: bodySel,
          fallbackSelectors: ['article p', 'main p', 'p'].filter((s) => s !== bodySel),
          valueType: 'text',
          required: false,
          multiple: true,
          transform: 'join_text',
          fingerprint: {
            valueType: 'text',
            lengthMin: 30,
            lengthMax: 6000,
            lengthAvg: Math.min(joinedPreview.length, 1200),
            semanticTokens: ['description', 'body', 'content', 'summary'],
            preferredTags: ['p'],
            attributeHints: [],
            structuralDepth: 2,
            sampleValues: [joinedPreview.slice(0, 160)],
          },
        });
      }
    } else if (!usedNames.has('description')) {
      const shortBlocks = $root
        .find('p, li, dd')
        .toArray()
        .filter((el) => {
          if (isInsideSkippedLandmark($, el)) return false;
          if ($(el).children('div, p, ul, ol').length > 2) return false;
          const t = extractReadableText($, $(el));
          return readingLength(t) >= 15 && t.length <= 1200;
        });
      const shortJoined = shortBlocks
        .map((el) => extractReadableText($, $(el)))
        .join('\n\n')
        .slice(0, 5000);
      if (shortBlocks.length >= 1 && readingLength(shortJoined) >= 40) {
        const rootTag = getElementTag(rootEl);
        const sel =
          rootTag === 'main' || rootTag === 'article'
            ? `${rootTag} p, ${rootTag} li, ${rootTag} dd`
            : 'p, li, dd';
        usedNames.add('description');
        fields.push({
          name: 'description',
          description: 'Primary profile or page text blocks',
          strategy: 'css',
          selector: sel,
          fallbackSelectors: ['main p', 'p'],
          valueType: 'text',
          required: false,
          multiple: true,
          transform: 'join_text',
          fingerprint: {
            valueType: 'text',
            lengthMin: 15,
            lengthMax: 6000,
            lengthAvg: Math.min(shortJoined.length, 600),
            semanticTokens: ['description', 'bio', 'summary', 'profile'],
            preferredTags: ['p', 'li', 'dd', 'div'],
            attributeHints: [],
            structuralDepth: 2,
            sampleValues: [shortJoined.slice(0, 160)],
          },
        });
      } else {
        const proseDiv = $root
        .find('div[class*="prose" i], div[class*="description" i], div[class*="summary" i], div[class*="bio" i], div[class*="about" i], [itemprop="description"]')
        .toArray()
        .find((el) => {
          if (isInsideSkippedLandmark($, el)) return false;
          const t = extractReadableText($, $(el));
          return readingLength(t) >= 40 && t.length <= 3500;
        });
      if (proseDiv) {
        const txt = extractReadableText($, $(proseDiv));
        const sel = buildCleanSelector($, proseDiv);
        usedNames.add('description');
        fields.push({
          name: 'description',
          description: 'Primary page description',
          strategy: 'css',
          selector: sel,
          fallbackSelectors: buildFallbackSelectors($, proseDiv, sel),
          valueType: 'text',
          required: false,
          fingerprint: buildSemanticFingerprint($, [proseDiv], [txt], {
            fieldName: 'description',
            valueType: 'text',
          }),
        });
      } else {
        const ogDesc = structured.openGraph['og:description'] ?? structured.metaTags['description'];
        if (ogDesc && readingLength(ogDesc) >= 20) {
          const key = structured.openGraph['og:description'] ? 'og:description' : 'description';
          usedNames.add('description');
          fields.push(makeMetaDetailField('description', key, ogDesc, 'text', false));
        } else {
          const $rootClone = $root.clone();
          $rootClone.find('style, script, noscript, nav, header, footer, h1').remove();
          const rootText = extractReadableText($, $rootClone);
          if (readingLength(rootText) >= 20 && rootText.length <= 1200) {
            const rootTag = getElementTag(rootEl);
            usedNames.add('description');
            fields.push({
              name: 'description',
              description: 'Compact profile or page summary',
              strategy: 'css',
              selector: rootTag === 'main' || rootTag === 'article' ? rootTag : 'body',
              fallbackSelectors: ['main', 'article'],
              valueType: 'text',
              required: false,
              fingerprint: {
                valueType: 'text',
                lengthMin: 20,
                lengthMax: 1500,
                lengthAvg: rootText.length,
                semanticTokens: ['description', 'bio', 'summary', 'profile'],
                preferredTags: [rootTag],
                attributeHints: [],
                structuralDepth: 1,
                sampleValues: [rootText.slice(0, 160)],
              },
            });
          }
        }
      }
      }
    }
  }

  if (!usedNames.has('role')) {
    const titleVal = fields
      .find((f) => f.name === 'title')
      ?.fingerprint.sampleValues[0]
      ?.toLowerCase()
      .trim();
    const roleEl = $root
      .find(
        '[itemprop="jobTitle"], [class*="job-title" i], [class*="field-title" i], [class*="person-title" i], [class*="member-role" i], [class*="profile-role" i]',
      )
      .toArray()
      .find((el) => {
        if (isInsideSkippedLandmark($, el)) return false;
        if ($(el).find('h1').length > 0) return false;
        const txt = extractReadableText($, $(el));
        return readingLength(txt) >= 3 && txt.length <= 100 && txt.toLowerCase() !== titleVal;
      });
    if (roleEl) {
      const txt = extractReadableText($, $(roleEl));
      const sel = buildCleanSelector($, roleEl);
      usedNames.add('role');
      fields.push({
        name: 'role',
        description: 'Person role or title',
        strategy: 'css',
        selector: sel,
        fallbackSelectors: buildFallbackSelectors($, roleEl, sel),
        valueType: 'text',
        required: false,
        fingerprint: buildSemanticFingerprint($, [roleEl], [txt], {
          fieldName: 'role',
          valueType: 'text',
        }),
      });
    }
  }

  if (!usedNames.has('email')) {
    const $mailto = $root
      .find('a[href^="mailto:"]')
      .filter((_, el) => !isInsideSkippedLandmark($, el))
      .first();
    if ($mailto.length > 0) {
      const rawHref = ($mailto.attr('href') ?? '').trim();
      const cleanEmail = rawHref.replace(/^mailto:/i, '').split('?')[0].trim();
      if (cleanEmail.includes('@')) {
        const rootTag = getElementTag(rootEl);
        const emailSel = `${rootTag === 'main' || rootTag === 'article' ? rootTag : 'main'} a[href^="mailto:"]`;
        const emailFallbacks = ['article a[href^="mailto:"]', 'main a[href^="mailto:"]', 'a[href^="mailto:"]'].filter(
          (s) => s !== emailSel,
        );
        usedNames.add('email');
        fields.push({
          name: 'email',
          description: 'Contact email address',
          strategy: 'attribute',
          selector: emailSel,
          attribute: 'href',
          fallbackSelectors: emailFallbacks,
          valueType: 'email',
          required: false,
          fingerprint: buildSemanticFingerprint($, [$mailto[0]], [cleanEmail], {
            attribute: 'href',
            fieldName: 'email',
            valueType: 'email',
          }),
        });
      }
    }
  }

  if (fields.length < 10) {
    $root.find('div').each((_, el) => {
      if (fields.length >= 10) return;
      if (isInsideSkippedLandmark($, el)) return;
      const children = $(el).children().toArray().filter((c): c is Element => c.type === 'tag');
      if (children.length !== 2) return;
      const rawLabel = extractReadableText($, $(children[0]));
      const rawValue = extractReadableText($, $(children[1]));
      if (!rawLabel.endsWith(':') || !rawValue || rawValue.length > 120) return;
      const normLabel = rawLabel.slice(0, -1).trim().toLowerCase();
      const mappedName = KNOWN_DETAIL_LABELS.get(normLabel);
      if (!mappedName || usedNames.has(mappedName)) return;
      usedNames.add(mappedName);
      const valEl = children[1];
      const sel = buildCleanSelector($, valEl);
      const valType = inferValueType([rawValue], { tagName: getElementTag(valEl), tokens: [mappedName] });
      fields.push({
        name: mappedName,
        description: `Page ${mappedName} field`,
        strategy: 'css',
        selector: sel,
        fallbackSelectors: buildFallbackSelectors($, valEl, sel),
        valueType: valType,
        required: false,
        fingerprint: buildSemanticFingerprint($, [valEl], [rawValue], {
          fieldName: mappedName,
          valueType: valType,
        }),
      });
    });
  }

  if (fields.length === 0) return undefined;

  return {
    id: `tool_${crypto.randomUUID().slice(0, 8)}`,
    name: toolName,
    description: 'Extract primary details from the page',
    kind: 'detail',
    method: 'GET',
    urlTemplate: url,
    params,
    fields,
  };
}
