import * as cheerio from 'cheerio';
import type { CheerioAPI } from 'cheerio';
import type { Element } from 'domhandler';
import type {
  CapturedApiEndpoint,
  PageStop,
  SiteBlueprint,
  ToolSpec,
} from '../../shared/types.js';
import { detectPaginationSelector, LINK_BARS, NEXT_TEXT } from '../discovery/domAnalyzer.js';
import {
  assertSafeResolvedUrl,
  fetchPage,
  getSameOriginHeaders,
  type FetchOptions,
} from '../discovery/fetcher.js';
import type { SessionVault } from '../store/sessionVault.js';
import {
  attachCookieHeader,
  buildSameOriginSessionCookie,
  isBotChallengePage,
  type SessionContext,
} from './authGuard.js';
import {
  applyClientFilters,
  extractJsonToolData,
  extractToolData,
  type ExtractionOutput,
} from './contractValidator.js';
import { gatherPages, isSamePage, judgeEmptyAnswer, judgePage } from './laterPages.js';
import { isPlainObject, resolvePathAllowingRoot } from './jsonPathMapper.js';
import {
  asksBeyondLimit,
  buildJsonRequestHeaders,
  buildToolRequestBody,
  clampMaxPages,
  isPostOrGraphqlTool,
} from './toolUrlBuilder.js';

export interface PaginatedResult {
  data: unknown;
  itemCount: number;
  pagesFetched: number;
  hasMorePages?: boolean;
  stoppedEarly?: PageStop;
}

export function mergeCapturedApis(
  target: CapturedApiEndpoint[],
  incoming?: CapturedApiEndpoint[],
): void {
  if (!incoming || incoming.length === 0) return;
  const seen = new Set(target.map((ep) => `${ep.method} ${ep.url}`));
  let captured = target.filter(({ source }) => !source).length;
  for (const ep of incoming) {
    if (captured >= 30) break;
    const key = `${ep.method} ${ep.url}`;
    if (seen.has(key)) continue;
    seen.add(key);
    target.push(ep);
    captured += 1;
  }
}

export function scorePaginationLink($: CheerioAPI, el: Element): number {
  const rel = ($(el).attr('rel') ?? '').toLowerCase();
  const cls = ($(el).attr('class') ?? '').toLowerCase();
  const aria = ($(el).attr('aria-label') ?? '').toLowerCase();
  const text = $(el).text().replace(/\s+/g, ' ').trim();

  if (
    rel.includes('prev') ||
    cls.includes('prev') ||
    aria.includes('prev') ||
    /^(?:prev|previous|back|newer)\b/i.test(text)
  ) {
    return -100;
  }

  let score = 0;
  if (rel.split(/\s+/).includes('next')) score += 100;
  if (cls.includes('pagination-next') || cls.includes('next-page') || cls.includes('morelink')) {
    score += 80;
  } else if (cls.includes('next')) {
    score += 60;
  }
  if (aria.includes('next')) score += 60;
  if (/\b(?:next|more|older)\b|›|»|>/i.test(text)) score += 50;
  return score;
}

export function resolveNextPageUrl(
  $: CheerioAPI,
  paginationSelector: string,
  currentUrl: string,
): string | undefined {
  let matchedEls: Element[] = [];
  try {
    matchedEls = $(paginationSelector)
      .toArray()
      .filter((node): node is Element => node.type === 'tag');
  } catch {
    return undefined;
  }

  const linkCandidates: Element[] = [];
  for (const el of matchedEls) {
    const directHref = $(el).attr('href')?.trim();
    if (directHref) {
      linkCandidates.push(el);
    } else {
      const nested = $(el)
        .find('a[href], link[href]')
        .toArray()
        .filter((node): node is Element => node.type === 'tag');
      linkCandidates.push(...nested);
    }
  }

  let bestHref: string | undefined;
  let bestScore = LINK_BARS.includes(paginationSelector) ? 0 : -1;

  for (const link of linkCandidates) {
    const href = $(link).attr('href')?.trim();
    if (
      !href ||
      href.startsWith('#') ||
      href.toLowerCase().startsWith('javascript:') ||
      href.toLowerCase().startsWith('mailto:')
    ) {
      continue;
    }
    if (paginationSelector === 'a[href]' && !NEXT_TEXT.test($(link).text().replace(/\s+/g, ' ').trim())) continue;
    const score = scorePaginationLink($, link);
    if (score < 0) continue;
    if (score > bestScore) {
      bestScore = score;
      bestHref = href;
    }
  }

  if (!bestHref) return undefined;

  try {
    return new URL(bestHref, currentUrl).toString();
  } catch {
    return undefined;
  }
}

export function preserveOrHealPagination(
  $: CheerioAPI,
  originalTool: ToolSpec,
  repairedTool: ToolSpec,
  url: string,
): void {
  if (repairedTool.kind !== 'collection' && repairedTool.kind !== 'search') {
    return;
  }
  const currentSel = repairedTool.paginationSelector;
  const stillWorks = currentSel ? Boolean(resolveNextPageUrl($, currentSel, url)) : false;
  if (!stillWorks) {
    const detected = detectPaginationSelector($);
    if (detected) {
      repairedTool.paginationSelector = detected;
    } else if (originalTool.paginationSelector) {
      repairedTool.paginationSelector = originalTool.paginationSelector;
    }
  }
  if (
    repairedTool.paginationSelector &&
    !repairedTool.params.some((p) => p.name === 'maxPages')
  ) {
    repairedTool.params.push({
      name: 'maxPages',
      type: 'number',
      description: 'Maximum pages to fetch via pagination (1-5)',
      required: false,
      defaultValue: 1,
      in: 'filter',
    });
  }
}

export function resolveHeadlessScrollPasses(
  tool: ToolSpec,
  params: Record<string, unknown>,
  useHeadless: boolean | undefined,
): number | undefined {
  if (!useHeadless) return undefined;
  const isListLike = tool.kind === 'collection' || tool.kind === 'search';
  if (!isListLike || tool.paginationSelector) return undefined;
  const requestedMaxPages = clampMaxPages(params.maxPages);
  return requestedMaxPages > 1 ? requestedMaxPages : undefined;
}

function readingOf(data: unknown[]): Pick<PaginatedResult, 'data' | 'itemCount'> {
  return { data, itemCount: data.length };
}

function firstPageOf({ data, rawItemCount }: ExtractionOutput): Pick<PaginatedResult, 'data' | 'itemCount'> {
  return Array.isArray(data) ? readingOf(data) : { data, itemCount: rawItemCount };
}

export interface RunHtmlPaginationOptions {
  tool: ToolSpec;
  blueprint: SiteBlueprint;
  initialUrl: string;
  initialCheerio: CheerioAPI;
  initialExtraction: ExtractionOutput;
  params: Record<string, unknown>;
  baseFetchOptions: FetchOptions;
  overrideHeaders?: Record<string, string>;
  allowLocalhost: boolean;
  sessionVault?: SessionVault;
  sessionCtx: SessionContext;
  allCapturedApis: CapturedApiEndpoint[];
  scrollPassesUsed?: number;
}

export async function runHtmlPagination(
  opts: RunHtmlPaginationOptions,
): Promise<PaginatedResult> {
  const { tool, blueprint, initialUrl, initialExtraction, params } = opts;
  const requestedMaxPages = clampMaxPages(params.maxPages);
  const limitStop = asksBeyondLimit(params.maxPages) ? 'limit' : undefined;
  const isListLike = tool.kind === 'collection' || tool.kind === 'search';
  const paginationSel = tool.paginationSelector;

  if (!isListLike || !paginationSel) {
    const scrolled = (opts.scrollPassesUsed ?? 1) > 1;
    return {
      ...firstPageOf(initialExtraction),
      pagesFetched: scrolled ? opts.scrollPassesUsed! : 1,
      ...(scrolled && limitStop ? { stoppedEarly: limitStop } : {}),
    };
  }

  const visitedUrls = new Set<string>([initialUrl]);
  const pages = gatherPages(initialExtraction, tool);
  let pagesFetched = 1;
  let hasMorePages: boolean | undefined = true;
  let stoppedEarly: PageStop | undefined;
  let current$ = opts.initialCheerio;
  let currentUrl = initialUrl;

  for (;;) {
    const nextUrl = resolveNextPageUrl(current$, paginationSel, currentUrl);
    if (!nextUrl || visitedUrls.has(nextUrl)) {
      const other = nextUrl || pagesFetched > 1 ? undefined : detectPaginationSelector(current$);
      const isOverlooked = other !== undefined && resolveNextPageUrl(current$, other, currentUrl) !== undefined;
      hasMorePages = isOverlooked ? undefined : false;
      if (isOverlooked && requestedMaxPages > 1) stoppedEarly = 'failed';
      break;
    }
    if (pagesFetched >= requestedMaxPages) {
      stoppedEarly = limitStop;
      break;
    }
    try {
      await assertSafeResolvedUrl(nextUrl, {
        allowLocalhost: opts.allowLocalhost,
        lookupImpl: opts.baseFetchOptions.lookupImpl,
      });
    } catch {
      stoppedEarly = 'failed';
      break;
    }
    visitedUrls.add(nextUrl);

    const cookieHeader = await buildSameOriginSessionCookie(
      opts.sessionVault,
      opts.sessionCtx.sessionKey,
      nextUrl,
      blueprint.origin,
    );
    const nextHeaders = attachCookieHeader(
      {
        ...(getSameOriginHeaders(nextUrl, blueprint.origin, blueprint.headers) ?? {}),
        ...(opts.overrideHeaders ?? {}),
      },
      cookieHeader,
    );

    let nextFetched;
    try {
      nextFetched = await fetchPage(nextUrl, {
        ...opts.baseFetchOptions,
        headers: nextHeaders,
        maxRetries: Math.min(opts.baseFetchOptions.maxRetries ?? 1, 1),
      });
    } catch {
      stoppedEarly = 'failed';
      break;
    }

    if (!nextFetched.ok || !nextFetched.html || isBotChallengePage(nextFetched.statusCode, nextFetched.html)) {
      stoppedEarly = 'failed';
      break;
    }

    mergeCapturedApis(opts.allCapturedApis, nextFetched.capturedApis);
    const next$ = cheerio.load(nextFetched.html);
    const nextExtraction = extractToolData(nextFetched.html, tool, nextFetched.url, {}, next$);
    const hasItems = nextExtraction.items.length > 0;
    stoppedEarly = judgePage(nextUrl, nextFetched, next$, hasItems, current$);
    if (!stoppedEarly && !hasItems) hasMorePages = false;
    if (stoppedEarly || !hasItems) break;
    if (!pages.add(nextExtraction)) {
      hasMorePages = undefined;
      stoppedEarly = 'repeated';
      break;
    }
    pagesFetched++;
    visitedUrls.add(nextFetched.url);
    current$ = next$;
    currentUrl = nextFetched.url;
  }

  const isOnePage = requestedMaxPages === 1;
  const read = isOnePage ? firstPageOf(initialExtraction) : readingOf(applyClientFilters(pages.items(), tool, params));
  return { ...read, pagesFetched, hasMorePages, stoppedEarly };
}

export function parseLinkHeaderNextUrl(
  linkHeader: string | undefined,
  currentUrl: string,
): string | undefined {
  if (!linkHeader) return undefined;
  const parts = linkHeader.split(',');
  for (const part of parts) {
    const urlMatch = /<([^>]+)>/.exec(part);
    if (!urlMatch) continue;
    if (/;\s*rel\s*=\s*(?:"[^"]*\bnext\b[^"]*"|next(?:\s*;|\s*$))/i.test(part)) {
      try {
        return new URL(urlMatch[1].trim(), currentUrl).toString();
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

function readNextCursorFromPayload(
  payload: unknown,
  tool: ToolSpec,
): { cursor?: string; done?: boolean } {
  const cfg = tool.jsonPagination;
  if (!cfg) return { done: true };

  if (cfg.cursorJsonPath) {
    const segs = cfg.cursorJsonPath.replace(/^\$\.?/, '').split('.').filter(Boolean);
    if (segs.length >= 2) {
      const parentPath = segs.slice(0, -1).join('.');
      const parentObj = resolvePathAllowingRoot(payload, parentPath);
      if (isPlainObject(parentObj) && parentObj.hasNextPage === false) {
        return { done: true };
      }
    }
    const rawCursor = resolvePathAllowingRoot(payload, cfg.cursorJsonPath);
    if (typeof rawCursor === 'string' && rawCursor.trim().length > 0) {
      return { cursor: rawCursor.trim() };
    }
    if (typeof rawCursor === 'number' && Number.isFinite(rawCursor)) {
      return { cursor: String(rawCursor) };
    }
  }

  const itemsPath = (tool.itemsJsonPath ?? '').replace(/^\$\.?/, '');
  const itemSegs = itemsPath.split('.').filter(Boolean);
  if (itemSegs.length >= 2) {
    const containerParent = resolvePathAllowingRoot(payload, itemSegs.slice(0, -1).join('.'));
    if (isPlainObject(containerParent)) {
      if (isPlainObject(containerParent.pageInfo)) {
        if (containerParent.pageInfo.hasNextPage === false) {
          return { done: true };
        }
        const endCursor = containerParent.pageInfo.endCursor;
        if (typeof endCursor === 'string' && endCursor.trim().length > 0) {
          return { cursor: endCursor.trim() };
        }
      }
      for (const key of ['nextCursor', 'next_cursor', 'cursor']) {
        const val = containerParent[key];
        if (typeof val === 'string' && val.trim().length > 0) {
          return { cursor: val.trim() };
        }
      }
    }
  }

  return cfg.cursorJsonPath || cfg.nextUrlJsonPath ? { done: true } : {};
}

export interface RunJsonPaginationOptions {
  tool: ToolSpec;
  blueprint: SiteBlueprint;
  targetUrl: string;
  initialUrl: string;
  initialBody?: string;
  initialPayload: unknown;
  initialHeaders?: Record<string, string>;
  initialExtraction: ExtractionOutput;
  params: Record<string, unknown>;
  baseFetchOptions: FetchOptions;
  overrideHeaders?: Record<string, string>;
  allowLocalhost: boolean;
  sessionVault?: SessionVault;
  sessionCtx: SessionContext;
}

type NextRequest = { url: string; body?: string; contentType?: string; isNamed: boolean };

function sentValue({ initialBody, initialUrl, targetUrl }: RunJsonPaginationOptions, name: string): unknown {
  const body = initialBody ? (JSON.parse(initialBody) as Record<string, unknown>) : {};
  return (
    resolvePathAllowingRoot(body.variables, name) ??
    resolvePathAllowingRoot(body, name) ??
    new URL(initialUrl).searchParams.get(name) ??
    new URL(targetUrl).searchParams.get(name)
  );
}

export async function runJsonPagination(
  opts: RunJsonPaginationOptions,
): Promise<PaginatedResult> {
  const { tool, blueprint, initialExtraction, params } = opts;
  const cfg = tool.jsonPagination;
  const requestedMaxPages = clampMaxPages(params.maxPages);
  const limitStop = asksBeyondLimit(params.maxPages) ? 'limit' : undefined;

  if (!cfg || tool.kind === 'detail') {
    return { ...firstPageOf(initialExtraction), pagesFetched: 1 };
  }

  const isPost = isPostOrGraphqlTool(tool);
  const method: 'GET' | 'POST' = isPost ? 'POST' : 'GET';
  const pages = gatherPages(initialExtraction, tool);
  const rowsIn = (payload: unknown): number => {
    const rows = resolvePathAllowingRoot(payload, tool.itemsJsonPath ?? '$');
    return Array.isArray(rows) ? rows.length : 0;
  };
  const firstRows = rowsIn(opts.initialPayload);
  let lastRows = firstRows;
  let pagesFetched = 1;
  let hasMorePages: boolean | undefined;
  let stoppedEarly: PageStop | undefined;
  let currentPayload = opts.initialPayload;
  let currentHeaders = opts.initialHeaders;
  let currentUrl = opts.initialUrl;

  const visitedRequests = new Set<string>([`${method} ${opts.initialUrl} ${opts.initialBody ?? ''}`]);
  const sent = sentValue(opts, cfg.paramName);
  const isNumbered = /^\d+$/.test(String(sent));
  let position = isNumbered ? Number(sent) : 0;

  const requestWith = (value: string | number, isNamed: boolean): NextRequest => {
    if (isPost) {
      const declared = tool.params.find((param) => param.queryParamName === cfg.paramName)?.name ?? cfg.paramName;
      const { body, contentType } = buildToolRequestBody(tool, { ...params, [cfg.paramName]: value, [declared]: value });
      return { url: opts.targetUrl, body, contentType, isNamed };
    }
    const url = new URL(currentUrl);
    url.searchParams.set(cfg.paramName, String(value));
    return { url: url.toString(), isNamed };
  };

  const findNext = (): NextRequest | 'end' | undefined => {
    const address = cfg.nextUrlJsonPath ? resolvePathAllowingRoot(currentPayload, cfg.nextUrlJsonPath) : undefined;
    if (address === null || address === '') return 'end';
    if (typeof address === 'string' && URL.canParse(address.trim(), currentUrl)) {
      return { url: new URL(address.trim(), currentUrl).toString(), isNamed: true };
    }
    if (cfg.mode === 'link_header') {
      if (!currentHeaders) return undefined;
      const url = parseLinkHeaderNextUrl(currentHeaders.link, currentUrl);
      return url ? { url, isNamed: true } : 'end';
    }
    if (cfg.mode === 'cursor') {
      const { cursor, done } = readNextCursorFromPayload(currentPayload, tool);
      if (cursor) return requestWith(cursor, true);
      return done || pagesFetched > 1 ? 'end' : undefined;
    }
    const isShorter = pagesFetched > 1 && cfg.pageSize !== undefined && lastRows < Math.min(cfg.pageSize, firstRows);
    if (lastRows === 0 || isShorter) return 'end';
    position += cfg.mode === 'page' ? 1 : lastRows;
    return requestWith(position, false);
  };

  for (;;) {
    const next = findNext();
    if (next === 'end') {
      hasMorePages = false;
      break;
    }
    const requestKey = `${method} ${next?.url} ${next?.body ?? ''}`;
    const isNew = next !== undefined && !visitedRequests.has(requestKey);
    hasMorePages = (isNew && next.isNamed) || undefined;
    const isEnough = pagesFetched >= requestedMaxPages;
    if (isEnough || !isNew) {
      stoppedEarly = isEnough ? limitStop : 'failed';
      break;
    }
    visitedRequests.add(requestKey);
    const { url: nextUrl, body: nextBody, contentType: nextContentType } = next;
    try {
      await assertSafeResolvedUrl(nextUrl, {
        allowLocalhost: opts.allowLocalhost,
        lookupImpl: opts.baseFetchOptions.lookupImpl,
      });
    } catch {
      stoppedEarly = 'failed';
      break;
    }

    const cookieHeader = await buildSameOriginSessionCookie(
      opts.sessionVault,
      opts.sessionCtx.sessionKey,
      nextUrl,
      blueprint.origin,
    );
    const nextHeaders = attachCookieHeader(
      buildJsonRequestHeaders(
        getSameOriginHeaders(nextUrl, blueprint.origin, blueprint.headers),
        opts.overrideHeaders,
        nextContentType,
      ),
      cookieHeader,
    );

    let nextFetched;
    try {
      nextFetched = await fetchPage(nextUrl, {
        ...opts.baseFetchOptions,
        method,
        ...(nextBody !== undefined ? { body: nextBody } : {}),
        headers: nextHeaders,
        useHeadless: false,
        maxRetries: Math.min(opts.baseFetchOptions.maxRetries ?? 1, 1),
      });
    } catch {
      stoppedEarly = 'failed';
      break;
    }

    if (!nextFetched.ok) {
      const isPastTheEnd = nextFetched.statusCode === 404 && !next.isNamed;
      if (isPastTheEnd) hasMorePages = false;
      else stoppedEarly = 'failed';
      break;
    }

    let nextPayload: unknown;
    try {
      nextPayload = JSON.parse(nextFetched.html) as unknown;
    } catch {
      stoppedEarly = judgePage(nextUrl, nextFetched, cheerio.load(nextFetched.html));
      break;
    }

    const nextExtraction = extractJsonToolData(nextPayload, tool, nextFetched.url, {});
    if (nextExtraction.items.length === 0) {
      stoppedEarly = judgeEmptyAnswer(nextPayload, tool);
      if (!stoppedEarly) hasMorePages = false;
      break;
    }
    const mayBeFirstPage = cfg.mode === 'page' && !isNumbered && position === 1 && !next.isNamed;
    if (mayBeFirstPage && isSamePage(initialExtraction.items, nextExtraction.items)) continue;
    if (!pages.add(nextExtraction)) {
      hasMorePages = undefined;
      stoppedEarly = 'repeated';
      break;
    }

    lastRows = rowsIn(nextPayload);
    pagesFetched++;
    currentPayload = nextPayload;
    currentHeaders = nextFetched.headers;
    currentUrl = nextFetched.url;
  }

  const filterParams = cfg.mode === 'offset' ? { ...params, offset: undefined } : params;
  const isOnePage = requestedMaxPages === 1;
  const read = isOnePage ? firstPageOf(initialExtraction) : readingOf(applyClientFilters(pages.items(), tool, filterParams));
  return { ...read, pagesFetched, hasMorePages, stoppedEarly };
}
