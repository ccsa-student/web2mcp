import crypto from 'node:crypto';
import type { CheerioAPI } from 'cheerio';
import type { Element } from 'domhandler';
import type { FieldRecipe, ToolParam, ToolSpec, ValueType } from '../../shared/types.js';
import {
  buildCleanSelector,
  buildFallbackSelectors,
  cssEscapeIdent,
  extractElementTokens,
  getElementClasses,
  getElementTag,
} from '../healing/selectorUtils.js';
import {
  chooseFieldName,
  extractReadableText,
  isConstantFillerSeries,
  isInsideSkippedLandmark,
  isLeafOrTextElement,
  isRankValueSeries,
  pruneConstantFillerFields,
  RANK_VALUE_RE,
  TITLE_SYNONYM_TOKENS,
  toSnakeCase,
} from './domTextUtils.js';
import { buildSemanticFingerprint, inferValueType } from './fingerprint.js';
import {
  extractStructuredData,
  type ExtractedStructuredData,
} from './structuredExtractor.js';

export function extractTableFields($: CheerioAPI, rows: Element[]): FieldRecipe[] {
  const columns = extractColumnFields($, rows);
  const sample = rows.slice(0, 20);
  const found = (row: Element, field: FieldRecipe) => $(row).find(field.selector).first();
  const read = (field: FieldRecipe) =>
    sample
      .map((row) => (field.attribute ? found(row, field).attr(field.attribute) : found(row, field).text()) ?? '')
      .map((value) => value.replace(/\s+/g, ' ').trim());
  const shown = columns.map(read);
  const repeats = (part: string[]) =>
    shown.some((column) => part.filter((value, row) => value && value === column[row]).length >= part.filter(Boolean).length * 0.8);
  const hasLink = columns.some((column) => column.name === 'url');
  const parts = extractListFields($, rows).filter(
    (part) => !(hasLink && part.name === 'url') && !repeats(read(part)),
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
      let name = part.name;
      for (let n = 2; names.has(name); n++) name = `${part.name}_${n}`;
      names.add(name);
      return { ...part, name };
    }),
  ];
}

function extractColumnFields($: CheerioAPI, rows: Element[]): FieldRecipe[] {
  const firstRow = rows[0];
  const $table = $(firstRow).closest('table');
  const theadHeaders = $table
    .children('thead')
    .find('th')
    .toArray()
    .map((th) => $(th).text().replace(/\s+/g, ' ').trim());
  const firstRowHeaders =
    theadHeaders.length > 0
      ? theadHeaders
      : $table
          .children('tbody')
          .children('tr')
          .first()
          .children('th')
          .toArray()
          .map((th) => $(th).text().replace(/\s+/g, ' ').trim());

  const firstCells = $(firstRow).children('td').toArray();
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
  }

  const columns: TableColumnCandidate[] = [];

  for (let colIdx = 0; colIdx < firstCells.length; colIdx++) {
    const colSelector = `td:nth-child(${colIdx + 1})`;
    const cellElements: Element[] = [];
    const values: string[] = [];

    for (const row of rows) {
      const $cell = $(row).children('td').eq(colIdx);
      if ($cell.length > 0) {
        cellElements.push($cell[0]);
        const text = $cell.text().replace(/\s+/g, ' ').trim();
        if (text) values.push(text);
      }
    }

    if (values.length === 0) continue;
    const coverage = values.length / rows.length;
    if (coverage < 0.5) continue;

    const headerText = firstRowHeaders[colIdx] || undefined;
    const firstCell = cellElements[0];
    const tokens = extractElementTokens($, firstCell);
    const valueType = inferValueType(values, { tagName: 'td', tokens });
    const isRank = isRankValueSeries(values);
    const hasTitleToken = tokens.some((t) => TITLE_SYNONYM_TOKENS.has(t));

    const primaryLinkEls: Element[] = [];
    const primaryLinkVals: string[] = [];
    const primaryLinkTextLens: number[] = [];
    for (const row of rows) {
      const $rowLink = $(row).children('td').eq(colIdx).find('a[href]').first();
      if ($rowLink.length > 0) {
        const href = $rowLink.attr('href')?.trim();
        if (href && !href.startsWith('#') && !href.startsWith('javascript:')) {
          primaryLinkEls.push($rowLink[0]);
          primaryLinkVals.push(href);
          primaryLinkTextLens.push($rowLink.text().replace(/\s+/g, ' ').trim().length);
        }
      }
    }

    const avgLinkTextLen =
      primaryLinkTextLens.length > 0
        ? primaryLinkTextLens.reduce((s, n) => s + n, 0) / primaryLinkTextLens.length
        : 0;
    const avgTextLen = values.reduce((s, v) => s + v.length, 0) / values.length;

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
  const titlePool = titleTokenCols.length > 0 ? titleTokenCols : nonRankTextCols;
  let bestTitleScore = -1;
  for (const col of titlePool) {
    const cleanHeader = col.headerText ? toSnakeCase(col.headerText) : '';
    const hasNonTitleExplicitHeader =
      cleanHeader.length >= 2 && !TITLE_SYNONYM_TOKENS.has(cleanHeader);
    if (hasNonTitleExplicitHeader && titleTokenCols.length === 0) {
      continue;
    }
    const hasDescriptiveLink =
      col.primaryLinkVals.length / rows.length >= 0.6 && col.avgLinkTextLen >= 6;
    const score =
      (hasDescriptiveLink ? 1000 + col.avgLinkTextLen * 2 : 0) +
      col.avgTextLen +
      (col.hasTitleToken ? 50 : 0);
    if (score > bestTitleScore) {
      bestTitleScore = score;
      preferredTitleColIdx = col.colIdx;
    }
  }

  for (const col of columns) {
    const cleanHeader = col.headerText ? toSnakeCase(col.headerText) : '';
    let effectiveTokens = col.tokens;
    let implicitHint: string | undefined = col.headerText;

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

    const name = chooseFieldName(effectiveTokens, col.valueType, 'td', usedNames, implicitHint);
    let primarySel = buildCleanSelector($, col.firstCell, firstRow);
    try {
      if ($(firstRow).find(primarySel).first()[0] !== col.firstCell) {
        primarySel = col.colSelector;
      }
    } catch {
      primarySel = col.colSelector;
    }

    const rawFallbacks = buildFallbackSelectors($, col.firstCell, primarySel, firstRow);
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

    const isEligibleUrlCol =
      !col.isRank &&
      col.primaryLinkVals.length > 0 &&
      col.primaryLinkVals.length / rows.length >= 0.6 &&
      (preferredTitleColIdx === undefined ||
        col.colIdx === preferredTitleColIdx ||
        col.avgLinkTextLen >= 4);

    if (isEligibleUrlCol && !usedNames.has('url')) {
      usedNames.add('url');
      let linkSel = buildCleanSelector($, col.primaryLinkEls[0], firstRow);
      try {
        if ($(firstRow).find(linkSel).first()[0] !== col.primaryLinkEls[0]) {
          linkSel = `${col.colSelector} a[href]`;
        }
      } catch {
        linkSel = `${col.colSelector} a[href]`;
      }
      const linkFallbacks = buildFallbackSelectors($, col.primaryLinkEls[0], linkSel, firstRow).filter(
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
const PART_TAGS = new Set(
  'h1 h2 h3 h4 h5 a img time p span strong small div dd bdi li td'.split(' '),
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
  const every = Math.max(1, Math.floor(containers.length / SAMPLED_ITEMS));
  const sampled = containers.filter((_, at) => at % every === 0).slice(0, SAMPLED_ITEMS);
  const rootOf = new Map<Element, ItemRoot>();
  for (const from of sampled.flatMap(rootsOf)) {
    const parts = [...(from.reach ? [from.root] : []), ...($(from.root).find('*').toArray() as Element[])]
      .filter((el) => {
        const tag = getElementTag(el);
        return (PART_TAGS.has(tag) || tag.includes('-')) && (tag !== 'a' || el.attribs?.href) && (tag !== 'img' || el.attribs?.src);
      })
      .slice(0, MAX_ITEM_PARTS);
    for (const el of parts) rootOf.set(el, from);
  }
  const descendants = [...rootOf.keys()];
  const made = new Map<FieldRecipe, { el: Element; matchedEls: Element[]; values: string[]; tokens: string[]; tag: string }>();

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
      return [el, { priority, length: txt.length }];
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

  for (const el of descendants) {
    if (!isLeafOrTextElement($, el)) continue;

    const tag = getElementTag(el);
    const { root, reach } = rootOf.get(el) as ItemRoot;
    const ownSelector = el === root ? '' : buildCleanSelector($, el, root);
    if (!ownSelector && el !== root) continue;
    const narrow = plainest((reach + ownSelector).trim(), el);
    const isNew = !usedSelectors.has(`${narrow}|text`) && tag !== 'img';
    const isRare = isNew && el !== root && held(narrow) >= containers.length * 0.4 && held(narrow) < containers.length * 0.9;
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
    const selector = wider.find((wide) => held(wide) > held(narrow) && keepsChoice(wide)) ?? narrow;
    const fallbacksOf = () =>
      el === root ? [] : buildFallbackSelectors($, el, ownSelector, root).map((sel) => reach + sel);

    if (tag !== 'img' && fields.length < MAX_LIST_FIELDS) {
      const attr = tag === 'time' && el.attribs?.datetime ? 'datetime' : undefined;
      const selKey = `${selector}|${attr ?? 'text'}`;
      if (!usedSelectors.has(selKey)) {
        const matchedEls: Element[] = [];
        const values: string[] = [];
        for (const container of containers) {
          try {
            const $m = $(container).find(selector).first();
            if ($m.length > 0) {
              matchedEls.push($m[0]);
              const v = attr ? ($m.attr(attr) ?? '') : $m.text();
              const clean = v.replace(/\s+/g, ' ').trim();
              if (clean) values.push(clean);
            }
          } catch {
            void 0;
          }
        }

        const valSig = values.slice(0, 3).join('||');
        const coverage = values.length / containers.length;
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
            const isConstantFiller =
              !attr && !describes && isConstantFillerSeries(values, valueType, containers.length);
            if (!isConstantFiller) {
              seenValueSignatures.add(valSig);
              usedSelectors.add(selKey);
              const isRank = !attr && isRankValueSeries(values);
              const tokens = isRank
                ? rawTokens.filter((t) => !TITLE_SYNONYM_TOKENS.has(t))
                : rawTokens;
              const explicitHint = isRank
                ? 'rank'
                : el.attribs?.itemprop ||
                  el.attribs?.['data-field'] ||
                  (tag === 'p' && valueType === 'text' && values.some((v) => v.length >= 40)
                    ? 'description'
                    : undefined);
              const name = chooseFieldName(tokens, valueType, tag, usedNames, explicitHint);
              const fallbacks = fallbacksOf();

              fields.push({
                name,
                description: `Extracted ${name} (${valueType})`,
                strategy: attr ? 'attribute' : 'css',
                selector,
                ...(attr ? { attribute: attr } : {}),
                fallbackSelectors: fallbacks,
                valueType,
                required: coverage >= 0.85 && fields.length < 5,
                fingerprint: buildSemanticFingerprint($, matchedEls, values, {
                  rootEl: firstContainer,
                  attribute: attr,
                  fieldName: name,
                  valueType,
                }),
              });
              if (!attr) made.set(fields[fields.length - 1], { el, matchedEls, values, tokens, tag });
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
    const at = field.selector === ':scope' ? 0 : shownIn.indexOf(first(firstContainer, field.selector));
    return at < 0 ? shownIn.length : at;
  };
  const wraps = (field: FieldRecipe) => {
    const whole = first(firstContainer, field.selector);
    if (!made.has(field) || !whole || /^h[1-5]$/.test(getElementTag(whole))) return false;
    const inside = fields.filter((other) => other !== field && made.has(other) && $.contains(whole, first(firstContainer, other.selector)));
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
  const spread = (field: FieldRecipe) => {
    const { values } = made.get(field)!;
    return { held: values.length / containers.length, distinct: new Set(values).size / values.length };
  };
  const named = fields.find((f) => f.name === 'title' && made.has(f));
  const isWeak =
    named !== undefined &&
    !/^h[1-5]$/.test(made.get(named)!.tag) &&
    containers.length >= 5 &&
    (spread(named).held < 0.85 || spread(named).distinct < 0.6);
  if (!fields.some((f) => f.name === 'title') || isWeak) {
    const fit = (field: FieldRecipe) => {
      const { el, values, tokens } = made.get(field)!;
      const length = values.reduce((sum, value) => sum + value.length, 0) / values.length;
      const link = $(el).closest('a[href]')[0] as Element | undefined;
      const isLinked = $(el).find('a[href]').length > 0 || (link !== undefined && !isContainer.has(link) && !holdsContainer(link));
      const isNamed = !tokens.includes('author') && TITLE_CLASS_RE.test(`${el.attribs?.class ?? ''} ${el.attribs?.itemprop ?? ''} ${el.attribs?.['data-qa'] ?? ''}`);
      return (isLinked ? 2 : 0) + (isNamed ? 2 : 0) + (length >= 3 && length <= 150 ? 1 : 0);
    };
    const best = fields
      .filter((f) => f !== named && made.has(f) && f.valueType === 'text' && spread(f).held >= 0.85 && spread(f).distinct >= 0.8)
      .sort((a, b) => fit(b) - fit(a) || spot(a) - spot(b))[0];
    if (best && fit(best) >= 2) {
      usedNames.delete(best.name);
      if (named) {
        const part = made.get(named)!;
        const rest = part.tokens.filter((token) => !TITLE_SYNONYM_TOKENS.has(token));
        rename(named, chooseFieldName(rest, named.valueType, part.tag, usedNames));
      }
      usedNames.add('title');
      rename(best, 'title');
    }
  }

  if (!usedNames.has('title') && fields.every((f) => f.valueType === 'url' || f.valueType === 'image')) {
    const matchedEls: Element[] = [];
    const values: string[] = [];
    for (const container of containers) {
      const text = extractReadableText($, $(container));
      if (text.length >= 2) {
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

  const title = fields.find((f) => f.name === 'title' && f.strategy === 'css' && f.selector !== ':scope');
  const current = fields.findIndex((f) => f.name === 'url');
  const heads = title && /^h[1-5]\b/.test(title.selector);
  const isSelfLink = current < 0 ? getElementTag(firstContainer) === 'a' : fields[current].selector === ':scope';
  const distinctLinks = (selector: string) => new Set(findItemLinks($, containers, selector)?.hrefs).size;
  const ownLinks = $(firstContainer)
    .find('a[href]')
    .toArray()
    .slice(0, 8)
    .map((a) => buildCleanSelector($, a, firstContainer))
    .filter((selector): selector is string => Boolean(selector));
  const mostDistinct = ['a[href]', ...ownLinks].sort((a, b) => distinctLinks(b) - distinctLinks(a))[0];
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

  const $root =
    $('main').first().length > 0
      ? $('main').first()
      : $('article').first().length > 0
        ? $('article').first()
        : $('body');
  const rootEl = $root[0];
  if (!rootEl) return undefined;

  const fields: FieldRecipe[] = [];
  const usedNames = new Set<string>();

  const $h1 = $root.find('h1').first();
  if ($h1.length > 0) {
    const text = $h1.text().replace(/\s+/g, ' ').trim();
    if (text) {
      usedNames.add('title');
      const sel = buildCleanSelector($, $h1[0]);
      fields.push({
        name: 'title',
        description: 'Page primary heading',
        strategy: 'css',
        selector: sel,
        fallbackSelectors: buildFallbackSelectors($, $h1[0], sel),
        valueType: 'text',
        required: true,
        fingerprint: buildSemanticFingerprint($, [$h1[0]], [text], {
          fieldName: 'title',
          valueType: 'text',
        }),
      });
    }
  } else {
    const $h2 = $root.find('h2').first();
    const h2Text = $h2.text().replace(/\s+/g, ' ').trim();
    if ($h2.length > 0 && h2Text.length >= 2) {
      usedNames.add('title');
      const sel = buildCleanSelector($, $h2[0]);
      fields.push({
        name: 'title',
        description: 'Page primary heading',
        strategy: 'css',
        selector: sel,
        fallbackSelectors: buildFallbackSelectors($, $h2[0], sel),
        valueType: 'text',
        required: true,
        fingerprint: buildSemanticFingerprint($, [$h2[0]], [h2Text], {
          fieldName: 'title',
          valueType: 'text',
        }),
      });
    } else if (structured.openGraph['og:title']) {
      const ogTitle = structured.openGraph['og:title'];
      usedNames.add('title');
      fields.push({
        name: 'title',
        description: 'Page primary heading',
        strategy: 'opengraph',
        selector: 'og:title',
        jsonPath: 'og:title',
        fallbackSelectors: [],
        valueType: 'text',
        required: true,
        fingerprint: {
          valueType: 'text',
          lengthMin: ogTitle.length,
          lengthMax: ogTitle.length,
          lengthAvg: ogTitle.length,
          semanticTokens: ['title', 'og:title'],
          preferredTags: ['meta'],
          attributeHints: ['content'],
          structuralDepth: 2,
          sampleValues: [ogTitle.slice(0, 120)],
        },
      });
    }
  }

  let dateCount = 0;
  const candidates = $root.find('[itemprop], [data-testid], p, time, span[class], div[class]').toArray();
  const rootTag = getElementTag(rootEl);
  for (const el of candidates) {
    if (fields.length >= 8) break;
    if (!isLeafOrTextElement($, el)) continue;
    if (isInsideSkippedLandmark($, el)) continue;
    if (
      $(el).closest('.references, .reflist, .navbox, .hatnote, .metadata, .infobox, .citation, table').length > 0
    ) {
      continue;
    }
    const text = $(el).text().replace(/\s+/g, ' ').trim();
    if (text.length < 3 || text.length > 2500) continue;

    const tag = getElementTag(el);
    const cls = el.attribs?.class ?? '';
    const tokens = extractElementTokens($, el);
    const valueType = inferValueType([text], { tagName: tag, tokens });
    if (valueType === 'date' && dateCount >= 1) continue;

    const isProseDiv =
      tag === 'div' &&
      (/prose|description|summary|about|bio/i.test(cls) ||
        (text.length >= 80 && text.length <= 2500));
    const isInteresting =
      valueType !== 'text' ||
      Boolean(el.attribs?.itemprop || el.attribs?.['data-testid']) ||
      ((tag === 'p' || isProseDiv) && text.length >= 50 && !usedNames.has('description'));
    if (!isInteresting) continue;

    const hint =
      (tag === 'p' || isProseDiv) && !usedNames.has('description')
        ? 'description'
        : el.attribs?.itemprop;
    const name = chooseFieldName(tokens, valueType, tag, usedNames, hint);
    let sel = buildCleanSelector($, el);
    if (tag === 'p' && sel.startsWith('#')) {
      sel = rootTag === 'main' || rootTag === 'article' ? `${rootTag} p` : 'p';
    }
    const fallbacks = buildFallbackSelectors($, el, sel).filter((fb) => !(tag === 'p' && fb.startsWith('#')));
    if (tag === 'p' && !fallbacks.includes('main p') && sel !== 'main p') {
      fallbacks.push('main p');
    }
    if (tag === 'p' && !fallbacks.includes('p') && sel !== 'p') {
      fallbacks.push('p');
    }
    if (valueType === 'date') dateCount++;
    fields.push({
      name,
      description: `Page ${name} field`,
      strategy: 'css',
      selector: sel,
      fallbackSelectors: fallbacks,
      valueType,
      required: fields.length < 2,
      fingerprint: buildSemanticFingerprint($, [el], [text], {
        fieldName: name,
        valueType,
      }),
    });
  }

  if (fields.length < 8) {
    $root.find('div').each((_, el) => {
      if (fields.length >= 8) return;
      if (isInsideSkippedLandmark($, el)) return;
      const children = $(el).children().toArray().filter((c): c is Element => c.type === 'tag');
      if (children.length !== 2) return;
      const rawLabel = $(children[0]).text().replace(/\s+/g, ' ').trim();
      const rawValue = $(children[1]).text().replace(/\s+/g, ' ').trim();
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
