import type { CheerioAPI } from 'cheerio';
import type { AnyNode, Element } from 'domhandler';
import { canonicalUrl, groupLinks, isIdSegment } from '../growth/linkPatterns.js';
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
import { columnHeadings, dataCells, headingText, itemRows } from '../healing/tableGrid.js';
import {
  extractReadableText,
  holdsMuchOfPage,
  inferEntityName,
  isBrittleSelector,
  isInsideSkippedLandmark,
  isSkippedChromeElement,
  PRICE_SIGN_RE,
  RICH_CARD_TOKEN_RE,
  STRUCTURAL_CONTAINER_TAGS,
} from './domTextUtils.js';
import { PRICE_TEXT_RE } from '../../shared/prices.js';
import { readingLength } from './textScripts.js';

export interface CandidateGroup {
  containerSelector: string;
  containerFallbackSelectors: string[];
  elements: Element[];
  kind: 'table' | 'list';
  score: number;
  entityHint: string;
  wrapsNested?: boolean;
  hasItemLinks?: boolean;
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
      if (readingLength(extractReadableText($, $(el))) >= 10 && totalLen <= 400) {
        const leafTextEls = $(el)
          .find('div, span, p, time')
          .toArray()
          .filter(
            (d) =>
              $(d).find('div, span, p, time').length === 0 &&
              readingLength(extractReadableText($, $(d))) >= 2,
          );
        if (leafTextEls.length >= 2) return true;
      }
    }
  }
  const textParts = $(el)
    .children()
    .toArray()
    .filter((child) => $(child).text().trim().length > 0);
  return textParts.length >= 2 || (RICH_CARD_TOKEN_RE.test(el.attribs?.class ?? '') && textParts.length > 0);
}

function meanReadingLength($: CheerioAPI, elements: Element[]): number {
  const total = elements.reduce((sum, el) => sum + readingLength($(el).text().replace(/\s+/g, ' ').trim()), 0);
  return total / elements.length;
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
        const textLen = readingLength($c.text().replace(/\s+/g, ' ').trim());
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

function identityClasses(el: Element): string[] {
  return getElementClasses(el)
    .filter((c) => !isUtilityClass(c) && !DYNAMIC_INSTANCE_CLASS_RE.test(c) && !BEM_MODIFIER_CLASS_RE.test(c))
    .map((c) => stripHashedSuffix(c) ?? '')
    .filter(Boolean);
}

function majorityClasses(siblings: Element[]): Set<string> {
  const counts = new Map<string, number>();
  for (const el of siblings) {
    for (const cls of new Set(identityClasses(el))) {
      counts.set(cls, (counts.get(cls) ?? 0) + 1);
    }
  }
  return new Set([...counts].filter(([, n]) => n * 3 >= siblings.length * 2).map(([cls]) => cls));
}

function getGroupKey(el: Element, common?: Set<string>): string {
  const tag = getElementTag(el);
  const own = identityClasses(el);
  const shared = own.filter((c) => common?.has(c));
  const classes = (shared.length > 0 ? shared : own).sort().slice(0, 2);
  const role = el.attribs?.role ?? '';
  const itemType = el.attribs?.itemtype ?? '';
  return `${tag}|${classes.join('.')}|${role}|${itemType}`;
}

interface ItemLinks {
  shape: string;
  links: Set<string>;
}

function numberedShape(link: string): string | undefined {
  const { host, pathname } = new URL(link);
  const parts = pathname.split('/').filter(Boolean);
  if (parts.length < 2 || !parts.some(isIdSegment)) return undefined;
  return `${host}/${parts.map((part) => (isIdSegment(part) ? '{id}' : '{slug}')).join('/')}`;
}

function pageShape(link: string): string | undefined {
  const { host, pathname } = new URL(link);
  const parts = pathname.split('/').filter(Boolean);
  return parts.length === 1 ? `${host}/{page}${/\.[a-z]{2,4}$/.exec(parts[0])?.[0] ?? ''}` : undefined;
}

function itemLinks($: CheerioAPI, elements: Element[], pageUrl: string): ItemLinks | undefined {
  const step = Math.max(1, Math.floor(elements.length / 80));
  const held = elements
    .filter((_, i) => i % step === 0)
    .map((el) => {
      const anchors = getElementTag(el) === 'a' ? [el] : $(el).find('a[href]').toArray().slice(0, 12);
      const urls = anchors
        .map((a) => a.attribs?.href ?? '')
        .filter((href) => URL.canParse(href, pageUrl))
        .map((href) => new URL(href, pageUrl))
        .filter((link) => /^https?:$/.test(link.protocol))
        .map((link) => canonicalUrl(link.href));
      return new Set(urls);
    });
  const holders = new Map<string, number>();
  for (const urls of held) {
    for (const link of urls) holders.set(link, (holders.get(link) ?? 0) + 1);
  }
  const byHost = new Map<string, string[]>();
  for (const [link, count] of holders) {
    if (count > 1) continue;
    const { host } = new URL(link);
    byHost.set(host, [...(byHost.get(host) ?? []), link]);
  }
  const shaped = new Map<string, string[]>();
  for (const [host, links] of byHost) {
    for (const [pattern, members] of groupLinks(links)) {
      if (/[{?]/.test(pattern)) shaped.set(host + pattern, members);
    }
    for (const link of links) {
      const shape = numberedShape(link) ?? pageShape(link);
      if (shape) shaped.set(shape, [...(shaped.get(shape) ?? []), link]);
    }
  }
  let best: (ItemLinks & { count: number }) | undefined;
  for (const [shape, members] of shaped) {
    const links = new Set(members);
    const count = held.filter((urls) => [...urls].some((link) => links.has(link))).length;
    if (shape.includes('{page}') && count < 5) continue;
    if (count * 10 >= held.length * 7 && count > (best?.count ?? 0)) best = { shape, links, count };
  }
  return best && best.links.size * 4 <= best.count * 7 ? best : undefined;
}

function isRichItem($: CheerioAPI, el: Element): boolean {
  return $(el).find('h1, h2, h3, h4, h5, p, img, time').length >= 2;
}

function isSingleCellBody($: CheerioAPI, body: Element): boolean {
  const rows = $(body).children('tr').toArray();
  return rows.filter((row) => $(row).children('td').length === 1).length * 2 > rows.length;
}

function countScore(count: number): number {
  return Math.min(count, 30) * 3 + (count > 30 ? Math.log2(count / 30) * 10 : 0);
}

function addLinkWrapped($: CheerioAPI, group: CandidateGroup): void {
  const selector = group.containerSelector.replace(/ > ([a-z]+)$/, ' $1');
  if (selector === group.containerSelector) return;
  const shapeOf = (el: Element) => $(el).children().toArray().map(getElementTag).join();
  const shapes = new Set(group.elements.map(shapeOf));
  const matched = new Set<AnyNode>($(group.containerSelector).toArray());
  const all = $(selector).toArray() as Element[];
  const added = all.filter((el) => !matched.has(el));
  if (added.length === 0 || !added.every((el) => shapes.has(shapeOf(el)) && $(el).parent().is('a[href]'))) return;
  group.containerSelector = selector;
  group.elements = all;
  group.hasItemLinks = true;
}

function rankByItemLinks($: CheerioAPI, groups: CandidateGroup[], pageUrl: string): void {
  const linked = new Map<CandidateGroup, ItemLinks>();
  const sameShape = new Map<string, CandidateGroup[]>();
  const order = new Map<AnyNode, number>($('body *').toArray().map((el, index) => [el, index]));
  for (const group of groups) {
    const start = (order.get(group.elements[0]) ?? 0) / Math.max(order.size, 1);
    group.score += Math.round((1 - start) * 20);
    const found = itemLinks($, group.elements, pageUrl);
    if (!found) {
      if (group.wrapsNested) group.score -= 80;
      continue;
    }
    group.score += 30;
    linked.set(group, found);
    if (group.kind === 'list' && !found.shape.includes('{page}')) {
      sameShape.set(found.shape, [...(sameShape.get(found.shape) ?? []), group]);
    }
  }

  const insideAny = (el: Element, taken: Set<AnyNode>): boolean => {
    for (let node: AnyNode | null = el; node; node = node.parent) {
      if (taken.has(node)) return true;
    }
    return false;
  };
  for (const [shape, alike] of sameShape) {
    alike.sort((a, b) => b.score - a.score);
    const parts: CandidateGroup[] = [];
    const taken = new Set<AnyNode>();
    const links = new Set<string>();
    for (const group of alike) {
      const own = new Set<AnyNode>(group.elements);
      const found = linked.get(group)!.links;
      const overlaps =
        [...found].filter((link) => links.has(link)).length * 10 > found.size * 3 ||
        group.elements.some((el) => insideAny(el, taken)) ||
        [...taken].some((el) => insideAny(el as Element, own));
      if (overlaps) continue;
      parts.push(group);
      for (const el of group.elements) taken.add(el);
      for (const link of found) links.add(link);
    }
    if (parts.length < 2) continue;
    const elements = parts.flatMap((part) => part.elements);
    const joint = buildGroupSelector($, elements);
    const exact = selects($, joint.primary, elements) && $(joint.primary).length === elements.length;
    const merged: CandidateGroup = {
      ...parts[0],
      containerSelector: exact ? joint.primary : parts.map((part) => part.containerSelector).join(', '),
      containerFallbackSelectors: exact ? joint.fallbacks : [],
      elements,
      score: parts[0].score - countScore(parts[0].elements.length) + countScore(elements.length) + 5,
    };
    groups.push(merged);
    linked.set(merged, { shape, links });
  }

  const owners = new Map<AnyNode, CandidateGroup[]>();
  for (const group of groups) {
    for (const el of group.elements) owners.set(el, [...(owners.get(el) ?? []), group]);
  }
  for (const inner of groups) {
    const wrapped = new Map<CandidateGroup, Map<AnyNode, number[]>>();
    for (const el of inner.elements) {
      const seen = new Map<CandidateGroup, AnyNode>();
      for (let node = el.parent; node; node = node.parent) {
        for (const outer of owners.get(node) ?? []) seen.set(outer, node);
      }
      for (const [outer, holder] of seen) {
        const held = wrapped.get(outer) ?? new Map<AnyNode, number[]>();
        held.set(holder, [...(held.get(holder) ?? []), $(el).text().length]);
        wrapped.set(outer, held);
      }
    }
    let isPart = false;
    for (const [outer, held] of wrapped) {
      const lengths = [...held.values()];
      if (lengths.flat().length * 10 < inner.elements.length * 8) continue;
      const repeats = inner.elements.length >= outer.elements.length * 2;
      const filled = [...held].filter(
        ([holder, inside]) => inside.reduce((sum, n) => sum + n, 0) * 10 >= $(holder).text().length * 7,
      );
      const fills =
        !linked.has(outer) && isRichItem($, inner.elements[0]) && filled.length * 10 >= held.size * 6;
      if (repeats && (linked.has(inner) || fills)) outer.score -= 80;
      isPart ||= linked.has(outer) && !linked.has(inner);
    }
    if (isPart) inner.score -= 40;
  }
  for (const group of linked.keys()) group.hasItemLinks = true;
}

const MAX_ITEM_ELEMENTS = 2000;
const selectorMatches = new WeakMap<AnyNode, Map<string, Set<AnyNode>>>();

function matchesOf($: CheerioAPI, selector: string): Set<AnyNode> {
  const root = $.root()[0];
  const known = selectorMatches.get(root) ?? new Map<string, Set<AnyNode>>();
  selectorMatches.set(root, known);
  const matched = known.get(selector) ?? new Set<AnyNode>($(selector).toArray());
  known.set(selector, matched);
  return matched;
}

function selects($: CheerioAPI, selector: string, elements: Element[]): boolean {
  try {
    const matched = matchesOf($, selector);
    return elements.every((el) => matched.has(el));
  } catch {
    return false;
  }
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
        const matched = matchesOf($, cand);
        const coversAll = elements.every((el) => matched.has(el));
        if (!coversAll) continue;
        const diff = Math.abs(matched.size - elements.length);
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

  if (tag === 'a' && sharedCleanClasses.length > 0 && elements.every((el) => el.attribs?.href)) {
    addCandidate(`a.${cssEscapeIdent(sharedCleanClasses[0])}[href]`);
  }

  const cardClass = (el: Element) => {
    const card = $(el).children()[0];
    return card && getElementClasses(card).find((c) => !isUtilityClass(c) && !isHashedClass(c));
  };
  const sharedCardClass = cardClass(first);
  if (sharedCardClass && sharedCleanClasses.length > 0 && elements.every((el) => cardClass(el) === sharedCardClass)) {
    addCandidate(`.${cssEscapeIdent(sharedCleanClasses[0])}:has(> .${cssEscapeIdent(sharedCardClass)})`);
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
      const matched = matchesOf($, cand);
      const coversAll = elements.every((el) => matched.has(el));
      if (!coversAll) continue;
      const diff = Math.abs(matched.size - elements.length);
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

  const tableParts = new Map<string, Array<{ tableEl: Element; rows: Element[]; hasTableHeaders: boolean }>>();
  $('table').each((index, tableEl) => {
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

    const headingTexts = columnHeadings($, tableEl).map((cells) => headingText($, cells));
    const hasTableHeaders = headingTexts.filter(Boolean).length >= 2;
    const headings = headingTexts.join('|');
    const rowBuckets = new Map<string, Element[]>();

    for (const { parentKey, rows } of rowParents) {
      for (const tr of itemRows($, rows)) {
        const $directCells = $(dataCells($, tr));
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
        if (readingLength(rowText) < 4) continue;

        const key = `${headings.length > 1 ? headings : `${index}|${parentKey}`}|cols:${$directCells.length}`;
        rowBuckets.set(key, [...(rowBuckets.get(key) ?? []), tr]);
      }
    }
    for (const [key, rows] of rowBuckets) {
      tableParts.set(key, [...(tableParts.get(key) ?? []), { tableEl, rows, hasTableHeaders }]);
    }
  });

  for (const parts of tableParts.values()) {
    const all = parts.flatMap((part) => part.rows);
    const joined = parts.length > 1 && selects($, buildGroupSelector($, all).primary, all);
    for (const { tableEl, rows: bucketRows, hasTableHeaders } of joined
      ? [{ ...parts[0], rows: all }]
      : parts) {
      if (bucketRows.length < 2) continue;
      const avgCells =
        bucketRows.reduce((sum, tr) => sum + dataCells($, tr).length, 0) / bucketRows.length;

      if (meanReadingLength($, bucketRows) < 12) continue;

      const { primary, fallbacks } = buildGroupSelector($, bucketRows);
      const hasSharedSemanticRowClass = getElementClasses(bucketRows[0]).some(
        (c) =>
          !isUtilityClass(c) &&
          !isHashedClass(c) &&
          bucketRows.every((el) => getElementClasses(el).includes(c)),
      );
      const score =
        countScore(bucketRows.length) +
        Math.min(bucketRows.length, 30) +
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
  }

  $('dl').each((_, dlEl) => {
    if (isInsideSkippedLandmark($, dlEl)) return;
    const dds = $(dlEl)
      .children('dd')
      .toArray()
      .filter((c): c is Element => {
        if (c.type !== 'tag') return false;
        const text = $(c).text().replace(/\s+/g, ' ').trim();
        return readingLength(text) >= 12;
      });
    if (dds.length < 2) return;

    const first = dds[0];
    const subElCount = $(first)
      .find('div, p, span, a, strong, em, time, code, li')
      .length;
    const avgTextLen =
      dds.reduce((sum, el) => sum + $(el).text().replace(/\s+/g, ' ').trim().length, 0) /
      dds.length;
    if (subElCount < 1 && meanReadingLength($, dds) < 25) return;

    const linkedTerms = dds
      .map((dd) => $(dd).prev('dt')[0])
      .filter((dt) => dt && $(dt).find('a[href]').length > 0);
    const item = linkedTerms.length === dds.length ? 'dt' : 'dd';
    const dlSel = buildCleanSelector($, dlEl);
    const primary = dlSel && !isBrittleSelector(dlSel) ? `${dlSel} > ${item}` : `dl > ${item}`;
    const fallbacks = [`dl > ${item}`, `dl ${item}`].filter((sel) => sel !== primary);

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
      elements: item === 'dt' ? linkedTerms : dds,
      kind: 'list',
      score,
      entityHint: inferEntityName([dlEl, ...dds], url),
    });
  });

  const siblingGroups = new Map<string, Element[][]>();
  $('body, main, section, div, ul, ol, tbody').each((index, parentEl) => {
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

    const byTag = new Map<string, Element[]>();
    for (const child of children) {
      const tag = getElementTag(child);
      if (!byTag.has(tag)) byTag.set(tag, []);
      byTag.get(tag)?.push(child);
    }
    const commonByTag = new Map([...byTag].map(([tag, list]) => [tag, majorityClasses(list)]));
    const parentKey = getGroupKey(parentEl);
    const classCounts = new Map<string, number>();
    for (const child of children) {
      const cls = child.attribs?.class ?? '';
      classCounts.set(cls, (classCounts.get(cls) ?? 0) + 1);
    }
    const repeatsAsContent = (child: Element) =>
      (classCounts.get(child.attribs?.class ?? '') ?? 0) >= 5 && holdsMuchOfPage($, parentEl);
    const textOf = (child: Element) => $(child).text().replace(/\s+/g, ' ').trim();
    const longClasses = new Set(children.filter((child) => readingLength(textOf(child)) >= 8).map((child) => child.attribs?.class));
    const buckets = new Map<string, Element[]>();
    for (const child of children) {
      const tag = getElementTag(child);
      if (tag === 'tr' && !isSingleCellBody($, parentEl)) continue;
      if (isSkippedChromeElement(child) && !repeatsAsContent(child)) continue;
      const length = readingLength(textOf(child));
      if (length < 8 && !(length > 0 && child.attribs?.class && longClasses.has(child.attribs.class))) continue;
      if ($(child).find('*').length > MAX_ITEM_ELEMENTS) continue;
      const key = getGroupKey(child, commonByTag.get(tag));
      const list = buckets.get(key) ?? [];
      list.push(child);
      buckets.set(key, list);
    }
    for (const [key, elems] of buckets) {
      const named = /\|[^|]/.test(key) || /\|[^|]/.test(parentKey);
      const classLists = new Set(elems.map((el) => getElementClasses(el).sort().join(' ')));
      const sharedClassList = classLists.size === 1 ? [...classLists][0] : '';
      const scope = named
        ? `${parentKey}>${key}`
        : sharedClassList
          ? `${key}=${sharedClassList}`
          : `${parentKey}>${key}@${index}`;
      siblingGroups.set(scope, [...(siblingGroups.get(scope) ?? []), elems]);
    }
  });

  for (const parts of siblingGroups.values()) {
    const all = parts.flat();
    const joint = parts.length > 1 ? buildGroupSelector($, all).primary : '';
    const joined = joint && selects($, joint, all) && matchesOf($, joint).size * 4 <= all.length * 5;
    for (const rawElems of joined ? [all] : parts) {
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
        return hasSingleLink && readingLength($(el).text().trim()) < 35;
      });
      if (allJustLinks) continue;
      if (subElCount < 1 && meanReadingLength($, elems) < 25) continue;

      const firstCls = first.attribs?.class ?? '';
      const hasRichClass = RICH_CARD_TOKEN_RE.test(firstCls);
      const hasPrice =
        elems.some((el) => PRICE_SIGN_RE.test($(el).text())) ||
        elems.some((el) =>
          $(el).find('*').addBack().contents().toArray().some((part) => PRICE_TEXT_RE.test($(part).text().replace(/\s+/g, ' ').trim())),
        );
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
        countScore(elems.length) +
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
        (isGiantLayoutWrapper ? 60 : 0) -
        (inRichProseBlock ? 100 : 0);

      groups.push({
        containerSelector: primary,
        containerFallbackSelectors: fallbacks,
        elements: elems,
        kind: 'list',
        score,
        entityHint: inferEntityName(elems, url),
        wrapsNested: wrapsNestedCardGrid,
      });
    }
  }

  $('svg').each((_, svgEl) => {
    if (isInsideSkippedLandmark($, svgEl)) return;
    const links = $(svgEl)
      .find('a')
      .toArray()
      .filter((el): el is Element => {
        if (el.type !== 'tag') return false;
        const href = (el.attribs?.href ?? el.attribs?.['xlink:href'] ?? '').trim();
        if (!href || href.startsWith('#') || href.startsWith('javascript:')) return false;
        return readingLength(extractReadableText($, $(el))) >= 2;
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
      (el) => $(el).find('a[href]').length > 0 && readingLength(extractReadableText($, $(el))) >= 12,
    );
    const grouped = new Set(groups.filter((g) => g.elements.length >= 5).flatMap((g) => g.elements));
    const areGrouped = richArticles.filter((el) => grouped.has(el)).length >= richArticles.length * 0.8;
    const areAlike = itemLinks($, richArticles, url) !== undefined;
    if (!areGrouped && areAlike && richArticles.length >= 4 && richArticles.length >= allArticles.length * 0.85) {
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
      if (meanReadingLength($, elems) < 12 || avgLen > 1200) continue;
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
    if (readingLength(extractReadableText($, $(el))) < 12) return;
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
            readingLength(extractReadableText($, $(el))) >= 6,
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

  rankByItemLinks($, groups, url);
  for (const group of groups) addLinkWrapped($, group);

  const bySelector = new Map<string, CandidateGroup>();
  for (const g of groups) {
    const existing = bySelector.get(g.containerSelector);
    if (!existing || g.score > existing.score) {
      bySelector.set(g.containerSelector, g);
    }
  }

  return Array.from(bySelector.values()).sort((a, b) => b.score - a.score);
}
