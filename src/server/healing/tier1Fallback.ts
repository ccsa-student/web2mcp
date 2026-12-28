import type { CheerioAPI } from 'cheerio';
import type {
  FieldRecipe,
  HealAttempt,
  SelectorDiff,
  ToolSpec,
  ValidationResult,
} from '../../shared/types.js';
import { matchesValueType } from '../discovery/fingerprint.js';
import { resolveJsonPath, type ExtractedStructuredData } from '../discovery/structuredExtractor.js';
import { extractFieldFromScope, extractToolData, validateExtraction } from './contractValidator.js';

export interface Tier1Result {
  succeeded: boolean;
  repairedTool?: ToolSpec;
  diffs: SelectorDiff[];
  validation?: ValidationResult;
  confidence: number;
  attempt: HealAttempt;
}

const JSONLD_FIELD_PATHS: Record<string, string[]> = {
  title: ['name', 'headline', 'title'],
  name: ['name', 'headline', 'title'],
  description: ['description', 'abstract'],
  price: ['offers.price', 'offers[0].price', 'price'],
  currency: ['offers.priceCurrency', 'offers[0].priceCurrency', 'priceCurrency'],
  url: ['url', '@id'],
  image: ['image.url', 'image[0]', 'image'],
  date: ['datePublished', 'dateModified', 'uploadDate'],
  author: ['author.name', 'author[0].name', 'author', 'brand.name'],
  rating: ['aggregateRating.ratingValue', 'reviewRating.ratingValue'],
  sku: ['sku', 'isbn', 'gtin13'],
  stock: ['offers.availability', 'availability'],
  category: ['category', 'articleSection'],
};

const OG_FIELD_KEYS: Record<string, string[]> = {
  title: ['og:title', 'twitter:title'],
  name: ['og:title', 'twitter:title'],
  description: ['og:description', 'description', 'twitter:description'],
  image: ['og:image', 'twitter:image'],
  url: ['og:url'],
  author: ['author', 'article:author'],
  date: ['article:published_time', 'og:updated_time'],
};

function deepClone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

function evaluateFieldOnScopes(
  $: CheerioAPI,
  scopes: ReturnType<CheerioAPI>[],
  field: FieldRecipe,
  structured: ExtractedStructuredData,
  baseUrl: string,
): { coverage: number; typeAccuracy: number; hits: number } {
  if (scopes.length === 0) return { coverage: 0, typeAccuracy: 0, hits: 0 };
  let hits = 0;
  let typedPasses = 0;

  for (const $scope of scopes) {
    const val = extractFieldFromScope($, $scope, field, structured, baseUrl);
    if (val !== undefined && val !== null && String(val).trim().length > 0) {
      hits++;
      if (matchesValueType(String(val), field.valueType)) {
        typedPasses++;
      }
    }
  }

  return {
    hits,
    coverage: hits / scopes.length,
    typeAccuracy: hits > 0 ? typedPasses / hits : 0,
  };
}

export function runTier1Fallback(
  $: CheerioAPI,
  html: string,
  tool: ToolSpec,
  baseUrl: string,
  structured: ExtractedStructuredData,
): Tier1Result {
  const startedAt = Date.now();
  const candidateTool = deepClone(tool);
  const diffs: SelectorDiff[] = [];
  let usedStructuredFallback = false;

  // 1. Check / repair containerSelector using containerFallbackSelectors
  if (candidateTool.kind === 'collection' || candidateTool.kind === 'search') {
    const minItems = candidateTool.minItems ?? 1;
    let currentCount = 0;
    if (candidateTool.containerSelector) {
      try {
        currentCount = $(candidateTool.containerSelector).length;
      } catch {
        currentCount = 0;
      }
    }

    if (currentCount < minItems && candidateTool.containerFallbackSelectors?.length) {
      for (const fallbackSel of candidateTool.containerFallbackSelectors) {
        try {
          const count = $(fallbackSel).length;
          if (count >= minItems) {
            diffs.push({
              toolName: candidateTool.name,
              target: 'container',
              before: candidateTool.containerSelector ?? '',
              after: fallbackSel,
            });
            candidateTool.containerSelector = fallbackSel;
            break;
          }
        } catch {
          // skip invalid selector
        }
      }
    }
  }

  // Gather scopes to test fields against
  const scopes: ReturnType<CheerioAPI>[] = [];
  if (candidateTool.kind === 'collection' || candidateTool.kind === 'search') {
    if (candidateTool.containerSelector) {
      try {
        $(candidateTool.containerSelector).each((_, el) => {
          scopes.push($(el));
        });
      } catch {
        // invalid selector
      }
    }
  } else if (candidateTool.kind === 'detail') {
    if (candidateTool.containerSelector) {
      try {
        const $found = $(candidateTool.containerSelector).first();
        scopes.push($found.length > 0 ? $found : $.root());
      } catch {
        scopes.push($.root());
      }
    } else {
      scopes.push($.root());
    }
  }

  // 2. Check / repair individual fields via fallbackSelectors & structured data fallbacks
  for (let i = 0; i < candidateTool.fields.length; i++) {
    const field = candidateTool.fields[i];
    const currentEval = evaluateFieldOnScopes($, scopes, field, structured, baseUrl);
    if (currentEval.coverage >= 0.7 && currentEval.typeAccuracy >= 0.7) {
      continue;
    }

    let repaired = false;

    // 2a. Try CSS fallbackSelectors
    for (const fallbackSel of field.fallbackSelectors) {
      const testField: FieldRecipe = { ...field, selector: fallbackSel };
      const res = evaluateFieldOnScopes($, scopes, testField, structured, baseUrl);
      if (res.coverage >= 0.7 && res.typeAccuracy >= 0.7) {
        diffs.push({
          toolName: candidateTool.name,
          fieldName: field.name,
          target: 'field',
          before: field.selector,
          after: fallbackSel,
          beforeStrategy: field.strategy,
          afterStrategy: testField.strategy,
        });
        candidateTool.fields[i] = testField;
        repaired = true;
        break;
      }
    }

    if (repaired) continue;

    // 2b. Try structured metadata fallbacks (JSON-LD / OpenGraph) for detail/structured tools
    if (candidateTool.kind === 'detail' || candidateTool.kind === 'structured') {
      const jsonPaths = [
        ...(field.jsonPath ? [field.jsonPath] : []),
        ...(JSONLD_FIELD_PATHS[field.name] ?? [field.name]),
      ];

      for (const pathExpr of jsonPaths) {
        for (const block of structured.jsonLdBlocks) {
          const val = resolveJsonPath(block, pathExpr);
          if (val !== undefined && val !== null && String(val).trim().length > 0) {
            const strVal = Array.isArray(val) ? String(val[0]) : String(val);
            if (matchesValueType(strVal, field.valueType)) {
              diffs.push({
                toolName: candidateTool.name,
                fieldName: field.name,
                target: 'field',
                before: field.selector,
                after: pathExpr,
                beforeStrategy: field.strategy,
                afterStrategy: 'jsonld',
              });
              candidateTool.fields[i] = {
                ...field,
                strategy: 'jsonld',
                selector: pathExpr,
                jsonPath: pathExpr,
              };
              usedStructuredFallback = true;
              repaired = true;
              break;
            }
          }
        }
        if (repaired) break;
      }

      if (!repaired) {
        const ogKeys = OG_FIELD_KEYS[field.name] ?? [];
        for (const key of ogKeys) {
          const val = structured.openGraph[key] ?? structured.metaTags[key];
          if (val && matchesValueType(val, field.valueType)) {
            diffs.push({
              toolName: candidateTool.name,
              fieldName: field.name,
              target: 'field',
              before: field.selector,
              after: key,
              beforeStrategy: field.strategy,
              afterStrategy: 'opengraph',
            });
            candidateTool.fields[i] = {
              ...field,
              strategy: 'opengraph',
              selector: key,
              jsonPath: key,
            };
            usedStructuredFallback = true;
            repaired = true;
            break;
          }
        }
      }
    }
  }

  const durationMs = Date.now() - startedAt;

  if (diffs.length === 0) {
    return {
      succeeded: false,
      diffs: [],
      confidence: 0,
      attempt: {
        tier: 1,
        strategyName: 'fallback_and_structured',
        succeeded: false,
        confidence: 0,
        durationMs,
        reason: 'No fallback CSS selector or structured data path matched the updated DOM',
      },
    };
  }

  // Strictly dry-run validate the repaired tool
  const extraction = extractToolData(html, candidateTool, baseUrl, {}, $);
  const validation = validateExtraction(candidateTool, extraction, html);

  if (!validation.valid) {
    return {
      succeeded: false,
      diffs,
      validation,
      confidence: 0,
      attempt: {
        tier: 1,
        strategyName: 'fallback_and_structured',
        succeeded: false,
        confidence: 0,
        durationMs: Date.now() - startedAt,
        reason: `Fallback candidates failed contract validation: ${validation.issues.join('; ')}`,
        diffs,
        validationSummary: validation,
      },
    };
  }

  const confidence = usedStructuredFallback ? 0.86 : 0.93;
  return {
    succeeded: true,
    repairedTool: candidateTool,
    diffs,
    validation,
    confidence,
    attempt: {
      tier: 1,
      strategyName: usedStructuredFallback ? 'structured_metadata_fallback' : 'css_fallback_selector',
      succeeded: true,
      confidence,
      durationMs: Date.now() - startedAt,
      reason: `Healed ${diffs.length} selector(s) using Tier 1 fallback strategy`,
      diffs,
      validationSummary: validation,
    },
  };
}
