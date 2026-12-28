import crypto from 'node:crypto';
import type { CheerioAPI } from 'cheerio';
import type { AnyNode, Element } from 'domhandler';
import type {
  FieldRecipe,
  ToolParam,
  ToolSpec,
  ValueType,
} from '../../shared/types.js';
import { extractToolData, validateExtraction } from '../healing/contractValidator.js';
import {
  buildCleanSelector,
  buildFallbackSelectors,
  cssEscapeIdent,
  extractElementTokens,
  getElementClasses,
  getElementTag,
  isHashedClass,
  isUtilityClass,
  stripHashedSuffix,
} from '../healing/selectorUtils.js';
import { buildSemanticFingerprint, inferValueType } from './fingerprint.js';
import type { ExtractedStructuredData } from './structuredExtractor.js';

interface CandidateGroup {
  containerSelector: string;
  containerFallbackSelectors: string[];
  elements: Element[];
  kind: 'table' | 'list';
  score: number;
  entityHint: string;
}

const SKIP_ANCESTOR_TAGS = new Set(['nav', 'header', 'footer', 'aside', 'script', 'style', 'noscript']);
const STRUCTURAL_CONTAINER_TAGS = new Set(['article', 'li', 'div', 'section', 'tr']);
const SKIP_CHROME_TOKEN_RE =
  /(?:^|[-_\s])(?:paging|pagination|pager|breadcrumbs?|sidebar|sidenav|navbar|menu|toolbar|footer|header)(?:$|[-_\s])/i;
const CONTENT_CHROME_EXCEPTION_RE =
  /(?:^|[-_\s])(?:card|item|article|post|product|panel|modal|entry|story|job|repo)-(?:header|footer)(?:$|[-_\s])/i;
const LAYOUT_WRAPPER_CHROME_RE =
  /(?:^|[-_\s])(?:wrap(?:per)?|layout|shell)-(?:footer|header)|(?:footer|header)-(?:wrap(?:per)?|layout|shell)(?:$|[-_\s])/i;
const RICH_CARD_TOKEN_RE =
  /(?:^|[-_\s])(?:thumbnail|card|product|article|post|entry|listing|job|book|quote|repo|story|result|paper)(?:$|[-_\s])/i;
const PRICE_TEXT_RE = /[$€£¥]\s?\d/;
const DOMAIN_STATUS_TOKENS = new Set([
  'in stock',
  'out of stock',
  'retired',
  'active',
  'delegated',
  'open',
  'closed',
  'remote',
  'full-time',
  'part-time',
]);
const RANK_VALUE_RE = /^\s*#?\d+[.)]?\s*$/;
const TITLE_SYNONYM_TOKENS = new Set([
  'title',
  'name',
  'heading',
  'headline',
  'product',
  'item',
  'model',
  'role',
  'position',
]);

function isRankValueSeries(values: string[]): boolean {
  if (values.length === 0) return false;
  const matches = values.filter((v) => RANK_VALUE_RE.test(v)).length;
  return matches / values.length > 0.5;
}

const KNOWN_FIELD_PATTERNS: Array<{ name: string; tokens: string[] }> = [
  { name: 'title', tokens: ['title', 'name', 'heading', 'headline', 'product', 'item', 'model', 'role', 'position'] },
  { name: 'salary', tokens: ['salary', 'compensation', 'pay', 'stipend'] },
  { name: 'price', tokens: ['price', 'cost', 'amount', 'fee', 'rate', 'usd', 'eur', 'gbp'] },
  { name: 'company', tokens: ['company', 'employer', 'organization', 'org'] },
  { name: 'description', tokens: ['description', 'desc', 'summary', 'excerpt', 'blurb', 'bio', 'body', 'snippet'] },
  { name: 'category', tokens: ['category', 'tag', 'tags', 'type', 'department', 'topic', 'section', 'genre'] },
  { name: 'rating', tokens: ['rating', 'score', 'stars', 'review', 'rank'] },
  { name: 'stock', tokens: ['stock', 'availability', 'status', 'inventory', 'badge'] },
  { name: 'sku', tokens: ['sku', 'code', 'id', 'isbn', 'ref'] },
  { name: 'date', tokens: ['date', 'time', 'published', 'updated', 'posted', 'created'] },
  { name: 'author', tokens: ['author', 'byline', 'seller', 'brand', 'vendor', 'publisher'] },
  { name: 'location', tokens: ['location', 'city', 'country', 'address', 'region', 'remote'] },
];

function toSnakeCase(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/_+/g, '_');
}

function toSingularEntity(entity: string): string {
  if (entity.endsWith('ies') && entity.length > 4) {
    return `${entity.slice(0, -3)}y`;
  }
  if (entity.endsWith('s') && entity.length > 2) {
    return entity.slice(0, -1);
  }
  return entity || 'item';
}

function isSkippedChromeElement(el: Element): boolean {
  const role = (el.attribs?.role ?? '').toLowerCase();
  if (
    role === 'navigation' ||
    role === 'banner' ||
    role === 'contentinfo' ||
    role === 'menu' ||
    role === 'menubar' ||
    role === 'toolbar'
  ) {
    return true;
  }
  const cls = el.attribs?.class ?? '';
  const id = el.attribs?.id ?? '';
  const matchesChrome = (val: string) =>
    val.length > 0 &&
    SKIP_CHROME_TOKEN_RE.test(val) &&
    !CONTENT_CHROME_EXCEPTION_RE.test(val) &&
    !LAYOUT_WRAPPER_CHROME_RE.test(val);
  return matchesChrome(cls) || matchesChrome(id);
}

function isInsideSkippedLandmark($: CheerioAPI, el: Element): boolean {
  let curr: AnyNode | null = el;
  let crossedMain = false;
  while (curr) {
    if (curr.type === 'tag') {
      const elem = curr as Element;
      const tag = getElementTag(elem);
      if (SKIP_ANCESTOR_TAGS.has(tag)) return true;
      if (!crossedMain && isSkippedChromeElement(elem)) {
        if (tag === 'main' || $(elem).find('main').length > 0) {
          crossedMain = true;
        } else {
          return true;
        }
      }
      if (tag === 'main') {
        crossedMain = true;
      }
    }
    curr = curr.parent;
  }
  return false;
}

function pluralizeEntity(token: string): string {
  const lower = token.toLowerCase();
  if (lower.endsWith('s')) return lower;
  if (lower.length >= 2 && lower.endsWith('y') && !/[aeiou]y$/.test(lower)) {
    return `${lower.slice(0, -1)}ies`;
  }
  return `${lower}s`;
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

function isBrittleSelector(selector: string): boolean {
  return selector.includes(':nth-of-type(') || selector.startsWith('html > body');
}

function getGroupKey(el: Element): string {
  const tag = getElementTag(el);
  const classes = getElementClasses(el)
    .filter((c) => !isUtilityClass(c))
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

    for (const cand of trCandidates) {
      if (cand !== best && !fallbacks.includes(cand)) {
        fallbacks.push(cand);
      }
    }

    return {
      primary: best,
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
      if (diff === 0 && !isBrittleSelector(cand) && !isBareGeneric(cand) && !fallbacks.includes(cand)) {
        fallbacks.push(cand);
      }
    } catch {
      void 0;
    }
  }

  for (const cand of candidates) {
    if (cand !== best && !isBareGeneric(cand) && !fallbacks.includes(cand)) {
      fallbacks.push(cand);
    }
  }

  return {
    primary: best,
    fallbacks: fallbacks.filter((f) => f !== best).slice(0, 4),
  };
}

function inferEntityName(elements: Element[], url: string): string {
  const tokenCounts = new Map<string, number>();
  for (const el of elements.slice(0, 5)) {
    for (const cls of getElementClasses(el)) {
      const stripped = stripHashedSuffix(cls);
      if (!stripped) continue;
      for (const tok of stripped.toLowerCase().split(/[-_]+/)) {
        if (tok.length < 3) continue;
        if (['card', 'item', 'row', 'box', 'wrap', 'grid', 'list', 'container', 'entry'].includes(tok)) {
          continue;
        }
        tokenCounts.set(tok, (tokenCounts.get(tok) ?? 0) + 1);
      }
    }
  }

  const ranked = Array.from(tokenCounts.entries()).sort((a, b) => b[1] - a[1]);
  const knownEntities = [
    'product',
    'products',
    'book',
    'books',
    'article',
    'articles',
    'post',
    'posts',
    'job',
    'jobs',
    'course',
    'courses',
    'event',
    'events',
    'movie',
    'movies',
    'repo',
    'repos',
    'listing',
    'listings',
    'package',
    'packages',
    'story',
    'stories',
    'category',
    'categories',
    'company',
    'companies',
    'country',
    'countries',
    'paper',
    'papers',
    'quote',
    'quotes',
    'tool',
    'tools',
    'catalog',
  ];

  for (const [tok] of ranked) {
    if (knownEntities.includes(tok)) {
      return pluralizeEntity(tok);
    }
  }

  try {
    const pathname = new URL(url).pathname.toLowerCase();
    for (const entity of knownEntities) {
      if (pathname.includes(entity)) {
        return pluralizeEntity(entity);
      }
    }
  } catch {
    void 0;
  }

  return 'items';
}

function detectRepeatingCollections($: CheerioAPI, url: string): CandidateGroup[] {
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
      .filter((c): c is Element => c.type === 'tag' && STRUCTURAL_CONTAINER_TAGS.has(getElementTag(c)));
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
          if (!STRUCTURAL_CONTAINER_TAGS.has(getElementTag(onlyChild)) || isSkippedChromeElement(onlyChild)) {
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

      const totalText = elems
        .reduce((sum, el) => sum + $(el).text().replace(/\s+/g, ' ').trim().length, 0);
      const linkText = elems
        .reduce(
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

      const wrapsNestedCardGrid =
        firstTag === 'div' &&
        elems.length <= 3 &&
        elems.some(
          (el) =>
            $(el).find('.thumbnail, .card, article, .product, [class*="card"], [class*="product"]')
              .length >= 3,
        );
      const isGiantLayoutWrapper =
        firstTag === 'div' && elems.length <= 3 && avgTextLen > 1500;

      const { primary, fallbacks } = buildGroupSelector($, elems);
      const score =
        Math.min(elems.length, 30) * 3 +
        Math.min(subElCount, 12) * 5 +
        (hasHeading ? 15 : 0) +
        (avgTextLen >= 25 && avgTextLen <= 1200 ? 12 : 0) +
        (firstTag === 'article' ? 10 : 0) +
        (hasRichClass ? 18 : 0) +
        (hasPrice ? 16 : 0) +
        (hasImage ? 10 : 0) +
        (hasDescription ? 8 : 0) -
        (isNavHeavy ? 45 : 0) -
        (wrapsNestedCardGrid ? 80 : 0) -
        (isGiantLayoutWrapper ? 60 : 0);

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

  const bySelector = new Map<string, CandidateGroup>();
  for (const g of groups) {
    const existing = bySelector.get(g.containerSelector);
    if (!existing || g.score > existing.score) {
      bySelector.set(g.containerSelector, g);
    }
  }

  return Array.from(bySelector.values()).sort((a, b) => b.score - a.score);
}

function chooseFieldName(
  tokens: string[],
  valueType: ValueType,
  tag: string,
  usedNames: Set<string>,
  explicitHint?: string,
): string {
  const tryName = (candidate: string): string | undefined => {
    const clean = toSnakeCase(candidate);
    if (!clean || clean.length < 2) return undefined;
    if (!usedNames.has(clean)) {
      usedNames.add(clean);
      return clean;
    }
    return undefined;
  };

  if (explicitHint) {
    const res = tryName(explicitHint);
    if (res) return res;
  }

  for (const pattern of KNOWN_FIELD_PATTERNS) {
    if (tokens.some((tok) => pattern.tokens.includes(tok))) {
      const res = tryName(pattern.name);
      if (res) return res;
    }
  }

  if (['h1', 'h2', 'h3', 'h4'].includes(tag)) {
    const res = tryName('title');
    if (res) return res;
  }
  if (valueType === 'price') {
    const res = tryName('price');
    if (res) return res;
  }
  if (valueType === 'image') {
    const res = tryName('image');
    if (res) return res;
  }
  if (valueType === 'url') {
    const res = tryName('url');
    if (res) return res;
  }
  if (valueType === 'date') {
    const res = tryName('date');
    if (res) return res;
  }
  if (valueType === 'email') {
    const res = tryName('email');
    if (res) return res;
  }

  const genericStopwords = new Set([
    'div',
    'span',
    'card',
    'item',
    'row',
    'col',
    'cell',
    'text',
    'value',
    'info',
    'meta',
    'data',
    'field',
    'wrap',
    'wrapper',
    'inner',
    'outer',
    'content',
    'body',
    'header',
    'footer',
    'product',
    'listing',
    'color',
    'tmp',
    'none',
    'view',
    'strong',
    'btn',
    'button',
    'link',
    'icon',
    'svg',
    'flex',
    'grid',
    'box',
    'block',
    'inline',
    'hidden',
    'clearfix',
    'float',
    'position',
    'align',
    'muted',
    'active',
    'selected',
    'primary',
    'secondary',
    'default',
    'small',
    'large',
    'bold',
    'normal',
    'light',
    'dark',
    'left',
    'right',
    'center',
    'top',
    'bottom',
    'width',
    'height',
    'margin',
    'padding',
    'border',
    'rounded',
    'shadow',
    'overflow',
    'truncate',
    'cursor',
    'pointer',
    'select',
    'hover',
    'focus',
    'octicons',
    'octicon',
    'f1',
    'f2',
    'f3',
    'f4',
    'f5',
    'f6',
    'h1',
    'h2',
    'h3',
    'h4',
    'h5',
    'h6',
    'px',
    'py',
    'mx',
    'my',
    'mt',
    'mb',
    'ml',
    'mr',
    'pt',
    'pb',
    'pl',
    'pr',
  ]);
  for (const tok of tokens) {
    if (!genericStopwords.has(tok) && tok.length >= 3) {
      const res = tryName(tok);
      if (res) return res;
    }
  }

  let idx = 1;
  while (usedNames.has(`field_${idx}`)) idx++;
  const fallback = `field_${idx}`;
  usedNames.add(fallback);
  return fallback;
}

function extractTableFields($: CheerioAPI, rows: Element[]): FieldRecipe[] {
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

function isConstantFillerSeries(
  values: string[],
  valueType: ValueType,
  totalItems: number,
): boolean {
  if (totalItems < 4 || values.length === 0) return false;
  if (valueType === 'url' || valueType === 'image' || valueType === 'price') {
    return false;
  }
  const counts = new Map<string, number>();
  for (const val of values) {
    counts.set(val, (counts.get(val) ?? 0) + 1);
  }
  let topVal = '';
  let topCount = 0;
  for (const [val, count] of counts.entries()) {
    if (count > topCount) {
      topCount = count;
      topVal = val;
    }
  }
  if (topVal.length === 0 || topVal.length > 24) return false;
  if (topCount / totalItems < 0.9) return false;
  return !DOMAIN_STATUS_TOKENS.has(topVal.toLowerCase());
}

function pruneConstantFillerFields(
  $: CheerioAPI,
  fields: FieldRecipe[],
  elements: Element[],
): FieldRecipe[] {
  if (elements.length < 4 || fields.length <= 1) return fields;
  const kept = fields.filter((field) => {
    if (field.valueType === 'url' || field.valueType === 'image' || field.valueType === 'price') {
      return true;
    }
    const values: string[] = [];
    for (const el of elements) {
      try {
        const $m = $(el).find(field.selector).first();
        if ($m.length === 0) continue;
        const raw = field.attribute ? ($m.attr(field.attribute) ?? '') : $m.text();
        const val = raw.replace(/\s+/g, ' ').trim();
        if (val) values.push(val);
      } catch {
        void 0;
      }
    }
    return !isConstantFillerSeries(values, field.valueType, elements.length);
  });
  return kept.length > 0 ? kept : fields;
}

function isLeafOrTextElement($: CheerioAPI, el: Element): boolean {
  const tag = getElementTag(el);
  if (['img', 'time', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'a'].includes(tag)) {
    return true;
  }
  const childBlockTags = $(el)
    .children()
    .toArray()
    .filter((c): c is Element => {
      if (c.type !== 'tag') return false;
      const t = getElementTag(c);
      return !['strong', 'em', 'b', 'i', 'small', 'mark', 'abbr', 'br'].includes(t);
    });
  if (childBlockTags.length === 0) {
    return true;
  }
  const directText = $(el)
    .contents()
    .toArray()
    .filter((n) => n.type === 'text')
    .map((n) => (n as unknown as { data?: string }).data ?? '')
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (directText.length >= 2) {
    const onlyDescriptors = childBlockTags.every((c) => {
      const t = getElementTag(c);
      if (t !== 'span') return false;
      const cls = (c.attribs?.class ?? '').toLowerCase();
      const txt = $(c).text().replace(/\s+/g, ' ').trim();
      return (
        txt.length <= 24 &&
        (cls.includes('descriptor') || cls.includes('label') || txt.endsWith(':'))
      );
    });
    if (onlyDescriptors) {
      return true;
    }
  }
  return false;
}

function extractListFields($: CheerioAPI, containers: Element[]): FieldRecipe[] {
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
    if (fields.length >= 8) break;
    if (!isLeafOrTextElement($, el)) continue;

    const tag = getElementTag(el);
    const selector = buildCleanSelector($, el, firstContainer);
    if (!selector) continue;

    if (tag !== 'img') {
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
            const rawTokens = extractElementTokens($, el);
            const valueType = inferValueType(values, {
              attribute: attr,
              tagName: tag,
              tokens: rawTokens,
            });
            if (!attr && isConstantFillerSeries(values, valueType, containers.length)) {
              continue;
            }
            seenValueSignatures.add(valSig);
            usedSelectors.add(selKey);
            const isRank = !attr && isRankValueSeries(values);
            const tokens = isRank
              ? rawTokens.filter((t) => !TITLE_SYNONYM_TOKENS.has(t))
              : rawTokens;
            const explicitHint = isRank
              ? 'rank'
              : el.attribs?.itemprop || el.attribs?.['data-field'];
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

    if (tag === 'a' && el.attribs?.href && !usedNames.has('url')) {
      const selKey = `${selector}|href`;
      if (!usedSelectors.has(selKey)) {
        const matchedEls: Element[] = [];
        const values: string[] = [];
        for (const container of containers) {
          try {
            const $m = $(container).find(selector).first();
            if ($m.length > 0) {
              const href = $m.attr('href')?.trim();
              if (href && !href.startsWith('#') && !href.startsWith('javascript:')) {
                matchedEls.push($m[0]);
                values.push(href);
              }
            }
          } catch {
            void 0;
          }
        }
        if (values.length / containers.length >= 0.6) {
          usedSelectors.add(selKey);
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

  return fields;
}

export function detectPaginationSelector($: CheerioAPI): string | undefined {
  const candidates = [
    'a[rel="next"]',
    'link[rel="next"]',
    'a.pagination-next',
    '.pagination a.next',
    '.pagination a[rel="next"]',
    'a.next-page',
    'a.morelink',
    'a[aria-label*="Next" i]',
    'a[data-testid*="next" i]',
    'nav[aria-label*="pagination" i] a[href]',
    '.pagination a[href]',
    '.pager a[href]',
  ];
  for (const sel of candidates) {
    try {
      const $matches = $(sel).filter((_, el) => {
        const href = $(el).attr('href')?.trim();
        return Boolean(href && !href.startsWith('#') && !href.startsWith('javascript:'));
      });
      if ($matches.length > 0) {
        if (
          sel === 'nav[aria-label*="pagination" i] a[href]' ||
          sel === '.pagination a[href]' ||
          sel === '.pager a[href]'
        ) {
          const hasNextLike = $matches.toArray().some((el) => {
            const text = $(el).text().replace(/\s+/g, ' ').trim();
            const rel = ($(el).attr('rel') ?? '').toLowerCase();
            const cls = ($(el).attr('class') ?? '').toLowerCase();
            const aria = ($(el).attr('aria-label') ?? '').toLowerCase();
            return (
              rel.includes('next') ||
              cls.includes('next') ||
              aria.includes('next') ||
              /\b(?:next|more)\b|›|»|>/i.test(text)
            );
          });
          if (!hasNextLike) continue;
        }
        return sel;
      }
    } catch {
      void 0;
    }
  }

  const $textNext = $('a[href]').filter((_, el) => {
    const href = $(el).attr('href')?.trim();
    if (!href || href.startsWith('#') || href.startsWith('javascript:')) return false;
    const text = $(el).text().replace(/\s+/g, ' ').trim();
    return /^(?:next(?:\s+page)?|more|older(?:\s+posts)?|next\s*[›»>→]|[›»>])$/i.test(text);
  });
  if ($textNext.length > 0) {
    const first = $textNext[0];
    const cls = getElementClasses(first).find((c) => !isUtilityClass(c) && !isHashedClass(c));
    if (cls) {
      return `a.${cssEscapeIdent(cls)}`;
    }
    const prefix = getElementClasses(first)
      .map((c) => stripHashedSuffix(c))
      .find((p): p is string => Boolean(p && p.length >= 3));
    if (prefix) {
      return `a[class*="${prefix}"]`;
    }
    const testId = first.attribs?.['data-testid'];
    if (testId) {
      return `a[data-testid="${testId}"]`;
    }
    return 'a[href]';
  }
  return undefined;
}

function detectSearchForm($: CheerioAPI, baseUrl: string): {
  actionUrl: string;
  queryParamName: string;
} | undefined {
  const $forms = $('form');
  for (let i = 0; i < $forms.length; i++) {
    const $form = $forms.eq(i);
    const $input = $form
      .find(
        'input[type="search"], input[name="q"], input[name="query"], input[name="search"], input[name*="search" i], input[placeholder*="search" i]',
      )
      .first();
    if ($input.length === 0) continue;
    const paramName = $input.attr('name')?.trim() || 'q';
    const action = $form.attr('action')?.trim();
    let actionUrl = baseUrl;
    if (action) {
      try {
        actionUrl = new URL(action, baseUrl).toString();
      } catch {
        actionUrl = baseUrl;
      }
    }
    return { actionUrl, queryParamName: paramName };
  }
  return undefined;
}

export function buildDetailTool(
  $: CheerioAPI,
  url: string,
  toolName = 'get_page_detail',
  params: ToolParam[] = [],
): ToolSpec | undefined {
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
  }

  const candidates = $root.find('[itemprop], [data-testid], p, time, span[class], div[class]').toArray();
  for (const el of candidates) {
    if (fields.length >= 6) break;
    if (!isLeafOrTextElement($, el)) continue;
    if (isInsideSkippedLandmark($, el)) continue;
    const text = $(el).text().replace(/\s+/g, ' ').trim();
    if (text.length < 3 || text.length > 800) continue;

    const tag = getElementTag(el);
    const tokens = extractElementTokens($, el);
    const valueType = inferValueType([text], { tagName: tag, tokens });
    const isInteresting =
      valueType !== 'text' ||
      Boolean(el.attribs?.itemprop || el.attribs?.['data-testid']) ||
      (tag === 'p' && text.length >= 30 && !usedNames.has('description'));
    if (!isInteresting) continue;

    const hint = tag === 'p' && !usedNames.has('description') ? 'description' : el.attribs?.itemprop;
    const name = chooseFieldName(tokens, valueType, tag, usedNames, hint);
    const sel = buildCleanSelector($, el);
    fields.push({
      name,
      description: `Page ${name} field`,
      strategy: 'css',
      selector: sel,
      fallbackSelectors: buildFallbackSelectors($, el, sel),
      valueType,
      required: fields.length < 2,
      fingerprint: buildSemanticFingerprint($, [el], [text], {
        fieldName: name,
        valueType,
      }),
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

function buildLinkedDetailToolStub(
  entity: string,
  sampleUrl: string,
  collectionFields: FieldRecipe[],
): ToolSpec {
  const singular = toSingularEntity(entity);
  const detailFields: FieldRecipe[] = [
    {
      name: 'title',
      description: 'Primary item heading',
      strategy: 'css',
      selector: 'h1',
      fallbackSelectors: ['article h1', 'main h1', 'h2', 'title'],
      jsonPath: 'name',
      valueType: 'text',
      required: true,
      fingerprint: {
        valueType: 'text',
        lengthMin: 4,
        lengthMax: 160,
        lengthAvg: 36,
        semanticTokens: ['title', 'heading', 'name', singular],
        preferredTags: ['h1', 'h2'],
        attributeHints: [],
        structuralDepth: 2,
        sampleValues:
          collectionFields.find((f) => f.name === 'title')?.fingerprint.sampleValues ?? [],
      },
    },
    {
      name: 'description',
      description: 'Primary item description text',
      strategy: 'css',
      selector: 'article p, main p',
      fallbackSelectors: ['p', '[itemprop="description"]'],
      jsonPath: 'description',
      valueType: 'text',
      required: false,
      fingerprint: {
        valueType: 'text',
        lengthMin: 15,
        lengthMax: 800,
        lengthAvg: 120,
        semanticTokens: ['description', 'summary', 'details'],
        preferredTags: ['p', 'div'],
        attributeHints: [],
        structuralDepth: 2,
        sampleValues:
          collectionFields.find((f) => f.name === 'description')?.fingerprint.sampleValues ?? [],
      },
    },
  ];

  return {
    id: `tool_${crypto.randomUUID().slice(0, 8)}`,
    name: `get_${singular}_detail`,
    description: `Fetch detailed fields for a single ${singular} page URL`,
    kind: 'detail',
    method: 'GET',
    urlTemplate: sampleUrl,
    params: [
      {
        name: 'url',
        type: 'string',
        description: `Target ${singular} detail page URL`,
        required: false,
        defaultValue: sampleUrl,
        in: 'url',
      },
    ],
    fields: detailFields,
  };
}

function buildStructuredTool(
  url: string,
  structured: ExtractedStructuredData,
): ToolSpec | undefined {
  const fields: FieldRecipe[] = [];

  const addOgField = (name: string, key: string, valueType: ValueType) => {
    const val = structured.openGraph[key] ?? structured.metaTags[key];
    if (!val) return;
    fields.push({
      name,
      description: `Structured metadata (${key})`,
      strategy: 'opengraph',
      selector: key,
      jsonPath: key,
      fallbackSelectors: [],
      valueType,
      required: false,
      fingerprint: {
        valueType,
        lengthMin: val.length,
        lengthMax: val.length,
        lengthAvg: val.length,
        semanticTokens: [name, key],
        preferredTags: ['meta'],
        attributeHints: ['content'],
        structuralDepth: 2,
        sampleValues: [val.slice(0, 120)],
      },
    });
  };

  addOgField('title', 'og:title', 'text');
  addOgField('description', 'og:description', 'text');
  if (!structured.openGraph['og:description']) {
    addOgField('description', 'description', 'text');
  }
  addOgField('image', 'og:image', 'image');
  addOgField('canonical_url', 'og:url', 'url');

  const hasStructured =
    fields.length > 0 ||
    structured.jsonLdBlocks.length > 0 ||
    structured.feeds.length > 0 ||
    structured.nextData !== undefined ||
    structured.nuxtData !== undefined;

  if (!hasStructured) return undefined;

  return {
    id: `tool_${crypto.randomUUID().slice(0, 8)}`,
    name: 'get_structured_data',
    description: 'Extract JSON-LD, OpenGraph, meta tags, and feed metadata from the page',
    kind: 'structured',
    method: 'GET',
    urlTemplate: url,
    params: [],
    fields,
  };
}

export function analyzeDomForTools(
  $: CheerioAPI,
  url: string,
  structured: ExtractedStructuredData,
): ToolSpec[] {
  const tools: ToolSpec[] = [];
  const usedToolNames = new Set<string>();
  const rawHtml = $.html();

  const collections = detectRepeatingCollections($, url);
  const paginationSelector = detectPaginationSelector($);

  let selectedPrimary: {
    group: CandidateGroup;
    fields: FieldRecipe[];
    itemCount: number;
  } | undefined;

  let bestValidatedScore = Number.NEGATIVE_INFINITY;
  let fallbackPrimary: {
    group: CandidateGroup;
    fields: FieldRecipe[];
    itemCount: number;
  } | undefined;

  for (const candidate of collections.slice(0, 6)) {
    const fields =
      candidate.kind === 'table'
        ? extractTableFields($, candidate.elements)
        : extractListFields($, candidate.elements);
    if (fields.length === 0) continue;

    if (!fallbackPrimary) {
      fallbackPrimary = { group: candidate, fields, itemCount: candidate.elements.length };
    }

    const probeTool: ToolSpec = {
      id: 'probe',
      name: 'probe',
      description: 'probe',
      kind: 'collection',
      method: 'GET',
      urlTemplate: url,
      containerSelector: candidate.containerSelector,
      minItems: 1,
      params: [],
      fields,
    };

    const extraction = extractToolData(rawHtml, probeTool, url, {}, $);
    const validation = validateExtraction(probeTool, extraction, rawHtml);
    if (validation.valid) {
      const rankScore =
        candidate.score +
        validation.requiredCoverage * 35 +
        validation.typeAccuracy * 25 +
        Math.min(fields.length, 6) * 5;
      if (rankScore > bestValidatedScore) {
        bestValidatedScore = rankScore;
        selectedPrimary = {
          group: candidate,
          fields,
          itemCount: extraction.rawItemCount,
        };
      }
    }
  }

  const chosen = selectedPrimary ?? fallbackPrimary;

  if (chosen) {
    const { group: primary, fields } = chosen;
    const entity = primary.entityHint || 'items';
    const listName = `list_${entity}`;
    usedToolNames.add(listName);

    const listParams: ToolParam[] = [
      {
        name: 'limit',
        type: 'number',
        description: 'Maximum number of items to return',
        required: false,
        in: 'filter',
      },
      {
        name: 'query',
        type: 'string',
        description: 'Optional text filter across item fields',
        required: false,
        in: 'filter',
      },
    ];

    if (fields.some((f) => f.name === 'category')) {
      listParams.push({
        name: 'category',
        type: 'string',
        description: 'Filter items by category',
        required: false,
        in: 'filter',
      });
    }

    if (paginationSelector) {
      listParams.push({
        name: 'maxPages',
        type: 'number',
        description: 'Maximum pages to fetch via pagination (1-5)',
        required: false,
        defaultValue: 1,
        in: 'filter',
      });
    }

    const containerFingerprint = buildSemanticFingerprint(
      $,
      primary.elements.slice(0, 6),
      primary.elements.slice(0, 6).map((el) => $(el).text().replace(/\s+/g, ' ').trim()),
      { fieldName: entity, valueType: 'text' },
    );

    const listTool: ToolSpec = {
      id: `tool_${crypto.randomUUID().slice(0, 8)}`,
      name: listName,
      description: `List ${entity} extracted from ${url}`,
      kind: 'collection',
      method: 'GET',
      urlTemplate: url,
      containerSelector: primary.containerSelector,
      containerFallbackSelectors: primary.containerFallbackSelectors,
      containerFingerprint,
      ...(paginationSelector ? { paginationSelector } : {}),
      minItems: 1,
      params: listParams,
      fields,
      baselineSampleCount: chosen.itemCount,
    };
    tools.push(listTool);

    const searchForm = detectSearchForm($, url);
    const searchName = `search_${entity}`;
    if (!usedToolNames.has(searchName)) {
      usedToolNames.add(searchName);
      const searchParams: ToolParam[] = [
        {
          name: 'query',
          type: 'string',
          description: 'Search keyword query',
          required: false,
          defaultValue: '',
          in: searchForm ? 'query' : 'filter',
          ...(searchForm ? { queryParamName: searchForm.queryParamName } : {}),
        },
        {
          name: 'limit',
          type: 'number',
          description: 'Maximum number of results to return',
          required: false,
          in: 'filter',
        },
      ];
      if (paginationSelector) {
        searchParams.push({
          name: 'maxPages',
          type: 'number',
          description: 'Maximum pages to fetch via pagination (1-5)',
          required: false,
          defaultValue: 1,
          in: 'filter',
        });
      }
      tools.push({
        id: `tool_${crypto.randomUUID().slice(0, 8)}`,
        name: searchName,
        description: `Search ${entity} matching a keyword query`,
        kind: 'search',
        method: 'GET',
        urlTemplate: searchForm?.actionUrl ?? url,
        containerSelector: primary.containerSelector,
        containerFallbackSelectors: primary.containerFallbackSelectors,
        containerFingerprint,
        ...(paginationSelector ? { paginationSelector } : {}),
        minItems: 1,
        params: searchParams,
        fields: JSON.parse(JSON.stringify(fields)) as FieldRecipe[],
        baselineSampleCount: chosen.itemCount,
      });
    }

    const urlField = fields.find((f) => f.valueType === 'url');
    const firstRawHref = urlField?.fingerprint.sampleValues[0];
    if (firstRawHref) {
      let resolvedHref: string | undefined;
      try {
        const parsedBase = new URL(url);
        const parsedItem = new URL(firstRawHref, url);
        if (parsedItem.origin === parsedBase.origin && parsedItem.href !== parsedBase.href) {
          resolvedHref = parsedItem.toString();
        }
      } catch {
        resolvedHref = undefined;
      }

      if (resolvedHref) {
        const detailStub = buildLinkedDetailToolStub(entity, resolvedHref, fields);
        if (!usedToolNames.has(detailStub.name)) {
          usedToolNames.add(detailStub.name);
          tools.push(detailStub);
        }
      }
    }
  }

  if (tools.length === 0) {
    const detailTool = buildDetailTool($, url);
    if (detailTool) {
      tools.push(detailTool);
    }
  }

  const structuredTool = buildStructuredTool(url, structured);
  if (structuredTool && !usedToolNames.has(structuredTool.name)) {
    tools.push(structuredTool);
  }

  if (tools.length === 0) {
    const titleText = $('title').first().text().trim() || 'Untitled page';
    tools.push({
      id: `tool_${crypto.randomUUID().slice(0, 8)}`,
      name: 'get_page_summary',
      description: 'Extract basic page title and text summary',
      kind: 'detail',
      method: 'GET',
      urlTemplate: url,
      params: [],
      fields: [
        {
          name: 'title',
          description: 'Document title',
          strategy: 'css',
          selector: 'h1',
          fallbackSelectors: ['title', 'h2'],
          valueType: 'text',
          required: false,
          fingerprint: {
            valueType: 'text',
            lengthMin: titleText.length,
            lengthMax: titleText.length,
            lengthAvg: titleText.length,
            semanticTokens: ['title', 'heading'],
            preferredTags: ['h1', 'title'],
            attributeHints: [],
            structuralDepth: 2,
            sampleValues: [titleText],
          },
        },
        {
          name: 'body_excerpt',
          description: 'Primary page text',
          strategy: 'css',
          selector: 'main',
          fallbackSelectors: ['article', 'body'],
          valueType: 'text',
          required: true,
          fingerprint: {
            valueType: 'text',
            lengthMin: 10,
            lengthMax: 2000,
            lengthAvg: 200,
            semanticTokens: ['main', 'content', 'body'],
            preferredTags: ['main', 'article', 'body'],
            attributeHints: [],
            structuralDepth: 1,
            sampleValues: [$('body').text().replace(/\s+/g, ' ').trim().slice(0, 120)],
          },
        },
      ],
    });
  }

  return tools;
}
