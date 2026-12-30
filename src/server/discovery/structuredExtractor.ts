import type { CheerioAPI } from 'cheerio';
import type { StructuredDataSummary, StructuredFeedLink } from '../../shared/types.js';

export interface ExtractedStructuredData {
  summary: StructuredDataSummary;
  jsonLdBlocks: Record<string, unknown>[];
  openGraph: Record<string, string>;
  metaTags: Record<string, string>;
  nextData?: unknown;
  nuxtData?: unknown;
  inertiaData?: unknown;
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

const JSONLD_ARTICLE_TYPES = new Set([
  'newsarticle',
  'blogposting',
  'techarticle',
  'article',
  'pressrelease',
  'report',
]);

const JSONLD_ENTITY_TYPES = new Set([
  'person',
  'profilepage',
  'product',
  'softwareapplication',
]);

const JSONLD_GENERIC_TYPES = new Set([
  'webpage',
  'collectionpage',
  'organization',
  'corporation',
  'website',
  'breadcrumblist',
  'searchaction',
]);

function getJsonLdPriority(block: Record<string, unknown>): number {
  const raw = block['@type'];
  const types = (Array.isArray(raw) ? raw : [raw])
    .filter((t): t is string => typeof t === 'string')
    .map((t) => t.toLowerCase().trim());
  if (types.some((t) => JSONLD_ARTICLE_TYPES.has(t))) return 0;
  if (types.some((t) => JSONLD_ENTITY_TYPES.has(t))) return 1;
  if (types.some((t) => JSONLD_GENERIC_TYPES.has(t))) return 3;
  return 2;
}

function resolveJsonLdIdRefs(blocks: Record<string, unknown>[]): void {
  const byId = new Map<string, Record<string, unknown>>();
  for (const b of blocks) {
    if (typeof b['@id'] === 'string' && b['@id'].trim()) {
      byId.set(b['@id'].trim(), b);
    }
  }
  if (byId.size === 0) return;

  const resolveRef = (val: unknown): unknown => {
    if (Array.isArray(val)) return val.map(resolveRef);
    if (val && typeof val === 'object') {
      const rec = val as Record<string, unknown>;
      const keys = Object.keys(rec);
      if (keys.length === 1 && keys[0] === '@id' && typeof rec['@id'] === 'string') {
        const target = byId.get(rec['@id'].trim());
        if (target && target !== rec) {
          return target;
        }
      }
    }
    return val;
  };

  for (const b of blocks) {
    for (const field of ['author', 'publisher', 'creator', 'mainEntity', 'image']) {
      if (b[field] !== undefined) {
        b[field] = resolveRef(b[field]);
      }
    }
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
      void 0;
    }
  });

  resolveJsonLdIdRefs(jsonLdBlocks);

  const promoted: Record<string, unknown>[] = [];
  for (const block of jsonLdBlocks) {
    if (
      block.mainEntity &&
      typeof block.mainEntity === 'object' &&
      !Array.isArray(block.mainEntity) &&
      getJsonLdPriority(block.mainEntity as Record<string, unknown>) <= 1
    ) {
      promoted.push(block.mainEntity as Record<string, unknown>);
    }
  }
  for (const p of promoted) {
    if (!jsonLdBlocks.includes(p)) {
      jsonLdBlocks.unshift(p);
    }
  }
  jsonLdBlocks.sort((a, b) => getJsonLdPriority(a) - getJsonLdPriority(b));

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
    } else if (property && (property.startsWith('twitter:') || property.startsWith('article:'))) {
      metaTags[property.toLowerCase()] = content;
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
      void 0;
    }
  }

  let nuxtData: unknown;
  const nuxtScript = $('script#__NUXT_DATA__').first().html()?.trim();
  if (nuxtScript) {
    try {
      nuxtData = JSON.parse(nuxtScript) as unknown;
    } catch {
      void 0;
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
          void 0;
        }
      }
    });
  }

  let inertiaData: unknown;
  const inertiaAttr = $('[data-page]').first().attr('data-page')?.trim();
  if (inertiaAttr) {
    try {
      inertiaData = JSON.parse(inertiaAttr) as unknown;
    } catch {
      void 0;
    }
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
    ...(inertiaData !== undefined ? { inertiaData } : {}),
    feeds,
  };
}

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
