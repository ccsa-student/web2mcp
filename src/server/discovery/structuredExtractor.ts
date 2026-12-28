import type { CheerioAPI } from 'cheerio';
import type { StructuredDataSummary, StructuredFeedLink } from '../../shared/types.js';

export interface ExtractedStructuredData {
  summary: StructuredDataSummary;
  jsonLdBlocks: Record<string, unknown>[];
  openGraph: Record<string, string>;
  metaTags: Record<string, string>;
  nextData?: unknown;
  nuxtData?: unknown;
  feeds: StructuredFeedLink[];
}

function collectJsonLdItems(parsed: unknown, out: Record<string, unknown>[]): void {
  if (!parsed) return;
  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      collectJsonLdItems(item, out);
    }
    return;
  }
  if (typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj['@graph'])) {
      for (const node of obj['@graph']) {
        collectJsonLdItems(node, out);
      }
    }
    out.push(obj);
  }
}

function resolveRelativeUrl(href: string, baseUrl: string): string {
  try {
    return new URL(href, baseUrl).toString();
  } catch {
    return href;
  }
}

export function extractStructuredData(
  $: CheerioAPI,
  baseUrl: string,
): ExtractedStructuredData {
  const jsonLdBlocks: Record<string, unknown>[] = [];
  const jsonLdTypeSet = new Set<string>();

  $('script[type="application/ld+json"]').each((_, el) => {
    const raw = $(el).html()?.trim();
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw) as unknown;
      collectJsonLdItems(parsed, jsonLdBlocks);
    } catch {
      // Ignore malformed JSON-LD script blocks
    }
  });

  for (const block of jsonLdBlocks) {
    const t = block['@type'];
    if (typeof t === 'string' && t.trim()) {
      jsonLdTypeSet.add(t.trim());
    } else if (Array.isArray(t)) {
      for (const entry of t) {
        if (typeof entry === 'string' && entry.trim()) {
          jsonLdTypeSet.add(entry.trim());
        }
      }
    }
  }

  const openGraph: Record<string, string> = {};
  const metaTags: Record<string, string> = {};

  $('meta').each((_, el) => {
    const $el = $(el);
    const property = $el.attr('property')?.trim();
    const name = $el.attr('name')?.trim();
    const content = $el.attr('content')?.trim();
    if (!content) return;

    if (property && property.startsWith('og:')) {
      openGraph[property] = content;
    } else if (property && property.startsWith('twitter:')) {
      metaTags[property] = content;
    } else if (name) {
      metaTags[name.toLowerCase()] = content;
    }
  });

  let nextData: unknown;
  const nextScript = $('script#__NEXT_DATA__').first().html()?.trim();
  if (nextScript) {
    try {
      nextData = JSON.parse(nextScript) as unknown;
    } catch {
      // ignore malformed hydration JSON
    }
  }

  let nuxtData: unknown;
  const nuxtScript = $('script#__NUXT_DATA__').first().html()?.trim();
  if (nuxtScript) {
    try {
      nuxtData = JSON.parse(nuxtScript) as unknown;
    } catch {
      // ignore malformed hydration JSON
    }
  } else {
    $('script').each((_, el) => {
      if (nuxtData !== undefined) return;
      const text = $(el).html() ?? '';
      const match = /window\.__NUXT__\s*=\s*(\{[\s\S]*?\});?/.exec(text);
      if (match) {
        try {
          nuxtData = JSON.parse(match[1]) as unknown;
        } catch {
          // ignore non-JSON JS object literal
        }
      }
    });
  }

  const feeds: StructuredFeedLink[] = [];
  $('link[rel="alternate"]').each((_, el) => {
    const $el = $(el);
    const type = ($el.attr('type') ?? '').toLowerCase();
    const href = $el.attr('href')?.trim();
    if (!href) return;
    if (
      type.includes('rss') ||
      type.includes('atom') ||
      type.includes('feed+json') ||
      type.includes('xml')
    ) {
      feeds.push({
        title: $el.attr('title')?.trim() || undefined,
        type,
        href: resolveRelativeUrl(href, baseUrl),
      });
    }
  });

  const summary: StructuredDataSummary = {
    jsonLdTypes: Array.from(jsonLdTypeSet),
    jsonLdCount: jsonLdBlocks.length,
    openGraph,
    metaTags,
    hasNextData: nextData !== undefined,
    hasNuxtData: nuxtData !== undefined,
    feeds,
  };

  return {
    summary,
    jsonLdBlocks,
    openGraph,
    metaTags,
    ...(nextData !== undefined ? { nextData } : {}),
    ...(nuxtData !== undefined ? { nuxtData } : {}),
    feeds,
  };
}

/**
 * Resolves a simple dot/bracket path against a JSON object, e.g.:
 * - `offers.price`
 * - `itemListElement[0].name`
 * - `props.pageProps.products`
 */
export function resolveJsonPath(source: unknown, pathExpr: string): unknown {
  if (source === null || source === undefined || !pathExpr) return undefined;
  const normalized = pathExpr.replace(/\[(\d+)\]/g, '.$1').replace(/^\./, '');
  const segments = normalized.split('.').filter(Boolean);
  let curr: unknown = source;
  for (const seg of segments) {
    if (curr === null || curr === undefined) return undefined;
    if (Array.isArray(curr)) {
      const idx = Number.parseInt(seg, 10);
      if (Number.isNaN(idx)) {
        // Map across array elements if non-numeric property requested
        const mapped = curr
          .map((item) =>
            item && typeof item === 'object' ? (item as Record<string, unknown>)[seg] : undefined,
          )
          .filter((v) => v !== undefined);
        curr = mapped.length > 0 ? mapped : undefined;
      } else {
        curr = curr[idx];
      }
    } else if (typeof curr === 'object') {
      curr = (curr as Record<string, unknown>)[seg];
    } else {
      return undefined;
    }
  }
  return curr;
}
