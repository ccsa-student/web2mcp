import crypto from 'node:crypto';
import type { CheerioAPI } from 'cheerio';
import type { Element } from 'domhandler';
import type { FieldRecipe, ToolParam, ToolSpec, ValueType } from '../../shared/types.js';
import {
  buildCleanSelector,
  buildFallbackSelectors,
  extractElementTokens,
  getElementTag,
} from '../healing/selectorUtils.js';
import {
  chooseFieldName,
  DOMAIN_STATUS_TOKENS,
  extractReadableText,
  isBoilerplateHeadingText,
  isConstantFillerSeries,
  isInsideSkippedLandmark,
  isLeafOrTextElement,
  isRankValueSeries,
  KNOWN_FIELD_PATTERNS,
  pruneConstantFillerFields,
  RANK_VALUE_RE,
  TITLE_SYNONYM_TOKENS,
  toSnakeCase,
} from './domTextUtils.js';
import { buildSemanticFingerprint, inferValueType, matchesValueType } from './fingerprint.js';
import {
  extractStructuredData,
  type ExtractedStructuredData,
} from './structuredExtractor.js';

export function extractTableFields($: CheerioAPI, rows: Element[]): FieldRecipe[] {
  const firstRow =
    rows.find((row) => {
      const cells = $(row).children('td').toArray();
      const nonEmpty = cells.filter((c) => $(c).text().replace(/\s+/g, ' ').trim().length > 0);
      return nonEmpty.length >= 2 && $(row).find('a[href]').length > 0;
    }) ??
    rows.find((row) => {
      const cells = $(row).children('td').toArray();
      const nonEmpty = cells.filter((c) => $(c).text().replace(/\s+/g, ' ').trim().length > 0);
      return nonEmpty.length >= 2;
    }) ??
    rows[0];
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

export function extractListFields($: CheerioAPI, containers: Element[]): FieldRecipe[] {
  const firstContainer = containers[0];
  const usedNames = new Set<string>();
  const usedSelectors = new Set<string>();
  const seenValueSignatures = new Set<string>();
  const fields: FieldRecipe[] = [];

  const descendants = $(firstContainer)
    .find('h1, h2, h3, h4, h5, a[href], img[src], time, p, span, strong, small, div, dd')
    .toArray();

  descendants.sort((a, b) => {
    const priority = (el: Element) => {
      const t = getElementTag(el);
      const txt = $(el).text().replace(/\s+/g, ' ').trim();
      if (txt && RANK_VALUE_RE.test(txt)) return 6;
      if (['h1', 'h2', 'h3', 'h4'].includes(t)) return 0;
      if (el.attribs?.['data-testid'] || el.attribs?.itemprop) return 1;
      if (t === 'time' || t === 'img') return 2;
      if (t === 'p' || t === 'span' || t === 'strong') return 3;
      if (t === 'a') return 4;
      return 5;
    };
    const diff = priority(a) - priority(b);
    if (diff !== 0) return diff;
    const lenA = $(a).text().replace(/\s+/g, ' ').trim().length;
    const lenB = $(b).text().replace(/\s+/g, ' ').trim().length;
    return lenB - lenA;
  });

  for (const el of descendants) {
    if (fields.length >= 7) break;
    if (!isLeafOrTextElement($, el)) continue;

    const tag = getElementTag(el);
    let selector = buildCleanSelector($, el, firstContainer);
    if (!selector) continue;

    if (tag !== 'img') {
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
          const retryCandidates = buildFallbackSelectors($, el, selector, firstContainer);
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
            const rawTokens = extractElementTokens($, el);
            const valueType = inferValueType(values, {
              attribute: attr,
              tagName: tag,
              tokens: rawTokens,
            });
            const isExplicitTaxonomyClass =
              rawTokens.some((t) =>
                ['category', 'tag', 'topic', 'section', 'eyebrow', 'kicker', 'badge'].includes(t),
              ) &&
              !values.every((v) =>
                /^(?:read\s+more|learn\s+more|view\s+more|see\s+more|more|details|open)$/i.test(v),
              );
            const isConstantFiller =
              !attr &&
              !isExplicitTaxonomyClass &&
              isConstantFillerSeries(values, valueType, containers.length);
            const avgValLen =
              values.reduce((sum, v) => sum + v.length, 0) / Math.max(1, values.length);
            const isTinyNoise =
              !attr &&
              valueType === 'text' &&
              (avgValLen <= 3 || values.every((v) => /^[^a-zA-Z0-9]+$/.test(v)));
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
                return overlap / checkCount >= 0.7;
              });
            if (!isConstantFiller && !isTinyNoise && !isDuplicateOfExisting) {
              seenValueSignatures.add(valSig);
              usedSelectors.add(selKey);
              const isRank = !attr && isRankValueSeries(values);
              const tokens = isRank
                ? rawTokens.filter((t) => !TITLE_SYNONYM_TOKENS.has(t))
                : rawTokens;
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
                values.every((v) => v.split(/\s+/).length <= 4 && !/[.!?]/.test(v)) &&
                (uniqueLowerCount / values.length <= 0.75 ||
                  /eyebrow|kicker|subject|pill|badge|topic|cat|tag/i.test(el.attribs?.class ?? '') ||
                  (tag === 'a' && /\/(?:tag|tags|category|categories|topic|topics)\//i.test(el.attribs?.href ?? '')));
              const explicitHint = isRank
                ? 'rank'
                : el.attribs?.itemprop ||
                  el.attribs?.['data-field'] ||
                  (isShortTaxonomyLabel
                    ? 'category'
                    : !tokens.some((t) => TITLE_SYNONYM_TOKENS.has(t)) &&
                        (tag === 'p' || tag === 'div' || tag === 'span') &&
                        valueType === 'text' &&
                        !usedNames.has('description') &&
                        values.some((v) => v.length >= 35)
                      ? 'description'
                      : undefined);
              const name = chooseFieldName(tokens, valueType, tag, usedNames, explicitHint);
              const fallbacks = buildFallbackSelectors($, el, selector, firstContainer);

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
            fallbackSelectors: buildFallbackSelectors($, el, selector, firstContainer),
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

  if (!usedNames.has('title') && !usedNames.has('name')) {
    const candidateIdx = fields.findIndex(
      (f) =>
        f.valueType === 'text' &&
        /^field_\d+$/.test(f.name) &&
        f.fingerprint.lengthAvg >= 3 &&
        f.fingerprint.lengthAvg <= 160,
    );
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
          f.fingerprint.lengthAvg >= 3 &&
          f.fingerprint.lengthAvg <= 160,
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
            .filter((v) => v.length >= 4);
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

  if (!usedNames.has('title') && !usedNames.has('name') && fields.every((f) => f.valueType === 'url' || f.valueType === 'image')) {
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

  if (!usedNames.has('category') && (usedNames.has('title') || usedNames.has('name'))) {
    const promoIdx = fields.findIndex((f) => {
      if (!/^field_\d+$/.test(f.name) || f.valueType !== 'text') return false;
      const samples = f.fingerprint.sampleValues;
      if (samples.length < 3) return false;
      if (f.fingerprint.lengthAvg < 3 || f.fingerprint.lengthAvg > 28) return false;
      if (samples.some((v) => v.split(/\s+/).length > 4 || /[.!?]/.test(v))) return false;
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

  if (!usedNames.has('url')) {
    const candidateLinks = $(firstContainer).find('a[href]').toArray();
    const isTaxonomyLink = (a: Element) => {
      const href = (a.attribs?.href ?? '').trim();
      const rel = a.attribs?.rel ?? '';
      return (
        /(?:category|tag)/i.test(rel) ||
        /\/(?:tag|tags|category|categories|topic|topics)\//i.test(href)
      );
    };
    const hasNonTaxonomy = candidateLinks.some((a) => !isTaxonomyLink(a));
    const linkPool = hasNonTaxonomy
      ? candidateLinks.filter((a) => !isTaxonomyLink(a))
      : candidateLinks;
    const rankedLinks = linkPool
      .map((a) => {
        const href = (a.attribs?.href ?? '').trim();
        if (
          !href ||
          href.startsWith('#') ||
          href.startsWith('javascript:') ||
          /^(?:mailto|tel|sms):/i.test(href)
        ) {
          return null;
        }
        let score = 0;
        const rel = a.attribs?.rel ?? '';
        const cls = a.attribs?.class ?? '';
        if ($(a).find('h1, h2, h3, h4').length > 0 || $(a).closest('h1, h2, h3, h4').length > 0) {
          score += 100;
        }
        if (
          /(?:^|\s)bookmark(?:\s|$)/i.test(rel) ||
          $(a).closest('[class*="title" i], [class*="headline" i]').length > 0 ||
          /title|headline|permalink|card[-_]?link/i.test(cls)
        ) {
          score += 80;
        }
        if ($(a).find('img').length > 0) {
          score += 30;
        }
        const txt = extractReadableText($, $(a));
        if (txt.length >= 8 && txt.length <= 140) score += 20;
        if (
          /(?:category|tag)/i.test(rel) ||
          /\/(?:tag|tags|category|categories|topic|topics|author|authors)\//i.test(href)
        ) {
          score -= 80;
        }
        return { el: a, score };
      })
      .filter((x): x is { el: Element; score: number } => x !== null)
      .sort((a, b) => b.score - a.score);

    for (const { el } of rankedLinks) {
      const baseSel = buildCleanSelector($, el, firstContainer);
      const selector =
        baseSel === 'a' || baseSel === 'a[href]'
          ? 'a[href]:not([href^="mailto:"]):not([href^="tel:"])'
          : baseSel;
      if (!selector) continue;
      const matchedEls: Element[] = [];
      const values: string[] = [];
      for (const container of containers) {
        try {
          const $m = $(container).find(selector).first();
          const href = $m.attr('href')?.trim();
          if (
            href &&
            !href.startsWith('#') &&
            !href.startsWith('javascript:') &&
            !/^(?:mailto|tel|sms):/i.test(href)
          ) {
            matchedEls.push($m[0]);
            values.push(href);
          }
        } catch {
          void 0;
        }
      }
      if (values.length / containers.length >= 0.6) {
        usedNames.add('url');
        fields.push({
          name: 'url',
          description: 'Item link URL',
          strategy: 'attribute',
          selector,
          attribute: 'href',
          fallbackSelectors: buildFallbackSelectors($, el, selector, firstContainer),
          valueType: 'url',
          required: values.length / containers.length >= 0.9,
          transform: 'url',
          fingerprint: buildSemanticFingerprint($, matchedEls, values, {
            rootEl: firstContainer,
            attribute: 'href',
            fieldName: 'url',
            valueType: 'url',
          }),
        });
        break;
      }
    }
  }

  if (!usedNames.has('url')) {
    const matchedEls: Element[] = [];
    const values: string[] = [];
    for (const container of containers) {
      if (getElementTag(container) !== 'a') continue;
      const href = (container.attribs?.href ?? container.attribs?.['xlink:href'] ?? '').trim();
      if (
        href &&
        !href.startsWith('#') &&
        !href.startsWith('javascript:') &&
        !/^(?:mailto|tel|sms):/i.test(href)
      ) {
        matchedEls.push(container);
        values.push(href);
      }
    }
    if (values.length / containers.length >= 0.6) {
      usedNames.add('url');
      fields.push({
        name: 'url',
        description: 'Link to item detail page',
        strategy: 'attribute',
        selector: ':scope',
        attribute: 'href',
        fallbackSelectors: [],
        valueType: 'url',
        required: values.length / containers.length >= 0.9,
        transform: 'url',
        fingerprint: buildSemanticFingerprint($, matchedEls, values, {
          rootEl: firstContainer,
          attribute: 'href',
          fieldName: 'url',
          valueType: 'url',
        }),
      });
    }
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

  return fields;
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
        return t.length >= 2 && !isBoilerplateHeadingText(t);
      });
    const fallbackH1 =
      h1El ??
      $('h1')
        .toArray()
        .find((el) => {
          if (isInsideSkippedLandmark($, el)) return false;
          const t = extractReadableText($, $(el));
          return t.length >= 2 && !isBoilerplateHeadingText(t);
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
          return t.length >= 2 && !isBoilerplateHeadingText(t);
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
          .filter((_, el) => !isInsideSkippedLandmark($, el) && extractReadableText($, $(el)).length >= 4)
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
        return t.length >= 30;
      });
    const joinedPreviewRaw = proseParagraphs
      .map((el) => extractReadableText($, $(el)))
      .join('\n\n')
      .slice(0, 5000);
    if (proseParagraphs.length > 0 && joinedPreviewRaw.length >= 40) {
      const rootTag = getElementTag(rootEl);
      const bodySel =
        rootTag === 'article' ? 'article p' : rootTag === 'main' ? 'main p' : 'p';
      const joinedPreview = joinedPreviewRaw;
      if (joinedPreview.length >= 40) {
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
          return t.length >= 15 && t.length <= 1200;
        });
      const shortJoined = shortBlocks
        .map((el) => extractReadableText($, $(el)))
        .join('\n\n')
        .slice(0, 5000);
      if (shortBlocks.length >= 1 && shortJoined.length >= 40) {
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
          return t.length >= 40 && t.length <= 3500;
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
        if (ogDesc && ogDesc.length >= 20) {
          const key = structured.openGraph['og:description'] ? 'og:description' : 'description';
          usedNames.add('description');
          fields.push(makeMetaDetailField('description', key, ogDesc, 'text', false));
        } else {
          const $rootClone = $root.clone();
          $rootClone.find('style, script, noscript, nav, header, footer, h1').remove();
          const rootText = extractReadableText($, $rootClone);
          if (rootText.length >= 20 && rootText.length <= 1200) {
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
        return txt.length >= 3 && txt.length <= 100 && txt.toLowerCase() !== titleVal;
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
