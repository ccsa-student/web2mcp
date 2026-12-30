import type { CheerioAPI } from 'cheerio';
import type { AnyNode, Element } from 'domhandler';
import {
  buildCleanSelector,
  buildStableClassSelector,
  cssEscapeIdent,
  extractCssModuleParts,
  getElementClasses,
  getElementTag,
  isHashedClass,
  isUtilityClass,
  stripHashedSuffix,
} from '../healing/selectorUtils.js';
import {
  extractReadableText,
  inferEntityName,
  isBrittleSelector,
  isInsideSkippedLandmark,
  isSkippedChromeElement,
  PRICE_TEXT_RE,
  RICH_CARD_TOKEN_RE,
  STRUCTURAL_CONTAINER_TAGS,
} from './domTextUtils.js';

export interface CandidateGroup {
  containerSelector: string;
  containerFallbackSelectors: string[];
  elements: Element[];
  kind: 'table' | 'list';
  score: number;
  entityHint: string;
}

function isRichInteractiveCard($: CheerioAPI, el: Element): boolean {
  const tag = getElementTag(el);
  const role = (el.attribs?.role ?? '').toLowerCase();
  const isInteractive =
    tag === 'a' || tag === 'button' || role === 'listitem' || role === 'article';
  if (!isInteractive) return false;
  if ($(el).find('h1, h2, h3, h4, h5, p, img, time, article').length > 0) return true;
  if (RICH_CARD_TOKEN_RE.test(el.attribs?.class ?? '') && $(el).children().length > 0) return true;
  if (tag === 'a') {
    const href = (el.attribs?.href ?? '').trim();
    if (href && !href.startsWith('#') && !href.startsWith('javascript:')) {
      const totalLen = extractReadableText($, $(el)).length;
      if (totalLen >= 10 && totalLen <= 400) {
        const leafTextEls = $(el)
          .find('div, span, p, time')
          .toArray()
          .filter(
            (d) =>
              $(d).find('div, span, p, time').length === 0 &&
              extractReadableText($, $(d)).length >= 2,
          );
        if (leafTextEls.length >= 2) return true;
      }
    }
  }
  return false;
}

function hasNestedRepeatingRichChildren($: CheerioAPI, rootEl: Element): boolean {
  const containers = [rootEl, ...$(rootEl).find('div, ul, ol, section').toArray()].slice(0, 12);
  for (const container of containers) {
    const children = $(container)
      .children()
      .toArray()
      .filter((c): c is Element => c.type === 'tag');
    if (children.length < 2) continue;
    const byTag = new Map<string, Element[]>();
    for (const child of children) {
      if (isSkippedChromeElement(child)) continue;
      const tag = getElementTag(child);
      if (tag === 'script' || tag === 'style' || tag === 'br' || tag === 'hr') continue;
      const list = byTag.get(tag) ?? [];
      list.push(child);
      byTag.set(tag, list);
    }
    for (const group of byTag.values()) {
      if (group.length < 2) continue;
      const richCount = group.filter((child) => {
        const $c = $(child);
        if ($c.find('h1, h2, h3, h4, h5').length > 0) return true;
        const hasLink = getElementTag(child) === 'a' || $c.find('a[href]').length > 0;
        const textLen = $c.text().replace(/\s+/g, ' ').trim().length;
        return hasLink && textLen >= 25;
      }).length;
      if (richCount >= 2) return true;
    }
  }
  return false;
}

function buildListParentSelectors(listEl: Element, itemTag: string): string[] {
  const listTag = getElementTag(listEl);
  const selectors: string[] = [];
  let curr: AnyNode | null = listEl.parent;
  let depth = 0;
  while (curr && depth < 6) {
    if (curr.type === 'tag') {
      const anc = curr as Element;
      const ancTag = getElementTag(anc);
      if (anc.attribs?.id && !isHashedClass(anc.attribs.id)) {
        selectors.push(`#${cssEscapeIdent(anc.attribs.id)} ${listTag} > ${itemTag}`);
      }
      const cleanCls = getElementClasses(anc).find(
        (c) => !isUtilityClass(c) && !isHashedClass(c),
      );
      if (cleanCls) {
        selectors.push(`.${cssEscapeIdent(cleanCls)} ${listTag} > ${itemTag}`);
      }
      if (ancTag === 'main' || ancTag === 'article') {
        selectors.push(`${ancTag} ${listTag} > ${itemTag}`);
      }
      depth++;
    }
    curr = curr.parent;
  }
  selectors.push(`${listTag} > ${itemTag}`);
  return selectors;
}

const DYNAMIC_INSTANCE_CLASS_RE =
  /^(?:(?:post|node|item|row|entry|article|card|views-row|page|comment|product|member|person|speaker|staff)[-_](?:\d+|odd|even|first|last)|(?:category|tag|format|status|type|topic|section)[-_][a-z0-9-]+)$/i;
const BEM_MODIFIER_CLASS_RE = /^[a-zA-Z][a-zA-Z0-9_-]*--[a-zA-Z0-9_-]+$/;

function getGroupKey(el: Element): string {
  const tag = getElementTag(el);
  const classes = getElementClasses(el)
    .filter((c) => !isUtilityClass(c) && !DYNAMIC_INSTANCE_CLASS_RE.test(c) && !BEM_MODIFIER_CLASS_RE.test(c))
    .map((c) => stripHashedSuffix(c) ?? '')
    .filter(Boolean)
    .sort()
    .slice(0, 2);
  const role = el.attribs?.role ?? '';
  const itemType = el.attribs?.itemtype ?? '';
  return `${tag}|${classes.join('.')}|${role}|${itemType}`;
}

export function buildGroupSelector($: CheerioAPI, elements: Element[]): {
  primary: string;
  fallbacks: string[];
} {
  const first = elements[0];
  const tag = getElementTag(first);
  const fallbacks: string[] = [];

  if (tag === 'tr') {
    const $table = $(first).closest('table');
    const tableNode = $table[0];
    const tableSelector =
      tableNode && tableNode.type === 'tag'
        ? buildCleanSelector($, tableNode as Element)
        : 'table';
    const inTbody = $(first).parent().prop('tagName')?.toLowerCase() === 'tbody';
    const firstClasses = getElementClasses(first).filter((c) => !isUtilityClass(c));
    const sharedCleanClasses = firstClasses.filter(
      (c) => !isHashedClass(c) && elements.every((el) => getElementClasses(el).includes(c)),
    );

    const trCandidates: string[] = [];
    if (sharedCleanClasses.length > 0) {
      const clsSel = `tr.${cssEscapeIdent(sharedCleanClasses[0])}`;
      trCandidates.push(clsSel);
      if (inTbody) {
        trCandidates.push(`${tableSelector} > tbody > ${clsSel}`);
      } else {
        trCandidates.push(`${tableSelector} > ${clsSel}`);
      }
    }
    if (inTbody) {
      trCandidates.push(`${tableSelector} > tbody > tr`);
      trCandidates.push(`${tableSelector} tbody tr`);
    } else {
      trCandidates.push(`${tableSelector} > tr`);
      trCandidates.push(`${tableSelector} tr`);
    }
    trCandidates.push('table > tbody > tr', 'tbody > tr', 'table tr');

    let best = trCandidates[0];
    let bestDiff = Number.POSITIVE_INFINITY;
    for (const cand of trCandidates) {
      try {
        const matched = $(cand).toArray();
        const coversAll = elements.every((el) => matched.includes(el));
        if (!coversAll) continue;
        const diff = Math.abs(matched.length - elements.length);
        if (diff < bestDiff) {
          bestDiff = diff;
          best = cand;
          if (diff === 0) break;
        }
      } catch {
        void 0;
      }
    }

    const hasDividerRows =
      elements.length >= 4 &&
      $(best).length > elements.length &&
      $(`${best}:has(a[href])`).length === elements.length;
    const trPrimary = hasDividerRows ? `${best}:has(a[href])` : best;

    for (const cand of trCandidates) {
      if (cand !== best && !fallbacks.includes(cand)) {
        fallbacks.push(cand);
      }
    }
    if (hasDividerRows && !fallbacks.includes(best)) {
      fallbacks.unshift(best);
    }

    return {
      primary: trPrimary,
      fallbacks: fallbacks.slice(0, 4),
    };
  }

  const allFirstClasses = getElementClasses(first);
  const firstClasses = allFirstClasses.filter((c) => !isUtilityClass(c));
  const sharedCleanClasses = firstClasses.filter(
    (c) =>
      !isHashedClass(c) &&
      elements.every((el) => getElementClasses(el).includes(c)),
  );
  const sharedUtilityClasses = allFirstClasses.filter(
    (c) =>
      isUtilityClass(c) &&
      !isHashedClass(c) &&
      elements.every((el) => getElementClasses(el).includes(c)),
  );

  const candidates: string[] = [];
  const utilityOnlyCandidates = new Set<string>();
  const addCandidate = (cand: string, isUtilityOnly = false) => {
    if (!cand || candidates.includes(cand)) return;
    candidates.push(cand);
    if (isUtilityOnly) {
      utilityOnlyCandidates.add(cand);
    }
  };

  for (const cls of sharedCleanClasses) {
    addCandidate(`.${cssEscapeIdent(cls)}`);
    addCandidate(`${tag}.${cssEscapeIdent(cls)}`);
  }

  for (const cls of firstClasses) {
    const moduleParts = extractCssModuleParts(cls);
    if (
      moduleParts &&
      elements.every((el) =>
        getElementClasses(el).some((other) => {
          const otherParts = extractCssModuleParts(other);
          return (
            otherParts?.prefix === moduleParts.prefix &&
            otherParts?.suffix === moduleParts.suffix
          );
        }),
      )
    ) {
      const matcher = `[class*="${moduleParts.prefix}"][class*="${moduleParts.suffix}"]`;
      addCandidate(`${tag}${matcher}`);
      addCandidate(matcher);
      continue;
    }
    const prefix = stripHashedSuffix(cls);
    if (
      prefix &&
      prefix.length >= 3 &&
      prefix !== cls &&
      elements.every((el) =>
        getElementClasses(el).some((other) => stripHashedSuffix(other) === prefix),
      )
    ) {
      addCandidate(`${tag}[class*="${prefix}"]`);
      addCandidate(`[class*="${prefix}"]`);
    }
  }

  if (
    first.attribs?.['data-testid'] &&
    elements.every((el) => el.attribs?.['data-testid'] === first.attribs['data-testid'])
  ) {
    addCandidate(`[data-testid="${first.attribs['data-testid']}"]`);
  }
  if (
    first.attribs?.itemtype &&
    elements.every((el) => el.attribs?.itemtype === first.attribs.itemtype)
  ) {
    addCandidate(`[itemtype="${first.attribs.itemtype}"]`);
  }

  if (first.parent && first.parent.type === 'tag') {
    const parentEl = first.parent as Element;
    const parentTag = getElementTag(parentEl);
    if (tag === 'li' && (parentTag === 'ol' || parentTag === 'ul')) {
      const parentHasId = Boolean(parentEl.attribs?.id && !isHashedClass(parentEl.attribs.id));
      const parentHasCleanClass = getElementClasses(parentEl).some(
        (c) => !isUtilityClass(c) && !isHashedClass(c),
      );
      if (parentHasId || parentHasCleanClass) {
        const parentSel = buildCleanSelector($, parentEl);
        if (parentSel && !isBrittleSelector(parentSel)) {
          addCandidate(`${parentSel} > ${tag}`);
        }
      }
      for (const listSel of buildListParentSelectors(parentEl, tag)) {
        addCandidate(listSel);
      }
    } else {
      const parentStable = buildStableClassSelector(parentEl);
      if (parentStable) {
        addCandidate(`${parentTag}${parentStable} > ${tag}`);
      }
      for (const attrName of [
        'data-testid',
        'data-framer-name',
        'data-section',
        'data-component',
        'data-group',
      ]) {
        const attrVal = parentEl.attribs?.[attrName]?.trim();
        if (
          attrVal &&
          attrVal.length >= 2 &&
          attrVal.length <= 40 &&
          !isHashedClass(attrVal) &&
          !attrVal.includes('"')
        ) {
          addCandidate(`${parentTag}[${attrName}="${attrVal}"] > ${tag}`);
          break;
        }
      }
      const parentSel = buildCleanSelector($, parentEl);
      if (parentSel) {
        addCandidate(`${parentSel} > ${tag}`);
      }
      const parentCleanClasses = getElementClasses(parentEl).filter(
        (c) => !isUtilityClass(c) && !isHashedClass(c),
      );
      const parentUtilityClasses = getElementClasses(parentEl).filter(
        (c) => isUtilityClass(c) && !isHashedClass(c),
      );
      if (parentCleanClasses.length > 0 && sharedUtilityClasses.length > 0) {
        addCandidate(
          `${parentTag}.${cssEscapeIdent(parentCleanClasses[0])} > ${tag}.${cssEscapeIdent(sharedUtilityClasses[0])}`,
          true,
        );
      }
      if (parentUtilityClasses.length > 0 && sharedUtilityClasses.length > 0) {
        addCandidate(
          `${parentTag}.${cssEscapeIdent(parentUtilityClasses[0])} > ${tag}.${cssEscapeIdent(sharedUtilityClasses[0])}`,
          true,
        );
      }
      if (parentUtilityClasses.length > 0) {
        addCandidate(`${parentTag}.${cssEscapeIdent(parentUtilityClasses[0])} > ${tag}`, true);
      }
    }
  }

  for (const cls of sharedUtilityClasses) {
    addCandidate(`${tag}.${cssEscapeIdent(cls)}`, true);
    addCandidate(`.${cssEscapeIdent(cls)}`, true);
  }

  addCandidate(tag);

  const isBareGeneric = (sel: string) => sel === 'div' || sel === 'span';

  let best = candidates[0];
  let bestScore = Number.POSITIVE_INFINITY;
  for (const cand of candidates) {
    try {
      const matched = $(cand).toArray();
      const coversAll = elements.every((el) => matched.includes(el));
      if (!coversAll) continue;
      const diff = Math.abs(matched.length - elements.length);
      const brittlePenalty = isBrittleSelector(cand) ? 500 : 0;
      const barePenalty = isBareGeneric(cand) ? 2000 : 0;
      const utilityPenalty = utilityOnlyCandidates.has(cand) ? 5 : 0;
      const score = diff * 10 + brittlePenalty + barePenalty + utilityPenalty;
      if (score < bestScore) {
        bestScore = score;
        best = cand;
      }
      if (
        diff === 0 &&
        !isBrittleSelector(cand) &&
        !isBareGeneric(cand) &&
        !fallbacks.includes(cand)
      ) {
        fallbacks.push(cand);
      }
    } catch {
      void 0;
    }
  }

  const hasNonCardSiblings =
    elements.length >= 4 &&
    !best.includes(':has(') &&
    $(best).length > elements.length &&
    $(`${best}:has(a[href])`).length === elements.length;
  const finalPrimary = hasNonCardSiblings ? `${best}:has(a[href])` : best;

  for (const cand of candidates) {
    if (cand !== best && !isBareGeneric(cand) && !fallbacks.includes(cand)) {
      fallbacks.push(cand);
    }
  }
  if (hasNonCardSiblings && !fallbacks.includes(best)) {
    fallbacks.unshift(best);
  }

  return {
    primary: finalPrimary,
    fallbacks: fallbacks.filter((f) => f !== finalPrimary).slice(0, 4),
  };
}

export function detectRepeatingCollections($: CheerioAPI, url: string): CandidateGroup[] {
  const groups: CandidateGroup[] = [];

  $('table').each((_, tableEl) => {
    if (isInsideSkippedLandmark($, tableEl)) return;
    const $table = $(tableEl);
    const tbodyList = $table.children('tbody').toArray();
    const rowParents: Array<{ parentKey: string; rows: Element[] }> =
      tbodyList.length > 0
        ? tbodyList.map((tb, idx) => ({
            parentKey: `tbody:${idx}`,
            rows: $(tb).children('tr').toArray(),
          }))
        : [{ parentKey: 'table', rows: $table.children('tr').toArray() }];

    const hasTableHeaders =
      $table.children('thead').find('th').length >= 2 ||
      $table.children('tbody').children('tr').first().children('th').length >= 2;

    const rowBuckets = new Map<string, { rows: Element[]; tdCount: number }>();

    for (const { parentKey, rows } of rowParents) {
      if (rows.length < 2) continue;
      for (const tr of rows) {
        const $directCells = $(tr).children('td');
        if ($directCells.length < 2) continue;
        if ($directCells.find('table').length > 0) continue;
        const nonEmptyTdCount = $directCells
          .toArray()
          .filter((td) => {
            const txt = $(td).text().replace(/\s+/g, ' ').trim();
            return txt.length > 0 || $(td).find('img, a[href], input, button').length > 0;
          }).length;
        if (nonEmptyTdCount < 2) continue;
        const rowText = $(tr).text().replace(/\s+/g, ' ').trim();
        if (rowText.length < 4) continue;

        const key = `${parentKey}|cols:${nonEmptyTdCount}`;
        const existing = rowBuckets.get(key) ?? { rows: [], tdCount: nonEmptyTdCount };
        existing.rows.push(tr);
        rowBuckets.set(key, existing);
      }
    }

    for (const { rows: bucketRows, tdCount } of rowBuckets.values()) {
      if (bucketRows.length < 2) continue;
      const avgCells =
        bucketRows.reduce((sum, tr) => sum + $(tr).children('td').length, 0) / bucketRows.length;
      if (avgCells < 2 || tdCount < 2) continue;

      const avgTextLen =
        bucketRows.reduce((sum, tr) => sum + $(tr).text().replace(/\s+/g, ' ').trim().length, 0) /
        bucketRows.length;
      if (avgTextLen < 12) continue;

      const { primary, fallbacks } = buildGroupSelector($, bucketRows);
      const hasSharedSemanticRowClass = getElementClasses(bucketRows[0]).some(
        (c) =>
          !isUtilityClass(c) &&
          !isHashedClass(c) &&
          bucketRows.every((el) => getElementClasses(el).includes(c)),
      );
      const score =
        Math.min(bucketRows.length, 30) * 4 +
        Math.min(avgCells, 8) * 6 +
        (hasTableHeaders ? 18 : 0) +
        (hasSharedSemanticRowClass ? 14 : 0);

      groups.push({
        containerSelector: primary,
        containerFallbackSelectors: fallbacks,
        elements: bucketRows,
        kind: 'table',
        score,
        entityHint: inferEntityName([tableEl, ...bucketRows], url),
      });
    }
  });

  $('dl').each((_, dlEl) => {
    if (isInsideSkippedLandmark($, dlEl)) return;
    const dds = $(dlEl)
      .children('dd')
      .toArray()
      .filter((c): c is Element => {
        if (c.type !== 'tag') return false;
        const text = $(c).text().replace(/\s+/g, ' ').trim();
        return text.length >= 12;
      });
    if (dds.length < 2) return;

    const first = dds[0];
    const subElCount = $(first)
      .find('div, p, span, a, strong, em, time, code, li')
      .length;
    const avgTextLen =
      dds.reduce((sum, el) => sum + $(el).text().replace(/\s+/g, ' ').trim().length, 0) /
      dds.length;
    if (subElCount < 1 && avgTextLen < 25) return;

    const dlSel = buildCleanSelector($, dlEl);
    const primary = dlSel && !isBrittleSelector(dlSel) ? `${dlSel} > dd` : 'dl > dd';
    const fallbacks = ['dl > dd', 'dl dd'].filter((sel) => sel !== primary);

    const hasLinks =
      dds.filter((dd) => $(dd).find('a[href]').length > 0).length / dds.length >= 0.5;
    const hasRichMeta =
      $(first).find('.list-title, .meta, [class*="title"], [class*="author"], h1, h2, h3, h4')
        .length > 0;
    const hasDtSiblings = $(dlEl).children('dt').length >= dds.length * 0.8;
    const score =
      Math.min(dds.length, 30) * 3.5 +
      Math.min(subElCount, 12) * 5 +
      (avgTextLen >= 25 && avgTextLen <= 1500 ? 15 : 0) +
      (hasLinks ? 10 : 0) +
      (hasRichMeta ? 18 : 0) +
      (hasDtSiblings ? 8 : 0);

    groups.push({
      containerSelector: primary,
      containerFallbackSelectors: fallbacks,
      elements: dds,
      kind: 'list',
      score,
      entityHint: inferEntityName([dlEl, ...dds], url),
    });
  });

  $('body, main, section, div, ul, ol').each((_, parentEl) => {
    if (isInsideSkippedLandmark($, parentEl)) return;
    const children = $(parentEl)
      .children()
      .toArray()
      .filter(
        (c): c is Element =>
          c.type === 'tag' &&
          (STRUCTURAL_CONTAINER_TAGS.has(getElementTag(c)) ||
            getElementTag(c).includes('-') ||
            isRichInteractiveCard($, c)),
      );
    if (children.length < 2) return;

    const buckets = new Map<string, Element[]>();
    for (const child of children) {
      const tag = getElementTag(child);
      if (tag === 'tr') continue;
      if (isSkippedChromeElement(child)) continue;
      const text = $(child).text().replace(/\s+/g, ' ').trim();
      if (text.length < 8) continue;
      const key = getGroupKey(child);
      const list = buckets.get(key) ?? [];
      list.push(child);
      buckets.set(key, list);
    }

    for (const rawElems of buckets.values()) {
      if (rawElems.length < 2) continue;

      let elems = rawElems;
      let probeElems = rawElems;
      for (let unwrapDepth = 0; unwrapDepth < 2; unwrapDepth++) {
        const head = probeElems[0];
        if (getElementTag(head) !== 'div') break;
        const hasSharedClean = getElementClasses(head).some(
          (c) =>
            !isUtilityClass(c) &&
            !isHashedClass(c) &&
            probeElems.every((el) => getElementClasses(el).includes(c)),
        );
        if (hasSharedClean) break;
        const singleChildren: Element[] = [];
        let canUnwrap = true;
        for (const el of probeElems) {
          const elChildren = $(el).children().toArray();
          if (elChildren.length !== 1 || elChildren[0].type !== 'tag') {
            canUnwrap = false;
            break;
          }
          const onlyChild = elChildren[0] as Element;
          if (
            !STRUCTURAL_CONTAINER_TAGS.has(getElementTag(onlyChild)) ||
            isSkippedChromeElement(onlyChild)
          ) {
            canUnwrap = false;
            break;
          }
          singleChildren.push(onlyChild);
        }
        if (!canUnwrap) break;
        const childTag = getElementTag(singleChildren[0]);
        if (!singleChildren.every((c) => getElementTag(c) === childTag)) break;
        probeElems = singleChildren;
        const childSharedClean = getElementClasses(singleChildren[0]).some(
          (c) =>
            !isUtilityClass(c) &&
            !isHashedClass(c) &&
            singleChildren.every((el) => getElementClasses(el).includes(c)),
        );
        if (childSharedClean) {
          elems = singleChildren;
          break;
        }
      }

      const first = elems[0];
      const firstTag = getElementTag(first);
      const subElCount = $(first)
        .find('h1, h2, h3, h4, h5, p, span, a, img, time, strong, small, dd, li')
        .length;
      const hasHeading = $(first).find('h1, h2, h3, h4, h5').length > 0;
      const avgTextLen =
        elems.reduce((sum, el) => sum + $(el).text().replace(/\s+/g, ' ').trim().length, 0) /
        elems.length;

      const allJustLinks = elems.every((el) => {
        const childrenCount = $(el).children().length;
        const hasSingleLink = $(el).children('a').length === 1 && childrenCount === 1;
        return hasSingleLink && $(el).text().trim().length < 35;
      });
      if (allJustLinks) continue;
      if (subElCount < 1 && avgTextLen < 25) continue;

      const firstCls = first.attribs?.class ?? '';
      const hasRichClass = RICH_CARD_TOKEN_RE.test(firstCls);
      const hasPrice = elems.some((el) => PRICE_TEXT_RE.test($(el).text()));
      const hasImage = elems.some((el) => $(el).find('img[src]').length > 0);
      const hasDescription = elems.some((el) => $(el).find('p').length > 0);

      const totalText = elems.reduce(
        (sum, el) => sum + $(el).text().replace(/\s+/g, ' ').trim().length,
        0,
      );
      const linkText = elems.reduce(
        (sum, el) =>
          sum +
          $(el)
            .find('a')
            .toArray()
            .reduce((ls, a) => ls + $(a).text().replace(/\s+/g, ' ').trim().length, 0),
        0,
      );
      const isNavHeavy =
        totalText > 0 &&
        linkText / totalText >= 0.85 &&
        !hasPrice &&
        !hasImage &&
        !hasDescription &&
        !hasHeading &&
        !hasRichClass;

      const textLens = elems.map((el) => $(el).text().replace(/\s+/g, ' ').trim().length);
      const maxTextLen = Math.max(...textLens);
      const minTextLen = Math.min(...textLens);

      const isCollectionWrapperClass =
        /(?:post|article|card|product|item|news|story)[-_](?:list|grid|feed|group|container|wrap(?:per)?|section|row)(?:$|[-_\s])/i.test(
          firstCls,
        );
      const wrapsNestedCardGrid =
        (!hasRichClass || isCollectionWrapperClass) &&
        (firstTag === 'div' || firstTag === 'section') &&
        elems.length <= 12 &&
        elems.some(
          (el) =>
            $(el).find(
              '.thumbnail, .card, article, .product, [class*="card" i], [class*="product" i]',
            ).length >= 3 ||
            $(el).find('h2, h3, h4').length >= 4 ||
            (elems.length <= 8 && $(el).find('ul > li, ol > li').length >= 4) ||
            hasNestedRepeatingRichChildren($, el),
        );
      const isGiantLayoutWrapper =
        (firstTag === 'div' || firstTag === 'section') &&
        elems.length <= 8 &&
        (avgTextLen > 1500 || maxTextLen > 3000 || (maxTextLen > 2000 && minTextLen < 120));
      const inRichProseBlock =
        (firstTag === 'li' || firstTag === 'p') &&
        $(first).closest('.rich-text, .prose, .entry-content, .article-body, .post-body').length > 0 &&
        !hasImage &&
        !hasHeading &&
        elems.every((el) => $(el).find('a[href]').length === 0);
      if (inRichProseBlock) continue;
      const hasCardLinks =
        elems.filter((el) => {
          const href = getElementTag(el) === 'a' ? el.attribs?.href : $(el).find('a[href]').first().attr('href');
          return Boolean(href && !href.startsWith('#') && !href.startsWith('javascript:'));
        }).length /
          elems.length >=
        0.7;

      const { primary, fallbacks } = buildGroupSelector($, elems);
      const score =
        Math.min(elems.length, 30) * 3.5 +
        Math.min(subElCount, 12) * 5 +
        (hasHeading ? 15 : 0) +
        (avgTextLen >= 25 && avgTextLen <= 1200 ? 12 : 0) +
        (firstTag === 'article' ? 10 : 0) +
        (hasRichClass ? 18 : 0) +
        (hasPrice ? 16 : 0) +
        (hasImage ? 10 : 0) +
        (hasDescription ? 8 : 0) +
        (hasCardLinks ? 12 : 0) -
        (isNavHeavy ? 45 : 0) -
        (wrapsNestedCardGrid ? 80 : 0) -
        (isGiantLayoutWrapper ? 60 : 0) -
        (inRichProseBlock ? 100 : 0);

      groups.push({
        containerSelector: primary,
        containerFallbackSelectors: fallbacks,
        elements: elems,
        kind: 'list',
        score,
        entityHint: inferEntityName(elems, url),
      });
    }
  });

  $('svg').each((_, svgEl) => {
    if (isInsideSkippedLandmark($, svgEl)) return;
    const links = $(svgEl)
      .find('a')
      .toArray()
      .filter((el): el is Element => {
        if (el.type !== 'tag') return false;
        const href = (el.attribs?.href ?? el.attribs?.['xlink:href'] ?? '').trim();
        if (!href || href.startsWith('#') || href.startsWith('javascript:')) return false;
        return extractReadableText($, $(el)).length >= 2;
      });
    if (links.length < 5) return;

    const uniqueLabels = new Set(
      links.map((el) => extractReadableText($, $(el)).toLowerCase()),
    );
    if (uniqueLabels.size < 5) return;

    let primary = 'svg a[href]';
    const fallbacks: string[] = ['svg a'];
    const parentEl = svgEl.parent?.type === 'tag' ? (svgEl.parent as Element) : undefined;
    if (parentEl?.attribs?.id && !isHashedClass(parentEl.attribs.id)) {
      const scoped = `#${cssEscapeIdent(parentEl.attribs.id)} svg a[href]`;
      if ($(scoped).length === links.length) {
        primary = scoped;
        fallbacks.unshift('svg a[href]');
      }
    } else if (svgEl.attribs?.id && !isHashedClass(svgEl.attribs.id)) {
      const scoped = `svg#${cssEscapeIdent(svgEl.attribs.id)} a[href]`;
      if ($(scoped).length === links.length) {
        primary = scoped;
        fallbacks.unshift('svg a[href]');
      }
    }

    const score = Math.min(links.length, 30) * 3 + 28;
    groups.push({
      containerSelector: primary,
      containerFallbackSelectors: fallbacks,
      elements: links,
      kind: 'list',
      score,
      entityHint: inferEntityName([svgEl, ...links.slice(0, 12)], url),
    });
  });

  const specificStrongGroups = groups.filter(
    (g) =>
      g.elements.length >= 8 &&
      g.score >= 120 &&
      g.containerSelector !== 'article' &&
      g.containerSelector !== 'main article',
  );
  const hasStrongSpecificGroup = specificStrongGroups.length > 0;
  const maxSpecificArticleGroupLen = specificStrongGroups.reduce(
    (max, g) => Math.max(max, g.elements.length),
    0,
  );
  const allArticles = $('article')
    .toArray()
    .filter((el): el is Element => el.type === 'tag' && !isInsideSkippedLandmark($, el));
  if (
    allArticles.length >= 4 &&
    (!hasStrongSpecificGroup || allArticles.length >= maxSpecificArticleGroupLen * 1.5)
  ) {
    const richArticles = allArticles.filter(
      (el) => $(el).find('a[href]').length > 0 && extractReadableText($, $(el)).length >= 12,
    );
    if (richArticles.length >= 4 && richArticles.length >= allArticles.length * 0.85) {
      const sharedArticleClasses = getElementClasses(richArticles[0]).filter(
        (c) =>
          !isUtilityClass(c) &&
          !isHashedClass(c) &&
          !DYNAMIC_INSTANCE_CLASS_RE.test(c) &&
          !BEM_MODIFIER_CLASS_RE.test(c) &&
          richArticles.every((el) => getElementClasses(el).includes(c)),
      );
      const sharedCls =
        sharedArticleClasses.find((c) => c !== 'card') ?? sharedArticleClasses[0];
      const baseSel =
        $('main article').length >= richArticles.length * 0.8 ? 'main article' : 'article';
      const sel = sharedCls ? `article.${cssEscapeIdent(sharedCls)}` : baseSel;
      const hasImages = richArticles.some((el) => $(el).find('img[src]').length > 0);
      const hasHeadings = richArticles.some((el) => $(el).find('h1, h2, h3, h4').length > 0);
      const score =
        Math.min(richArticles.length, 30) * 3.5 +
        30 +
        (hasImages ? 12 : 0) +
        (hasHeadings ? 15 : 0) +
        (sharedCls ? 18 : 0);
      groups.push({
        containerSelector: sel,
        containerFallbackSelectors: ['main article', 'article'].filter((s) => s !== sel),
        elements: richArticles,
        kind: 'list',
        score,
        entityHint: inferEntityName(richArticles, url),
      });
    }
  }

  const allDomNodes = $('*');
  if (allDomNodes.length <= 12000) {
    const customTagBuckets = new Map<string, Element[]>();
    $('main *, body *').each((_, el) => {
      if (el.type !== 'tag') return;
      const tag = getElementTag(el);
      if (!tag.includes('-')) return;
      if (/(?:header|footer|nav|menu|modal|dialog|icon|button|cta|search|form|newsletter|video|player|controls|portal|viewport|tooltip|toast|spinner|loader|svg)/i.test(tag)) {
        return;
      }
      if (isInsideSkippedLandmark($, el)) return;
      if (!$(el).find('a[href]').length && !$(el).find('h2, h3, h4').length) return;
      const list = customTagBuckets.get(tag) ?? [];
      list.push(el);
      customTagBuckets.set(tag, list);
    });
    for (const [tag, elems] of customTagBuckets.entries()) {
      if (elems.length < 4) continue;
      const withLinks = elems.filter((el) => $(el).find('a[href]').length > 0).length;
      if (withLinks < elems.length * 0.6) continue;
      const avgLen =
        elems.reduce((sum, el) => sum + extractReadableText($, $(el)).length, 0) / elems.length;
      if (avgLen < 12 || avgLen > 1200) continue;
      const score = Math.min(elems.length, 30) * 3.5 + 36;
      groups.push({
        containerSelector: tag,
        containerFallbackSelectors: [`main ${tag}`],
        elements: elems,
        kind: 'list',
        score,
        entityHint: inferEntityName(elems, url),
      });
    }
  }

  const anchorTileBuckets = new Map<string, Element[]>();
  $('main a[href]').each((_, el) => {
    if (el.type !== 'tag' || isInsideSkippedLandmark($, el)) return;
    const href = (el.attribs?.href ?? '').trim();
    if (!href || href.startsWith('#') || href.startsWith('javascript:')) return;
    if ($(el).find('img, h2, h3, h4, time').length === 0) return;
    if (extractReadableText($, $(el)).length < 12) return;
    const semanticCls = getElementClasses(el).find(
      (c) => !isUtilityClass(c) && !isHashedClass(c) && /(?:tile|card|story|post|article|item|news)/i.test(c),
    );
    if (!semanticCls) return;
    const list = anchorTileBuckets.get(semanticCls) ?? [];
    list.push(el);
    anchorTileBuckets.set(semanticCls, list);
  });
  for (const [cls, elems] of anchorTileBuckets.entries()) {
    if (elems.length < 4) continue;
    const sel = `main a.${cssEscapeIdent(cls)}`;
    const hasImages = elems.some((el) => $(el).find('img').length > 0);
    const hasDates = elems.some((el) => $(el).find('time, [class*="date" i]').length > 0);
    const score =
      Math.min(elems.length, 30) * 4.5 +
      32 +
      (hasImages ? 12 : 0) +
      (hasDates ? 10 : 0);
    groups.push({
      containerSelector: sel,
      containerFallbackSelectors: [`a.${cssEscapeIdent(cls)}`],
      elements: elems,
      kind: 'list',
      score,
      entityHint: inferEntityName(elems, url),
    });
  }

  $('main, body, div, section').each((_, parentEl) => {
    if (isInsideSkippedLandmark($, parentEl)) return;
    for (const hTag of ['h2', 'h3']) {
      const headings = $(parentEl)
        .children(hTag)
        .toArray()
        .filter(
          (el): el is Element =>
            el.type === 'tag' &&
            !isInsideSkippedLandmark($, el) &&
            $(el).find('a[href]').length > 0 &&
            extractReadableText($, $(el)).length >= 6,
        );
      if (headings.length < 4) continue;
      const sharedCls = getElementClasses(headings[0]).find(
        (c) => !isUtilityClass(c) && !isHashedClass(c) && headings.every((h) => getElementClasses(h).includes(c)),
      );
      const sel = sharedCls ? `${hTag}.${cssEscapeIdent(sharedCls)}` : `${getElementTag(parentEl)} > ${hTag}`;
      const score = Math.min(headings.length, 30) * 3.5 + 38;
      groups.push({
        containerSelector: sel,
        containerFallbackSelectors: [`${hTag}`],
        elements: headings,
        kind: 'list',
        score,
        entityHint: inferEntityName(headings, url),
      });
    }
  });

  const bySelector = new Map<string, CandidateGroup>();
  for (const g of groups) {
    const existing = bySelector.get(g.containerSelector);
    if (!existing || g.score > existing.score) {
      bySelector.set(g.containerSelector, g);
    }
  }

  return Array.from(bySelector.values()).sort((a, b) => b.score - a.score);
}
