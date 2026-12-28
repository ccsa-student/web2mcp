import crypto from 'node:crypto';
import * as cheerio from 'cheerio';
import type { SiteBlueprint } from '../../shared/types.js';
import { extractToolData, validateExtraction } from '../healing/contractValidator.js';
import { analyzeDomForTools } from './domAnalyzer.js';
import { fetchPage, type FetchOptions } from './fetcher.js';
import { extractStructuredData } from './structuredExtractor.js';

export interface DiscoverSiteOptions extends FetchOptions {
  url: string;
  name?: string;
  slug?: string;
  renderJs?: boolean;
}

function slugifySiteName(name: string, parsedUrl: URL): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  if (base.length >= 2) return base;
  return parsedUrl.hostname
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function inferSiteName($: cheerio.CheerioAPI, parsedUrl: URL, override?: string): string {
  if (override && override.trim().length > 0) {
    return override.trim();
  }
  const ogSite = $('meta[property="og:site_name"]').attr('content')?.trim();
  const title = $('title').first().text().replace(/\s+/g, ' ').trim();
  const h1 = $('h1').first().text().replace(/\s+/g, ' ').trim();
  const picked = ogSite || title || h1 || parsedUrl.hostname;
  return picked.length > 80 ? `${picked.slice(0, 77)}...` : picked;
}

export async function discoverSite(options: DiscoverSiteOptions): Promise<SiteBlueprint> {
  const fetched = await fetchPage(options.url, {
    timeoutMs: options.timeoutMs,
    maxRetries: options.maxRetries,
    retryDelayMs: options.retryDelayMs,
    headers: options.headers,
    allowLocalhost: options.allowLocalhost,
    useHeadless: options.useHeadless ?? options.renderJs,
    headlessAdapter: options.headlessAdapter,
    fetchImpl: options.fetchImpl,
  });

  if (!fetched.ok) {
    throw new Error(
      `Failed to fetch "${options.url}" during discovery: ${fetched.error ?? `HTTP ${fetched.statusCode}`}`,
    );
  }

  const parsedUrl = new URL(fetched.url);
  const $ = cheerio.load(fetched.html);
  const structured = extractStructuredData($, fetched.url);
  const tools = analyzeDomForTools($, fetched.url, structured);

  const now = new Date().toISOString();

  // Baseline verification run for each discovered tool
  for (const tool of tools) {
    const extraction = extractToolData(fetched.html, tool, fetched.url, {}, $);
    const validation = validateExtraction(tool, extraction, fetched.html, {
      httpStatus: fetched.statusCode,
    });
    tool.baselineSampleCount = extraction.rawItemCount;
    if (validation.valid) {
      tool.lastVerifiedAt = now;
    }
  }

  const name = inferSiteName($, parsedUrl, options.name);
  const slugBase = slugifySiteName(options.slug?.trim() || name, parsedUrl);
  const shortId = crypto.randomUUID().slice(0, 8);
  const slug = options.slug?.trim() ? slugBase : `${slugBase}-${shortId.slice(0, 4)}`;
  const description =
    structured.openGraph['og:description'] ||
    structured.metaTags.description ||
    `Auto-discovered MCP tools for ${name} (${parsedUrl.hostname})`;

  const blueprint: SiteBlueprint = {
    id: `site_${shortId}`,
    slug,
    name,
    url: fetched.url,
    origin: parsedUrl.origin,
    description,
    status: 'healthy',
    version: 1,
    ...(options.allowLocalhost ? { allowLocalhost: true } : {}),
    ...(options.headers ? { headers: { ...options.headers } } : {}),
    tools,
    structuredData: structured.summary,
    createdAt: now,
    updatedAt: now,
    lastCheckedAt: now,
  };

  return blueprint;
}
