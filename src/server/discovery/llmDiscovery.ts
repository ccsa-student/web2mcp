import crypto from 'node:crypto';
import type { CheerioAPI } from 'cheerio';
import type { Element } from 'domhandler';
import type {
  FieldRecipe,
  LlmProviderConfig,
  SemanticFingerprint,
  ToolParam,
  ToolSpec,
  ValidationResult,
  ValueType,
} from '../../shared/types.js';
import { isChangingLink } from '../growth/linkPatterns.js';
import {
  extractToolData,
  isLikelyEmptyOrMaintenancePage,
  validateExtraction,
} from '../healing/contractValidator.js';
import {
  buildDomSkeleton,
  buildFallbackSelectors,
  extractElementTokens,
  getElementTag,
} from '../healing/selectorUtils.js';
import {
  callLlmChatTurn,
  resolveEffectiveLlmConfig,
  type LlmChatMessage,
} from '../healing/tier3LlmHealer.js';
import { detectPaginationSelector } from './domAnalyzer.js';
import { toSnakeCase } from './domTextUtils.js';
import { buildSemanticFingerprint, inferValueType } from './fingerprint.js';
import { pluralizeEntity, toSingularEntity } from './wordForms.js';

export interface LlmDiscoveryOptions {
  $: CheerioAPI;
  html: string;
  url: string;
  llmConfig: LlmProviderConfig;
  existingTools?: ToolSpec[];
  fetchImpl?: typeof fetch;
  maxSkeletonChars?: number;
}

export interface LlmDiscoveryProposalResult {
  entityName: string;
  containerSelector: string;
  containerFallbackSelectors: string[];
  containerFingerprint: SemanticFingerprint;
  fields: FieldRecipe[];
  itemCount: number;
  validation: ValidationResult;
  tools: ToolSpec[];
}

interface RawLlmFieldProposal {
  name?: unknown;
  selector?: unknown;
  attribute?: unknown;
  valueType?: unknown;
  required?: unknown;
}

interface RawLlmDiscoveryProposal {
  entityName?: unknown;
  containerSelector?: unknown;
  fields?: unknown;
}

const VALID_VALUE_TYPES = new Set<ValueType>([
  'text',
  'price',
  'currency',
  'url',
  'email',
  'date',
  'number',
  'boolean',
  'image',
]);

const NON_DETAIL_EXT_RE =
  /\.(?:png|jpe?g|gif|webp|svg|ico|pdf|zip|gz|tar|mp4|mp3|wav|woff2?|css|js)(?:\?|$)/i;
const NON_DETAIL_HOST_RE =
  /(?:^|\.)(?:creativecommons\.org|twitter\.com|x\.com|facebook\.com|linkedin\.com)$/i;

export function genericFieldRatio(tool: ToolSpec): number {
  if (tool.fields.length === 0) return 1;
  const genericCount = tool.fields.filter((f) => /^field_\d+$/.test(f.name)).length;
  return genericCount / tool.fields.length;
}

export function isWeakDeterministicDiscovery(tools: ToolSpec[]): boolean {
  const collectionTools = tools.filter(
    (t) => t.kind === 'collection' && t.sourceMode !== 'json_api',
  );
  if (collectionTools.length === 0) {
    return true;
  }
  const maxItems = Math.max(...collectionTools.map((t) => t.baselineSampleCount ?? 0));
  if (maxItems <= 2) {
    return true;
  }
  return collectionTools.some((t) => genericFieldRatio(t) >= 0.5);
}

export function shouldUpgradeWithLlmProposal(
  existingTools: ToolSpec[],
  proposal: LlmDiscoveryProposalResult,
  explicitAiAssist: boolean,
): boolean {
  const existingCollection = existingTools.find(
    (t) => t.kind === 'collection' && t.sourceMode !== 'json_api',
  );
  if (!existingCollection) {
    return true;
  }

  const proposedListTool = proposal.tools.find((t) => t.kind === 'collection');
  if (!proposedListTool) {
    return false;
  }

  const existingCount = existingCollection.baselineSampleCount ?? 0;
  const existingGeneric = genericFieldRatio(existingCollection);
  const proposedGeneric = genericFieldRatio(proposedListTool);

  if (existingCount <= 2 && proposal.itemCount > existingCount) {
    return true;
  }

  if (
    proposedGeneric < existingGeneric &&
    proposal.itemCount >= Math.max(2, Math.floor(existingCount * 0.5))
  ) {
    return true;
  }

  if (proposal.itemCount > existingCount && proposedGeneric <= existingGeneric) {
    return true;
  }

  if (
    proposal.fields.length > existingCollection.fields.length &&
    proposal.itemCount >= existingCount &&
    proposedGeneric <= existingGeneric
  ) {
    return true;
  }

  if (
    explicitAiAssist &&
    proposedGeneric <= existingGeneric &&
    proposal.itemCount >= existingCount &&
    (proposedGeneric < existingGeneric ||
      proposedListTool.name !== existingCollection.name ||
      proposal.fields.length >= existingCollection.fields.length)
  ) {
    return true;
  }

  return false;
}

export function nameFieldsFromProposal(tools: ToolSpec[], proposal: LlmDiscoveryProposalResult): ToolSpec[] {
  return tools.map((tool) => {
    const taken = new Set(tool.fields.map((field) => field.name));
    const fields = tool.fields.map((field) => {
      if (!/^field_\d+$/.test(field.name)) return field;
      const samples = field.fingerprint.sampleValues;
      const match = proposal.fields.find(({ name, fingerprint: { sampleValues } }) => {
        const shared = samples.filter((value) => sampleValues.includes(value)).length;
        return !taken.has(name) && shared >= 2 && shared === Math.min(samples.length, sampleValues.length);
      });
      if (!match) return field;
      taken.add(match.name);
      return { ...field, name: match.name, description: match.description };
    });
    return { ...tool, fields };
  });
}

export function mergeLlmDiscoveryTools(
  existingTools: ToolSpec[],
  proposal: LlmDiscoveryProposalResult,
): ToolSpec[] {
  const preserved = existingTools.filter(
    (t) => t.kind === 'structured' || t.sourceMode === 'json_api',
  );
  const merged: ToolSpec[] = [...proposal.tools];
  const usedNames = new Set(merged.map((t) => t.name));
  for (const tool of preserved) {
    if (!usedNames.has(tool.name)) {
      usedNames.add(tool.name);
      merged.push(tool);
    }
  }
  return merged;
}

function extractJsonProposal(raw: string): RawLlmDiscoveryProposal | null {
  const trimmed = raw.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1)) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return parsed as RawLlmDiscoveryProposal;
  } catch {
    return null;
  }
}

function isValidCssSelector($: CheerioAPI, selector: string, scopeEl?: Element): boolean {
  const trimmed = selector.trim();
  if (!trimmed) return false;
  if (trimmed === ':scope' || trimmed === '.') {
    return Boolean(scopeEl);
  }
  try {
    if (scopeEl) {
      $(scopeEl).find(trimmed);
    } else {
      $(trimmed);
    }
    return true;
  } catch {
    return false;
  }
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

function buildLinkedDetailStub(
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

function buildDiscoveryPrompt(
  url: string,
  pageTitle: string,
  domSkeleton: string,
  existingTools: ToolSpec[],
): string {
  const existingSummary = existingTools
    .filter((t) => t.kind === 'collection' && t.sourceMode !== 'json_api')
    .map((t) => ({
      toolName: t.name,
      containerSelector: t.containerSelector ?? null,
      itemCount: t.baselineSampleCount ?? 0,
      fields: t.fields.map((f) => ({
        name: f.name,
        selector: f.selector,
        attribute: f.attribute ?? null,
        valueType: f.valueType,
        samples: f.fingerprint.sampleValues.slice(0, 2),
      })),
    }));

  return [
    'You are a DOM schema discovery engine for unlatch.',
    'Given a page URL, page title, existing deterministic discovery summary, and a compact HTML DOM skeleton, identify the primary repeating collection of items on the page and propose clean semantic fields.',
    'Rules:',
    '- Return STRICT JSON only (no prose outside JSON).',
    '- entityName must be a short lowercase plural snake_case noun (e.g., "products", "articles", "jobs", "books", "listings").',
    '- containerSelector must be a valid CSS selector matching each repeating item container (at least 2 items).',
    '- Every field selector must be a valid CSS selector relative to containerSelector (use ":scope" to select the container itself).',
    '- Use semantic snake_case field names (e.g., "title", "price", "author", "date", "url", "summary"); avoid generic names like "field_1".',
    '- Specify attribute: "href" for link URLs and attribute: "src" for image URLs.',
    '- Avoid brittle hashed CSS-in-JS classes; prefer semantic classes, data-* attributes, or clean structural selectors.',
    '- If no repeating collection exists on the page, return {"entityName": "", "containerSelector": "", "fields": []}.',
    'Output JSON schema:',
    '{"entityName": string, "containerSelector": string, "fields": [{"name": string, "selector": string, "attribute"?: string, "valueType"?: "text"|"price"|"currency"|"url"|"email"|"date"|"number"|"boolean"|"image", "required"?: boolean}]}',
    '',
    `PAGE_URL: ${url}`,
    `PAGE_TITLE: ${pageTitle || '(untitled)'}`,
    `EXISTING_DETERMINISTIC_SUMMARY: ${JSON.stringify(existingSummary)}`,
    '',
    'DOM_SKELETON:',
    domSkeleton,
  ].join('\n');
}

export async function proposeDiscoveryWithLlm(
  options: LlmDiscoveryOptions,
): Promise<LlmDiscoveryProposalResult | null> {
  const { $, html, url, existingTools = [] } = options;
  const { config: llmConfig } = resolveEffectiveLlmConfig(options.llmConfig);

  if (!llmConfig.enabled || llmConfig.provider === 'none') {
    return null;
  }

  if (llmConfig.provider !== 'ollama' && (!llmConfig.apiKey || llmConfig.apiKey.trim() === '')) {
    return null;
  }

  if (isLikelyEmptyOrMaintenancePage(html, $)) {
    return null;
  }

  const maxChars = Math.min(options.maxSkeletonChars ?? 10000, 10000);
  const domSkeleton = buildDomSkeleton($, maxChars);
  if (!domSkeleton) {
    return null;
  }

  const pageTitle = $('title').first().text().replace(/\s+/g, ' ').trim();
  const prompt = buildDiscoveryPrompt(url, pageTitle, domSkeleton, existingTools);
  const messages: LlmChatMessage[] = [
    { role: 'system', content: 'Return strict JSON DOM discovery proposals only.' },
    { role: 'user', content: prompt },
  ];

  let rawResponse: string;
  try {
    const turn = await callLlmChatTurn(llmConfig, messages, options.fetchImpl ?? globalThis.fetch);
    rawResponse = turn.content;
  } catch {
    return null;
  }

  const proposal = extractJsonProposal(rawResponse);
  if (!proposal) {
    return null;
  }

  const containerSelector =
    typeof proposal.containerSelector === 'string' ? proposal.containerSelector.trim() : '';
  if (!containerSelector || !isValidCssSelector($, containerSelector)) {
    return null;
  }

  let containerElements: Element[];
  try {
    containerElements = $(containerSelector)
      .toArray()
      .filter((el): el is Element => el.type === 'tag');
  } catch {
    return null;
  }

  if (containerElements.length < 2) {
    return null;
  }

  if (!Array.isArray(proposal.fields) || proposal.fields.length === 0) {
    return null;
  }

  const rawEntity =
    typeof proposal.entityName === 'string' ? toSnakeCase(proposal.entityName.trim()) : '';
  const entityName = rawEntity.length >= 2 ? pluralizeEntity(rawEntity) : 'items';

  const firstContainer = containerElements[0];
  const usedFieldNames = new Set<string>();
  const fields: FieldRecipe[] = [];

  for (let i = 0; i < proposal.fields.length; i++) {
    const rawField = proposal.fields[i] as RawLlmFieldProposal;
    if (!rawField || typeof rawField !== 'object') {
      return null;
    }

    const rawName = typeof rawField.name === 'string' ? toSnakeCase(rawField.name.trim()) : '';
    const selector = typeof rawField.selector === 'string' ? rawField.selector.trim() : '';
    if (!rawName || !selector) {
      return null;
    }

    if (!isValidCssSelector($, selector, firstContainer)) {
      return null;
    }

    if (usedFieldNames.has(rawName)) {
      continue;
    }
    usedFieldNames.add(rawName);

    const attribute =
      typeof rawField.attribute === 'string' && rawField.attribute.trim().length > 0
        ? rawField.attribute.trim()
        : undefined;

    const matchedElements: Element[] = [];
    const sampleValues: string[] = [];

    for (const containerEl of containerElements) {
      const $container = $(containerEl);
      let $match;
      try {
        if (selector === ':scope' || selector === '.') {
          $match = $container;
        } else {
          $match = $container.find(selector).first();
          if ($match.length === 0 && $container.is(selector)) {
            $match = $container;
          }
        }
      } catch {
        return null;
      }

      if ($match.length === 0) continue;
      const node = $match[0];
      if (node && node.type === 'tag') {
        matchedElements.push(node as Element);
      }
      const rawVal = attribute
        ? ($match.attr(attribute) ?? (attribute === 'href' ? ($match.attr('xlink:href') ?? '') : ''))
        : $match.text();
      const cleaned = rawVal.replace(/\s+/g, ' ').trim();
      if (cleaned) {
        sampleValues.push(cleaned);
      }
    }

    const explicitlyRequired = typeof rawField.required === 'boolean' ? rawField.required : undefined;

    if (sampleValues.length === 0) {
      if (explicitlyRequired !== false) {
        return null;
      }
      continue;
    }

    const firstMatch = matchedElements[0];
    const tokens = firstMatch ? extractElementTokens($, firstMatch) : [];
    const firstTag = firstMatch ? getElementTag(firstMatch) : undefined;
    const requestedType =
      typeof rawField.valueType === 'string' &&
      VALID_VALUE_TYPES.has(rawField.valueType as ValueType)
        ? (rawField.valueType as ValueType)
        : undefined;
    const valueType =
      requestedType ??
      inferValueType(sampleValues, {
        attribute,
        tagName: firstTag,
        tokens,
      });

    const matchRatio = sampleValues.length / containerElements.length;
    const required = explicitlyRequired ?? (fields.length === 0 || matchRatio >= 0.8);
    const fallbackSelectors =
      firstMatch && selector !== ':scope' && selector !== '.'
        ? buildFallbackSelectors($, firstMatch, selector, firstContainer)
        : [];
    const fingerprint = buildSemanticFingerprint($, matchedElements, sampleValues, {
      rootEl: firstContainer,
      attribute,
      fieldName: rawName,
      valueType,
    });

    fields.push({
      name: rawName,
      description: `Extracted ${rawName.replace(/_/g, ' ')} field`,
      strategy: attribute ? 'attribute' : 'css',
      selector,
      ...(attribute ? { attribute } : {}),
      fallbackSelectors,
      valueType,
      required,
      ...(valueType === 'url' || valueType === 'image' ? { transform: 'url' } : {}),
      fingerprint,
    });
  }

  if (fields.length === 0) {
    return null;
  }

  if (!fields.some((f) => f.required)) {
    fields[0].required = true;
  }

  const containerFallbackSelectors = buildFallbackSelectors(
    $,
    firstContainer,
    containerSelector,
  );
  const containerFingerprint = buildSemanticFingerprint(
    $,
    containerElements.slice(0, 6),
    containerElements.slice(0, 6).map((el) => $(el).text().replace(/\s+/g, ' ').trim()),
    { fieldName: entityName, valueType: 'text' },
  );

  const paginationSelector = detectPaginationSelector($);
  const listName = `list_${entityName}`;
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

  const listTool: ToolSpec = {
    id: `tool_${crypto.randomUUID().slice(0, 8)}`,
    name: listName,
    description: `List ${entityName} extracted from ${url}`,
    kind: 'collection',
    method: 'GET',
    urlTemplate: url,
    containerSelector,
    containerFallbackSelectors,
    containerFingerprint,
    ...(paginationSelector ? { paginationSelector } : {}),
    minItems: 1,
    params: listParams,
    fields,
  };

  const extraction = extractToolData(html, listTool, url, {}, $);
  const validation = validateExtraction(listTool, extraction, html);

  if (
    !validation.valid ||
    extraction.rawItemCount < 2 ||
    validation.itemCount < 2 ||
    validation.requiredCoverage < 0.7 ||
    validation.typeAccuracy < 0.7
  ) {
    return null;
  }

  listTool.baselineSampleCount = extraction.rawItemCount;

  const searchForm = detectSearchForm($, url);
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

  const searchTool: ToolSpec = {
    id: `tool_${crypto.randomUUID().slice(0, 8)}`,
    name: `search_${entityName}`,
    description: `Search ${entityName} matching a keyword query`,
    kind: 'search',
    method: 'GET',
    urlTemplate: searchForm?.actionUrl ?? url,
    containerSelector,
    containerFallbackSelectors,
    containerFingerprint,
    ...(paginationSelector ? { paginationSelector } : {}),
    minItems: 1,
    params: searchParams,
    fields: JSON.parse(JSON.stringify(fields)) as FieldRecipe[],
    baselineSampleCount: extraction.rawItemCount,
  };

  const tools: ToolSpec[] = [listTool, searchTool];

  const urlField = fields.find((f) => f.valueType === 'url');
  const sampleHrefs = urlField?.fingerprint.sampleValues ?? [];
  if (sampleHrefs.length > 0) {
    let resolvedHref: string | undefined;
    try {
      const parsedBase = new URL(url);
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
          resolvedHref = parsedItem.toString();
          break;
        } catch {
          continue;
        }
      }
    } catch {
      resolvedHref = undefined;
    }

    if (resolvedHref) {
      tools.push(buildLinkedDetailStub(entityName, resolvedHref, fields, listName));
    }
  }

  return {
    entityName,
    containerSelector,
    containerFallbackSelectors,
    containerFingerprint,
    fields,
    itemCount: extraction.rawItemCount,
    validation,
    tools,
  };
}
