import type { CheerioAPI } from 'cheerio';
import type { AnyNode, Element } from 'domhandler';
import type {
  FieldRecipe,
  HealAttempt,
  SelectorDiff,
  SemanticFingerprint,
  ToolSpec,
  ValidationResult,
} from '../../shared/types.js';
import {
  inferValueType,
  jaccardSimilarity,
  matchesValueType,
} from '../discovery/fingerprint.js';
import {
  extractToolData,
  isLikelyEmptyOrMaintenancePage,
  validateExtraction,
} from './contractValidator.js';
import {
  buildCleanSelector,
  buildFallbackSelectors,
  cssEscapeIdent,
  extractElementTokens,
  getElementClasses,
  getElementTag,
  getRelativeDepth,
  isHashedClass,
  isUtilityClass,
  splitIdentifierTokens,
  stripHashedSuffix,
} from './selectorUtils.js';

export interface Tier2Result {
  succeeded: boolean;
  repairedTool?: ToolSpec;
  diffs: SelectorDiff[];
  validation?: ValidationResult;
  confidence: number;
  attempt: HealAttempt;
}

interface CandidateContainerGroup {
  selector: string;
  elements: Element[];
  kind: 'table' | 'list';
}

interface FieldCandidateMatch {
  selector: string;
  attribute?: string;
  strategy: 'css' | 'attribute';
  score: number;
  values: string[];
  valueSig: string;
  sampleEl: Element;
}

const SKIP_LANDMARKS = new Set(['nav', 'header', 'footer', 'aside', 'script', 'style', 'noscript']);

const TOKEN_SYNONYM_GROUPS: string[][] = [
  ['title', 'name', 'heading', 'headline', 'product', 'item', 'label', 'subject', 'book', 'model', 'role', 'position', 'job'],
  ['price', 'cost', 'amount', 'amt', 'fee', 'rate', 'pricing', 'usd', 'eur', 'gbp', 'money', 'msrp', 'salary', 'comp', 'compensation', 'pay'],
  ['description', 'desc', 'summary', 'excerpt', 'blurb', 'details', 'body', 'copy', 'text', 'bio', 'snippet'],
  ['category', 'tag', 'tags', 'type', 'genre', 'department', 'dept', 'group', 'section', 'topic', 'kind', 'skills'],
  ['rating', 'score', 'stars', 'rank', 'review', 'reviews', 'grade'],
  ['stock', 'status', 'availability', 'inventory', 'state', 'badge', 'in-stock'],
  ['date', 'time', 'published', 'updated', 'created', 'posted', 'timestamp', 'when'],
  ['author', 'byline', 'writer', 'seller', 'brand', 'vendor', 'creator', 'publisher', 'company', 'employer', 'org', 'organization'],
  ['url', 'link', 'href', 'permalink', 'detail', 'action', 'more', 'apply'],
  ['image', 'img', 'photo', 'thumb', 'thumbnail', 'picture', 'avatar', 'cover', 'media'],
  ['sku', 'code', 'id', 'ref', 'isbn', 'identifier', 'serial'],
  ['location', 'city', 'country', 'region', 'address', 'place', 'remote'],
];

const SYNONYM_LOOKUP = new Map<string, Set<string>>();
for (const group of TOKEN_SYNONYM_GROUPS) {
  const groupSet = new Set(group);
  for (const word of group) {
    SYNONYM_LOOKUP.set(word, groupSet);
  }
}

function expandTokensWithSynonyms(tokens: string[]): string[] {
  const expanded = new Set<string>();
  for (const tok of tokens) {
    const low = tok.toLowerCase();
    expanded.add(low);
    const syns = SYNONYM_LOOKUP.get(low);
    if (syns) {
      for (const s of syns) expanded.add(s);
    }
  }
  return Array.from(expanded);
}

function deepClone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

function isInsideSkippedLandmark(el: Element): boolean {
  let curr: AnyNode | null = el.parent;
  while (curr) {
    if (curr.type === 'tag') {
      const tag = getElementTag(curr as Element);
      if (SKIP_LANDMARKS.has(tag)) return true;
      const role = ((curr as Element).attribs?.role ?? '').toLowerCase();
      if (role === 'navigation' || role === 'banner' || role === 'contentinfo') {
        return true;
      }
    }
    curr = curr.parent;
  }
  return false;
}

function getTagFamily(tag: string): string {
  if (['h1', 'h2', 'h3', 'h4', 'h5', 'h6'].includes(tag)) return 'heading';
  if (['p', 'div', 'section', 'article', 'blockquote'].includes(tag)) return 'block';
  if (['span', 'strong', 'em', 'b', 'i', 'small', 'mark', 'label'].includes(tag)) return 'inline';
  if (['td', 'th', 'dd'].includes(tag)) return 'cell';
  return tag;
}

function computeTagCompatibility(candTag: string, preferredTags: string[]): number {
  if (preferredTags.length === 0) return 0.5;
  if (preferredTags.includes(candTag)) return 1.0;
  const candFamily = getTagFamily(candTag);
  if (candFamily === 'cell' || preferredTags.some((t) => getTagFamily(t) === 'cell')) {
    return 0.65;
  }
  if (preferredTags.some((t) => getTagFamily(t) === candFamily)) {
    return 0.75;
  }
  if (
    (candFamily === 'heading' && preferredTags.includes('a')) ||
    (candTag === 'a' && preferredTags.some((t) => getTagFamily(t) === 'heading'))
  ) {
    return 0.7;
  }
  return 0.25;
}

function computeLengthSimilarity(values: string[], fp: SemanticFingerprint): number {
  if (values.length === 0 || fp.lengthAvg <= 0) return 0.5;
  const avg = values.reduce((s, v) => s + v.length, 0) / values.length;
  const ratio = Math.min(avg, fp.lengthAvg) / Math.max(avg, fp.lengthAvg);
  const inBounds = avg >= fp.lengthMin * 0.5 && avg <= Math.max(fp.lengthMax * 2.0, fp.lengthMax + 40);
  return inBounds ? Math.min(1, ratio * 0.8 + 0.2) : ratio * 0.7;
}

function computeSampleOverlap(values: string[], sampleValues: string[]): number {
  if (values.length === 0 || sampleValues.length === 0) return 0;
  const normalizedSamples = sampleValues.map((s) => s.toLowerCase().trim()).filter(Boolean);
  const normalizedValues = values.map((v) => v.toLowerCase().trim()).filter(Boolean);

  let exactMatches = 0;
  for (const v of normalizedValues) {
    if (normalizedSamples.includes(v)) {
      exactMatches++;
    }
  }
  if (exactMatches > 0) {
    return Math.min(1, exactMatches / Math.min(normalizedSamples.length, normalizedValues.length));
  }

  const sampleWords = new Set(normalizedSamples.flatMap((s) => splitIdentifierTokens(s)));
  const valWords = new Set(normalizedValues.flatMap((v) => splitIdentifierTokens(v)));
  if (sampleWords.size === 0 || valWords.size === 0) return 0;
  return jaccardSimilarity(Array.from(sampleWords), Array.from(valWords)) * 0.8;
}

function buildContainerGroupSelector($: CheerioAPI, elements: Element[]): string {
  const first = elements[0];
  const tag = getElementTag(first);

  if (tag === 'tr') {
    const $table = $(first).closest('table');
    const tableNode = $table[0];
    const tableSel =
      tableNode && tableNode.type === 'tag'
        ? buildCleanSelector($, tableNode as Element)
        : 'table';
    const inTbody = $(first).parent().prop('tagName')?.toLowerCase() === 'tbody';
    const firstClasses = getElementClasses(first).filter((c) => !isUtilityClass(c));
    const sharedClean = firstClasses.filter(
      (c) => !isHashedClass(c) && elements.every((el) => getElementClasses(el).includes(c)),
    );
    const trCandidates: string[] = [];
    if (sharedClean.length > 0) {
      trCandidates.push(`tr.${cssEscapeIdent(sharedClean[0])}`);
    }
    trCandidates.push(
      inTbody ? `${tableSel} > tbody > tr` : `${tableSel} > tr`,
      inTbody ? `${tableSel} tbody tr` : `${tableSel} tr`,
    );
    let bestTr = trCandidates[0];
    let bestTrDiff = Number.POSITIVE_INFINITY;
    for (const cand of trCandidates) {
      try {
        const matched = $(cand).toArray();
        if (!elements.every((el) => matched.includes(el))) continue;
        const diff = Math.abs(matched.length - elements.length);
        if (diff < bestTrDiff) {
          bestTrDiff = diff;
          bestTr = cand;
          if (diff === 0) break;
        }
      } catch {
        void 0;
      }
    }
    return bestTr;
  }

  const firstClasses = getElementClasses(first).filter((c) => !isUtilityClass(c));
  const candidates: string[] = [];

  for (const cls of firstClasses) {
    if (!isHashedClass(cls) && elements.every((el) => getElementClasses(el).includes(cls))) {
      candidates.push(`${tag}.${cssEscapeIdent(cls)}`);
      candidates.push(`.${cssEscapeIdent(cls)}`);
    }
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
      candidates.push(`${tag}[class*="${prefix}"]`);
      candidates.push(`[class*="${prefix}"]`);
    }
  }

  for (const attr of ['data-testid', 'data-role', 'data-type', 'itemtype', 'role']) {
    const val = first.attribs?.[attr];
    if (val && elements.every((el) => el.attribs?.[attr] === val)) {
      candidates.push(`${tag}[${attr}="${val}"]`);
      candidates.push(`[${attr}="${val}"]`);
    }
  }

  if (first.parent && first.parent.type === 'tag') {
    const parentSel = buildCleanSelector($, first.parent as Element);
    if (parentSel) {
      candidates.push(`${parentSel} > ${tag}`);
    }
  }

  candidates.push(tag);

  let best = candidates[0];
  let bestDiff = Number.POSITIVE_INFINITY;
  for (const cand of candidates) {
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
  return best;
}

function collectCandidateContainerGroups($: CheerioAPI): CandidateContainerGroup[] {
  const groups: CandidateContainerGroup[] = [];
  const seenKey = new Set<string>();

  const registerGroup = (elements: Element[], kind: 'table' | 'list') => {
    if (elements.length < 2) return;
    const selector = buildContainerGroupSelector($, elements);
    if (!selector || seenKey.has(selector)) return;
    seenKey.add(selector);
    groups.push({ selector, elements, kind });
  };

  $('table').each((_, tableEl) => {
    if (isInsideSkippedLandmark(tableEl)) return;
    const $table = $(tableEl);
    const directTbodyRows = $table.children('tbody').children('tr').toArray();
    const directRows =
      directTbodyRows.length >= 2 ? directTbodyRows : $table.children('tr').toArray();
    const dataRows = directRows.filter((tr) => {
      const $cells = $(tr).children('td');
      return $cells.length >= 2 && $cells.find('table').length === 0;
    });
    if (dataRows.length < 2) return;

    const rowBuckets = new Map<string, Element[]>();
    for (const tr of dataRows) {
      const clsSig = getElementClasses(tr)
        .filter((c) => !isUtilityClass(c))
        .map((c) => stripHashedSuffix(c) ?? '')
        .filter(Boolean)
        .sort()
        .slice(0, 2)
        .join('.');
      const key = `${clsSig}|cols:${$(tr).children('td').length}`;
      const list = rowBuckets.get(key) ?? [];
      list.push(tr);
      rowBuckets.set(key, list);
    }

    for (const bucket of rowBuckets.values()) {
      if (bucket.length >= 2) {
        registerGroup(bucket, 'table');
      }
    }
  });

  $('body, main, section, div, ul, ol').each((_, parentEl) => {
    if (isInsideSkippedLandmark(parentEl)) return;
    const children = $(parentEl)
      .children()
      .toArray()
      .filter(
        (c): c is Element =>
          c.type === 'tag' &&
          ['article', 'li', 'div', 'section'].includes(getElementTag(c)),
      );
    if (children.length < 2) return;

    const buckets = new Map<string, Element[]>();
    for (const child of children) {
      const text = $(child).text().replace(/\s+/g, ' ').trim();
      if (text.length < 8) continue;
      const tag = getElementTag(child);
      const sigClasses = getElementClasses(child)
        .filter((c) => !isUtilityClass(c))
        .map((c) => stripHashedSuffix(c) ?? '')
        .filter(Boolean)
        .sort()
        .slice(0, 2)
        .join('.');
      const key = `${tag}|${sigClasses}`;
      const list = buckets.get(key) ?? [];
      list.push(child);
      buckets.set(key, list);
    }

    for (const elems of buckets.values()) {
      if (elems.length < 2) continue;
      const allThinLinks = elems.every(
        (el) =>
          $(el).children().length === 1 &&
          $(el).children('a').length === 1 &&
          $(el).text().trim().length < 35,
      );
      if (allThinLinks) continue;

      registerGroup(elems, 'list');

      let innerElems = elems;
      for (let depth = 0; depth < 3; depth++) {
        const unwrapped: Element[] = [];
        for (const el of innerElems) {
          const tagKids = $(el)
            .children()
            .toArray()
            .filter((k): k is Element => k.type === 'tag');
          if (tagKids.length === 1) {
            unwrapped.push(tagKids[0]);
          }
        }
        if (unwrapped.length === innerElems.length) {
          registerGroup(unwrapped, 'list');
          innerElems = unwrapped;
        } else {
          break;
        }
      }
    }
  });

  return groups;
}

function isLeafCandidate($: CheerioAPI, el: Element): boolean {
  const tag = getElementTag(el);
  if (['img', 'time', 'a', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'td', 'dd'].includes(tag)) {
    return true;
  }
  const blockChildren = $(el)
    .children()
    .toArray()
    .filter((c): c is Element => {
      if (c.type !== 'tag') return false;
      const t = getElementTag(c);
      return !['strong', 'em', 'b', 'i', 'small', 'mark', 'abbr', 'br'].includes(t);
    });
  return blockChildren.length === 0;
}

function scoreFieldCandidate(
  $: CheerioAPI,
  field: FieldRecipe,
  el: Element,
  rootEl: Element | undefined,
  attribute: string | undefined,
  values: string[],
  coverage: number,
): number {
  const fp = field.fingerprint;
  if (values.length === 0 || coverage < 0.4) return 0;

  const typeMatchCount = values.filter((v) => matchesValueType(v, field.valueType)).length;
  const typeMatchRatio = typeMatchCount / values.length;

  if (field.valueType !== 'text' && typeMatchRatio < 0.6) {
    return 0;
  }

  let typeScore = typeMatchRatio;
  if (field.valueType === 'text') {
    const inferred = inferValueType(values, { attribute, tagName: getElementTag(el) });
    if (['price', 'url', 'image', 'email'].includes(inferred)) {
      typeScore = 0.15;
    } else if (inferred === 'date' || inferred === 'number') {
      const fpTokens = new Set([...fp.semanticTokens, ...splitIdentifierTokens(field.name)]);
      const expectsNumOrDate = [
        'rating',
        'score',
        'stars',
        'count',
        'year',
        'date',
        'sku',
        'id',
        'stock',
        'rank',
      ].some((k) => fpTokens.has(k));
      typeScore = expectsNumOrDate ? 0.85 : 0.35;
    }
  }

  const candTokens = extractElementTokens($, el);
  const fpRawTokens = Array.from(
    new Set([...fp.semanticTokens, ...splitIdentifierTokens(field.name)]),
  );
  const exactTokenSim = jaccardSimilarity(candTokens, fpRawTokens);
  const expandedTokenSim = jaccardSimilarity(
    expandTokensWithSynonyms(candTokens),
    expandTokensWithSynonyms(fpRawTokens),
  );
  const tokenScore = Math.max(exactTokenSim, expandedTokenSim * 0.92);

  const lengthScore = computeLengthSimilarity(values, fp);

  const candTag = getElementTag(el);
  let tagScore = computeTagCompatibility(candTag, fp.preferredTags);
  if (field.attribute && attribute === field.attribute) {
    tagScore = Math.min(1, tagScore + 0.2);
  } else if (field.attribute && attribute !== field.attribute) {
    tagScore *= 0.4;
  }

  const sampleScore = computeSampleOverlap(values, fp.sampleValues);
  const candDepth = getRelativeDepth(el, rootEl);
  const depthScore = 1 / (1 + Math.abs(candDepth - fp.structuralDepth));

  const baseScore =
    typeScore * 0.35 +
    tokenScore * 0.3 +
    lengthScore * 0.15 +
    tagScore * 0.12 +
    depthScore * 0.08;

  const score = Math.min(1, baseScore * (0.75 + 0.25 * coverage) + sampleScore * 0.18);
  return score;
}

function gatherCandidateSelectorsInScopes(
  $: CheerioAPI,
  scopes: Element[],
  isCollection: boolean,
): Array<{
  selector: string;
  attribute?: string;
  sampleEl: Element;
  values: string[];
  coverage: number;
  valueSig: string;
}> {
  const firstScope = scopes[0];
  if (!firstScope) return [];

  const descendants = $(firstScope)
    .find('h1, h2, h3, h4, h5, h6, a[href], img[src], time, td, dd, p, span, strong, em, small, div')
    .toArray();

  const seenModeSelector = new Set<string>();
  const candidates: Array<{
    selector: string;
    attribute?: string;
    sampleEl: Element;
    values: string[];
    coverage: number;
    valueSig: string;
  }> = [];

  const evalCandidate = (el: Element, attribute?: string) => {
    const selector = buildCleanSelector($, el, isCollection ? firstScope : undefined);
    if (!selector) return;
    const modeKey = `${selector}|${attribute ?? 'text'}`;
    if (seenModeSelector.has(modeKey)) return;
    seenModeSelector.add(modeKey);

    const values: string[] = [];
    let hits = 0;
    for (const scope of scopes) {
      try {
        const $m = isCollection ? $(scope).find(selector).first() : $(selector).first();
        if ($m.length > 0) {
          const raw = attribute ? ($m.attr(attribute) ?? '') : $m.text();
          const cleaned = raw.replace(/\s+/g, ' ').trim();
          if (cleaned) {
            hits++;
            values.push(cleaned);
          }
        }
      } catch {
        void 0;
      }
    }
    if (values.length === 0) return;
    const coverage = hits / scopes.length;
    candidates.push({
      selector,
      attribute,
      sampleEl: el,
      values,
      coverage,
      valueSig: `${attribute ?? 'text'}::${values.slice(0, 3).join('||')}`,
    });
  };

  for (const el of descendants) {
    if (!isLeafCandidate($, el)) continue;
    const tag = getElementTag(el);
    if (tag === 'img') {
      if (el.attribs?.src) evalCandidate(el, 'src');
      continue;
    }
    if (tag === 'a') {
      if (el.attribs?.href && !el.attribs.href.startsWith('#') && !el.attribs.href.startsWith('javascript:')) {
        evalCandidate(el, 'href');
      }
      evalCandidate(el, undefined);
      continue;
    }
    if (tag === 'time' && el.attribs?.datetime) {
      evalCandidate(el, 'datetime');
    }
    evalCandidate(el, undefined);
  }

  return candidates;
}

function matchFieldsToScopes(
  $: CheerioAPI,
  tool: ToolSpec,
  scopes: Element[],
  isCollection: boolean,
): { matchedFields: FieldRecipe[]; avgScore: number } {
  const pool = gatherCandidateSelectorsInScopes($, scopes, isCollection);
  const firstScope = isCollection ? scopes[0] : undefined;

  interface Pair {
    fieldIdx: number;
    candIdx: number;
    match: FieldCandidateMatch;
  }

  const pairs: Pair[] = [];
  for (let fIdx = 0; fIdx < tool.fields.length; fIdx++) {
    const field = tool.fields[fIdx];
    for (let cIdx = 0; cIdx < pool.length; cIdx++) {
      const cand = pool[cIdx];
      if (field.valueType === 'url' && cand.attribute !== 'href') continue;
      if (field.valueType === 'image' && cand.attribute !== 'src') continue;
      if (
        field.valueType !== 'url' &&
        field.valueType !== 'image' &&
        (cand.attribute === 'href' || cand.attribute === 'src')
      ) {
        continue;
      }

      const score = scoreFieldCandidate(
        $,
        field,
        cand.sampleEl,
        firstScope,
        cand.attribute,
        cand.values,
        cand.coverage,
      );
      if (score >= 0.35) {
        pairs.push({
          fieldIdx: fIdx,
          candIdx: cIdx,
          match: {
            selector: cand.selector,
            attribute: cand.attribute,
            strategy: cand.attribute ? 'attribute' : 'css',
            score,
            values: cand.values,
            valueSig: cand.valueSig,
            sampleEl: cand.sampleEl,
          },
        });
      }
    }
  }

  pairs.sort((a, b) => b.match.score - a.match.score);

  const assignedField = new Map<number, FieldCandidateMatch>();
  const usedCandKeys = new Set<string>();
  const usedValueSigs = new Set<string>();

  for (const p of pairs) {
    if (assignedField.has(p.fieldIdx)) continue;
    const candKey = `${p.match.selector}|${p.match.attribute ?? 'text'}`;
    if (usedCandKeys.has(candKey) || usedValueSigs.has(p.match.valueSig)) continue;
    assignedField.set(p.fieldIdx, p.match);
    usedCandKeys.add(candKey);
    usedValueSigs.add(p.match.valueSig);
  }

  const matchedFields: FieldRecipe[] = tool.fields.map((field, idx) => {
    const match = assignedField.get(idx);
    if (!match) return deepClone(field);
    const fallbacks = buildFallbackSelectors($, match.sampleEl, match.selector, firstScope);
    return {
      ...deepClone(field),
      strategy: match.strategy,
      selector: match.selector,
      ...(match.attribute ? { attribute: match.attribute } : {}),
      fallbackSelectors: Array.from(new Set([...fallbacks, ...field.fallbackSelectors])).slice(0, 5),
    };
  });

  const requiredIndices = tool.fields
    .map((f, idx) => (f.required ? idx : -1))
    .filter((i) => i >= 0);
  const scoredIndices = requiredIndices.length > 0 ? requiredIndices : tool.fields.map((_, i) => i);
  const totalScore = scoredIndices.reduce(
    (sum, idx) => sum + (assignedField.get(idx)?.score ?? 0),
    0,
  );
  const avgScore = scoredIndices.length > 0 ? totalScore / scoredIndices.length : 0;

  return { matchedFields, avgScore };
}

function computeDiffs(before: ToolSpec, after: ToolSpec): SelectorDiff[] {
  const diffs: SelectorDiff[] = [];
  if ((before.containerSelector ?? '') !== (after.containerSelector ?? '')) {
    diffs.push({
      toolName: after.name,
      target: 'container',
      before: before.containerSelector ?? '',
      after: after.containerSelector ?? '',
    });
  }
  for (let i = 0; i < after.fields.length; i++) {
    const bField = before.fields[i];
    const aField = after.fields[i];
    if (!bField || !aField) continue;
    if (bField.selector !== aField.selector || bField.strategy !== aField.strategy) {
      diffs.push({
        toolName: after.name,
        fieldName: aField.name,
        target: 'field',
        before: bField.selector,
        after: aField.selector,
        beforeStrategy: bField.strategy,
        afterStrategy: aField.strategy,
      });
    }
  }
  return diffs;
}

export function runTier2Synthesizer(
  $: CheerioAPI,
  html: string,
  tool: ToolSpec,
  baseUrl: string,
): Tier2Result {
  const startedAt = Date.now();

  if (isLikelyEmptyOrMaintenancePage(html, $)) {
    return {
      succeeded: false,
      diffs: [],
      confidence: 0,
      attempt: {
        tier: 2,
        strategyName: 'deterministic_fingerprint_synthesizer',
        succeeded: false,
        confidence: 0,
        durationMs: Date.now() - startedAt,
        reason: 'Target page is empty or in maintenance mode; refusing to synthesize selectors',
      },
    };
  }

  if (tool.kind === 'structured') {
    return {
      succeeded: false,
      diffs: [],
      confidence: 0,
      attempt: {
        tier: 2,
        strategyName: 'deterministic_fingerprint_synthesizer',
        succeeded: false,
        confidence: 0,
        durationMs: Date.now() - startedAt,
        reason: 'Tier 2 DOM synthesizer does not apply to structured metadata tools',
      },
    };
  }

  let bestCandidate:
    | {
        tool: ToolSpec;
        diffs: SelectorDiff[];
        validation: ValidationResult;
        confidence: number;
      }
    | undefined;

  if (tool.kind === 'collection' || tool.kind === 'search') {
    const groups = collectCandidateContainerGroups($);

    const baselineCount = tool.baselineSampleCount ?? 0;
    const rankedGroups = groups
      .map((g) => {
        const countProx =
          baselineCount > 0
            ? Math.min(g.elements.length, baselineCount) / Math.max(g.elements.length, baselineCount)
            : Math.min(1, g.elements.length / 5);
        return { group: g, preScore: countProx };
      })
      .sort((a, b) => b.preScore - a.preScore)
      .slice(0, 12);

    for (const { group } of rankedGroups) {
      const { matchedFields, avgScore } = matchFieldsToScopes($, tool, group.elements, true);
      if (avgScore < 0.42) continue;

      const candidateTool: ToolSpec = {
        ...deepClone(tool),
        containerSelector: group.selector,
        fields: matchedFields,
      };

      const extraction = extractToolData(html, candidateTool, baseUrl, {}, $);
      const validation = validateExtraction(candidateTool, extraction, html);
      if (!validation.valid) continue;

      const diffs = computeDiffs(tool, candidateTool);
      if (diffs.length === 0) continue;

      const countBonus =
        baselineCount > 0
          ? 0.08 *
            (Math.min(extraction.rawItemCount, baselineCount) /
              Math.max(extraction.rawItemCount, baselineCount))
          : 0.04;
      const confidence = Math.min(
        0.97,
        Math.round(
          (avgScore * 0.58 + validation.requiredCoverage * 0.22 + validation.typeAccuracy * 0.12 + countBonus) *
            1000,
        ) / 1000,
      );

      if (!bestCandidate || confidence > bestCandidate.confidence) {
        bestCandidate = {
          tool: candidateTool,
          diffs,
          validation,
          confidence,
        };
      }
    }
  } else if (tool.kind === 'detail') {
    const rootScope =
      $('main').first()[0] ?? $('article').first()[0] ?? $('body')[0];
    if (rootScope) {
      const { matchedFields, avgScore } = matchFieldsToScopes($, tool, [rootScope], false);
      if (avgScore >= 0.45) {
        const candidateTool: ToolSpec = {
          ...deepClone(tool),
          fields: matchedFields,
        };
        const extraction = extractToolData(html, candidateTool, baseUrl, {}, $);
        const validation = validateExtraction(candidateTool, extraction, html);
        const diffs = computeDiffs(tool, candidateTool);
        if (validation.valid && diffs.length > 0) {
          const confidence = Math.min(
            0.95,
            Math.round(
              (avgScore * 0.6 + validation.requiredCoverage * 0.25 + validation.typeAccuracy * 0.15) *
                1000,
            ) / 1000,
          );
          bestCandidate = {
            tool: candidateTool,
            diffs,
            validation,
            confidence,
          };
        }
      }
    }
  }

  const durationMs = Date.now() - startedAt;

  if (!bestCandidate || bestCandidate.confidence < 0.45) {
    return {
      succeeded: false,
      diffs: [],
      confidence: bestCandidate?.confidence ?? 0,
      attempt: {
        tier: 2,
        strategyName: 'deterministic_fingerprint_synthesizer',
        succeeded: false,
        confidence: bestCandidate?.confidence ?? 0,
        durationMs,
        reason: 'Could not synthesize selectors that pass contract validation with sufficient confidence',
      },
    };
  }

  return {
    succeeded: true,
    repairedTool: bestCandidate.tool,
    diffs: bestCandidate.diffs,
    validation: bestCandidate.validation,
    confidence: bestCandidate.confidence,
    attempt: {
      tier: 2,
      strategyName: 'deterministic_fingerprint_synthesizer',
      succeeded: true,
      confidence: bestCandidate.confidence,
      durationMs,
      reason: `Synthesized ${bestCandidate.diffs.length} clean selector(s) via semantic fingerprint matching (confidence ${Math.round(bestCandidate.confidence * 100)}%)`,
      diffs: bestCandidate.diffs,
      validationSummary: bestCandidate.validation,
    },
  };
}
