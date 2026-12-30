import crypto from 'node:crypto';
import type { CheerioAPI } from 'cheerio';
import type { FieldRecipe, ToolParam, ToolSpec, ValueType } from '../../shared/types.js';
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
import { toSingularEntity } from './domTextUtils.js';
import { buildSemanticFingerprint } from './fingerprint.js';
import type { ExtractedStructuredData } from './structuredExtractor.js';

export { buildDetailTool, buildGroupSelector };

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

    const hasTitleField = fields.some((f) => f.name === 'title' || f.name === 'name');
    const hasUrlField = fields.some((f) => f.valueType === 'url');
    const isUrlOnly = fields.length === 1 && hasUrlField;
    if (isUrlOnly) {
      if (!fallbackPrimary) {
        fallbackPrimary = { group: candidate, fields, itemCount: candidate.elements.length };
      }
      continue;
    }

    if (!fallbackPrimary || (fallbackPrimary.fields.length === 1 && fallbackPrimary.fields[0].valueType === 'url')) {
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
    const titlePopulated = extraction.items.filter((item) => {
      const v = item.title ?? item.name;
      return typeof v === 'string' && v.trim().length > 0;
    }).length;
    const titleCoverageOk =
      !hasTitleField || extraction.items.length === 0 || titlePopulated / extraction.items.length >= 0.5;
    if (validation.valid && titleCoverageOk) {
      const semanticMetaCount = fields.filter(
        (f) => !['title', 'name', 'url', 'image'].includes(f.name) && !/^field_\d+$/.test(f.name),
      ).length;
      const genericFieldCount = fields.filter((f) => /^field_\d+$/.test(f.name)).length;
      const rankScore =
        candidate.score +
        Math.min(extraction.rawItemCount, 25) * 2 +
        validation.requiredCoverage * 35 +
        validation.typeAccuracy * 25 +
        Math.min(fields.length, 6) * 10 +
        (hasTitleField && hasUrlField ? 20 : 0) +
        (hasUrlField ? Math.min(semanticMetaCount, 2) * 12 : 0) -
        genericFieldCount * 15;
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
            if (NON_DETAIL_EXT_RE.test(parsedItem.pathname)) continue;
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
