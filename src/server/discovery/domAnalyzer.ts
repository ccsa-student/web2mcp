import crypto from 'node:crypto';
import type { CheerioAPI } from 'cheerio';
import type { AnyNode, Element } from 'domhandler';
import type { FieldRecipe, ToolParam, ToolSpec, ValueType } from '../../shared/types.js';
import { isChangingLink } from '../growth/linkPatterns.js';
import { extractToolData, validateExtraction } from '../healing/contractValidator.js';
import {
  cssEscapeIdent,
  getElementClasses,
  isHashedClass,
  isUtilityClass,
  stripHashedSuffix,
} from '../healing/selectorUtils.js';
import {
  buildGroupSelector,
  detectRepeatingCollections,
  type CandidateGroup,
} from './domCollectionDetector.js';
import {
  buildDetailTool,
  extractListFields,
  extractTableFields,
} from './domFieldExtractor.js';
import { dropUnshown } from './domTextUtils.js';
import { buildSemanticFingerprint } from './fingerprint.js';
import { withNearbyFields } from './nearbyFields.js';
import { toSingularEntity } from './wordForms.js';
import { itemRows } from '../healing/tableGrid.js';
import type { ExtractedStructuredData } from './structuredExtractor.js';

export { buildDetailTool, buildGroupSelector };

export const LINK_BARS = ['nav[aria-label*="pagination" i] a[href]', '.pagination a[href]', '.pager a[href]'];

export const NEXT_TEXT = /^(?:next(?:\s+page)?|more|older(?:\s+posts)?|next\s*[›»>→]|[›»>])$/i;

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
    ...LINK_BARS,
  ];
  for (const sel of candidates) {
    try {
      const $matches = $(sel).filter((_, el) => {
        const href = $(el).attr('href')?.trim();
        return Boolean(href && !href.startsWith('#') && !href.startsWith('javascript:'));
      });
      if ($matches.length > 0) {
        if (LINK_BARS.includes(sel)) {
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
    return NEXT_TEXT.test(text);
  });
  if ($textNext.length > 0) {
    const first = $textNext[0];
    const isShared = (selector: string) => $(selector).length > $textNext.length;
    const cls = getElementClasses(first).find((c) => !isUtilityClass(c) && !isHashedClass(c));
    if (cls && !isShared(`a.${cssEscapeIdent(cls)}`)) {
      return `a.${cssEscapeIdent(cls)}`;
    }
    const prefix = getElementClasses(first)
      .map((c) => stripHashedSuffix(c))
      .find((p): p is string => Boolean(p && p.length >= 3));
    if (prefix && !isShared(`a[class*="${prefix}"]`)) {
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
  let baseParsed: URL | undefined;
  try {
    baseParsed = new URL(baseUrl);
  } catch {
    baseParsed = undefined;
  }
  const $forms = $('form');
  for (let i = 0; i < $forms.length; i++) {
    const $form = $forms.eq(i);
    if ($form.closest('header, nav, footer, aside, [role="banner"], [role="navigation"]').length > 0) {
      continue;
    }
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
        const parsedAction = new URL(action, baseUrl);
        if (
          baseParsed &&
          (parsedAction.origin !== baseParsed.origin ||
            parsedAction.pathname.replace(/\/+$/, '') !== baseParsed.pathname.replace(/\/+$/, ''))
        ) {
          continue;
        }
        actionUrl = parsedAction.toString();
      } catch {
        continue;
      }
    }
    return { actionUrl, queryParamName: paramName };
  }
  return undefined;
}

function buildLinkedDetailToolStub(
  entity: string,
  sampleUrl: string,
  collectionFields: FieldRecipe[],
  sourceCollectionTool: string,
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
      multiple: true,
      transform: 'join_text',
      fingerprint: {
        valueType: 'text',
        lengthMin: 15,
        lengthMax: 6000,
        lengthAvg: 400,
        semanticTokens: ['description', 'summary', 'details'],
        preferredTags: ['p', 'div'],
        attributeHints: [],
        structuralDepth: 2,
        sampleValues:
          collectionFields.find((f) => f.name === 'description')?.fingerprint.sampleValues ?? [],
      },
    },
    {
      name: 'date',
      description: 'Item publication date',
      strategy: 'css',
      selector: 'time',
      fallbackSelectors: ['[itemprop="datePublished"]'],
      jsonPath: 'datePublished',
      valueType: 'date',
      required: false,
      transform: 'date',
      fingerprint: {
        valueType: 'date',
        lengthMin: 6,
        lengthMax: 40,
        lengthAvg: 16,
        semanticTokens: ['date', 'published', 'time'],
        preferredTags: ['time'],
        attributeHints: ['datetime'],
        structuralDepth: 2,
        sampleValues: [],
      },
    },
  ];

  return {
    id: `tool_${crypto.randomUUID().slice(0, 8)}`,
    name: `get_${singular}_detail`,
    description: `Fetch detailed fields for a single ${singular} by name/query (resolved via ${sourceCollectionTool}) or direct URL`,
    kind: 'detail',
    method: 'GET',
    urlTemplate: sampleUrl,
    sourceCollectionTool,
    params: [
      {
        name: 'query',
        type: 'string',
        description: `Item name or keyword to look up via ${sourceCollectionTool} when url is omitted`,
        required: false,
        in: 'filter',
      },
      {
        name: 'url',
        type: 'string',
        description: `Direct ${singular} detail page URL (optional if query is provided)`,
        required: false,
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

interface ProbedList {
  group: CandidateGroup;
  fields: FieldRecipe[];
  itemCount: number;
  rankScore: number;
}

const MAX_OTHER_LISTS = 3;
const MIN_OTHER_LIST_ITEMS = 5;

function buildListTool(
  $: CheerioAPI,
  url: string,
  name: string,
  description: string,
  list: ProbedList,
  paginationSelector?: string,
): ToolSpec {
  const { group: primary, fields } = list;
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
    { fieldName: primary.entityHint || 'items', valueType: 'text' },
  );

  return {
    id: `tool_${crypto.randomUUID().slice(0, 8)}`,
    name,
    description,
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
    baselineSampleCount: list.itemCount,
  };
}

export const LINK_LISTS: Record<string, string> = {
  linked_entries: 'Links inside each item of the main list on',
  headlines: 'Linked headings across',
  headlines_on_site: 'Linked headings that lead to other pages of this site, across',
};
const OUTSIDE_PAGE_FURNITURE = ':not(:is(header, footer, nav, aside) *)';
const LINKED_HEADING_SHAPES = [
  ':is(h1, h2, h3, h4, h5) a[href]:not([href^="#"])',
  'a[href]:not([href^="#"]):has(h1, h2, h3, h4, h5)',
].map((shape) => shape + OUTSIDE_PAGE_FURNITURE);

function generatedGroup(containerSelector: string, elements: Element[], entityHint: string): CandidateGroup {
  return { containerSelector, containerFallbackSelectors: [], elements, kind: 'list', score: 0, entityHint };
}

function inItsBox($: CheerioAPI, group: CandidateGroup): CandidateGroup {
  const selector = `:is(article, li):has(${group.containerSelector})${OUTSIDE_PAGE_FURNITURE}`;
  const boxes = $(selector).toArray() as Element[];
  const boxed = boxes.map((box) => group.elements.filter((link) => $.contains(box, link)));
  const isOnePerBox =
    boxed.flat().length === group.elements.length && boxed.every((links) => new Set(links.map((link) => link.attribs.href)).size === 1);
  return isOnePerBox ? generatedGroup(selector, boxes, group.entityHint) : group;
}

function linkedHeadings($: CheerioAPI, url: string, listed: ProbedList[]): (CandidateGroup | undefined)[] {
  const [selector, elements] = LINKED_HEADING_SHAPES.map((shape) => [shape, $(shape).toArray() as Element[]] as const).sort(
    (x, y) => y[1].length - x[1].length,
  )[0];
  const held = (links: Element[], list: ProbedList) => {
    const parts = new Set([...itemParts($, list), ...($(list.group.containerSelector).toArray() as Element[])]);
    return links.filter((el) => isInside([el], parts) || wraps([el], parts)).length;
  };
  const isSpread = listed.every(
    (list) => elements.length > list.itemCount && held(elements, list) < elements.length * 0.8,
  );
  const onThisSite = `${selector}:is(:not([href^="http"]):not([href^="//"]), [href^="${new URL(url).origin}/"])`;
  const staying = $(onThisSite).toArray() as Element[];
  const leaving = elements.filter((el) => !staying.includes(el));
  const areMixedIn = listed.every((list) => held(staying, list) < staying.length * 0.8 || held(leaving, list) > 0);
  return [
    elements.length >= MIN_OTHER_LIST_ITEMS && isSpread ? generatedGroup(selector, elements, 'headlines') : undefined,
    Math.min(staying.length, leaving.length) >= MIN_OTHER_LIST_ITEMS && areMixedIn
      ? generatedGroup(onThisSite, staying, 'headlines_on_site')
      : undefined,
  ];
}

function linkedEntries($: CheerioAPI, url: string, list: ProbedList): CandidateGroup | undefined {
  const staysOnSite = (link: Element) =>
    URL.canParse(link.attribs.href, url) && new URL(link.attribs.href, url).hostname === new URL(url).hostname;
  const byClass = new Map<string, Element[]>();
  for (const link of $(list.group.elements).find('a[class][href]').toArray()) {
    const classes = (link.attribs.class ?? '').trim().split(/\s+/).filter(Boolean).sort().join(' ');
    if (classes) byClass.set(classes, [...(byClass.get(classes) ?? []), link]);
  }
  for (const [classes, links] of byClass) {
    const selector = `a.${classes.split(' ').map(cssEscapeIdent).join('.')}[href]`;
    const targets = new Set(links.map((link) => link.attribs.href));
    if (
      links.length >= list.itemCount * 2 &&
      targets.size >= links.length * 0.9 &&
      links.every(staysOnSite) &&
      $(selector).length === links.length
    ) {
      return generatedGroup(selector, links, 'linked_entries');
    }
  }
  return undefined;
}

function itemParts($: CheerioAPI, list: ProbedList): Set<Element> {
  return new Set(list.group.elements.flatMap((el) => [el, ...$(el).next('dd').toArray()]));
}

function wraps(elements: Element[], taken: Set<Element>): boolean {
  const around = new Set<AnyNode>();
  for (const el of taken) {
    for (let node = el.parent; node; node = node.parent) around.add(node);
  }
  return elements.some((el) => around.has(el));
}

function isInside(elements: Element[], taken: Set<Element>): boolean {
  return elements.some((el) => {
    for (let node: AnyNode | null = el; node; node = node.parent) {
      if (taken.has(node as Element)) return true;
    }
    return false;
  });
}

export function analyzeDomForTools(
  $: CheerioAPI,
  url: string,
  structured: ExtractedStructuredData,
): ToolSpec[] {
  dropUnshown($);
  const tools: ToolSpec[] = [];
  const usedToolNames = new Set<string>();
  const rawHtml = $.html();

  const collections = detectRepeatingCollections($, url);
  const paginationSelector = detectPaginationSelector($);

  const validated: ProbedList[] = [];
  let fallbackPrimary: ProbedList | undefined;

  const probe = (candidate: CandidateGroup, fields: FieldRecipe[]): ProbedList | undefined => {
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
    const isTitled = fields.some((f) => f.name === 'title' || f.name === 'name');
    const titled = extraction.items.filter((item) => String(item.title ?? item.name ?? '').trim());
    if (!validation.valid || (isTitled && titled.length < extraction.items.length * 0.5)) return undefined;
    const rankScore =
      candidate.score +
      validation.requiredCoverage * 35 +
      validation.typeAccuracy * 25 +
      Math.min(fields.length, 6) * 5;
    return { group: candidate, fields, itemCount: extraction.rawItemCount, rankScore };
  };

  for (const candidate of collections.slice(0, 6)) {
    const fields =
      candidate.kind === 'table'
        ? extractTableFields($, candidate.elements, itemRows($, $(candidate.containerSelector).toArray()))
        : extractListFields($, candidate.elements);
    if (fields.length === 0) continue;

    fallbackPrimary ??= { group: candidate, fields, itemCount: candidate.elements.length, rankScore: 0 };

    const probed = probe(candidate, fields);
    if (probed) validated.push(probed);
  }

  validated.sort((x, y) => y.rankScore - x.rankScore);
  const chosen = validated[0] ?? fallbackPrimary;
  const addNearby = (list: ProbedList) => {
    list.fields = withNearbyFields($, url, list.group.elements, list.fields);
  };

  if (chosen) {
    addNearby(chosen);
    const { group: primary, fields } = chosen;
    const entity = primary.entityHint || 'items';
    const listName = `list_${entity}`;
    usedToolNames.add(listName);

    const listTool = buildListTool(
      $,
      url,
      listName,
      `List ${entity} extracted from ${url}`,
      chosen,
      paginationSelector,
    );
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
        containerFingerprint: listTool.containerFingerprint,
        ...(paginationSelector ? { paginationSelector } : {}),
        minItems: 1,
        params: searchParams,
        fields: JSON.parse(JSON.stringify(fields)) as FieldRecipe[],
        baselineSampleCount: chosen.itemCount,
      });
    }

    const urlField = fields.find((f) => f.valueType === 'url');
    const sampleHrefs = urlField?.fingerprint.sampleValues ?? [];
    if (sampleHrefs.length > 0) {
      const NON_DETAIL_EXT_RE =
        /\.(?:png|jpe?g|gif|webp|svg|ico|pdf|zip|gz|tar|mp4|mp3|wav|woff2?|css|js)(?:\?|$)/i;
      const NON_DETAIL_HOST_RE =
        /(?:^|\.)(?:creativecommons\.org|twitter\.com|x\.com|facebook\.com|linkedin\.com)$/i;
      let resolvedHref: string | undefined;
      try {
        const parsedBase = new URL(url);
        const candidates: Array<{ href: string; sameOrigin: boolean }> = [];
        for (const rawHref of sampleHrefs) {
          try {
            const parsedItem = new URL(rawHref, url);
            if (parsedItem.protocol !== 'http:' && parsedItem.protocol !== 'https:') continue;
            if (parsedItem.href === parsedBase.href) continue;
            if (NON_DETAIL_EXT_RE.test(parsedItem.pathname) || isChangingLink(parsedItem.href)) continue;
            if (
              parsedItem.origin !== parsedBase.origin &&
              NON_DETAIL_HOST_RE.test(parsedItem.hostname)
            ) {
              continue;
            }
            candidates.push({
              href: parsedItem.toString(),
              sameOrigin: parsedItem.origin === parsedBase.origin,
            });
          } catch {
            continue;
          }
        }
        candidates.sort((a, b) => Number(b.sameOrigin) - Number(a.sameOrigin));
        resolvedHref = candidates[0]?.href;
      } catch {
        resolvedHref = undefined;
      }

      if (resolvedHref) {
        const detailStub = buildLinkedDetailToolStub(entity, resolvedHref, fields, listName);
        if (!usedToolNames.has(detailStub.name)) {
          usedToolNames.add(detailStub.name);
          tools.push(detailStub);
        }
      }
    }
  }

  const listed = validated.slice(0, 1);
  for (const other of validated.slice(1)) {
    if (listed.length > MAX_OTHER_LISTS) break;
    const items = other.group.elements;
    const holders = listed.filter((list) => isInside(items, itemParts($, list)));
    const isFiner =
      other.group.hasItemLinks === true && holders.every((list) => other.itemCount >= list.itemCount * 2);
    const wrapsListed = listed.some((list) => wraps(items, new Set(list.group.elements)));
    if (other.itemCount < MIN_OTHER_LIST_ITEMS || wrapsListed || (holders.length > 0 && !isFiner)) continue;
    listed.push(other);
    addNearby(other);
    const entity = other.group.entityHint || 'items';
    const sample = $(other.group.elements[0]).text().replace(/\s+/g, ' ').trim().slice(0, 60);
    const taggedName = [`list_${entity}`, `list_${entity}_2`, `list_${entity}_3`, `list_${entity}_4`].find(
      (name) => !usedToolNames.has(name),
    );
    if (!taggedName) break;
    usedToolNames.add(taggedName);
    tools.push(buildListTool($, url, taggedName, `Another list on ${url}, starting with "${sample}"`, other));
  }

  const generated = listed.length > 0 ? [linkedEntries($, url, listed[0]), ...linkedHeadings($, url, listed)] : [];
  for (const found of generated) {
    const group = found && inItsBox($, found);
    const probed = group && probe(group, extractListFields($, group.elements));
    if (!probed) continue;
    addNearby(probed);
    const sample = $(group.elements[0]).text().replace(/\s+/g, ' ').trim().slice(0, 60);
    const description = `${LINK_LISTS[group.entityHint]} ${url}, starting with "${sample}"`;
    tools.push(buildListTool($, url, `list_${group.entityHint}`, description, probed));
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
