import crypto from 'node:crypto';
import * as cheerio from 'cheerio';
import type {
  CapturedApiEndpoint,
  LlmProviderConfig,
  SiteBlueprint,
  ToolSpec,
} from '../../shared/types.js';
import { collectPageLinks, isChangingLink, type PageLink } from '../growth/linkPatterns.js';
import { enforcedRules, robotsCheck } from '../growth/robotsPolicy.js';
import { createTree } from '../growth/treeBuilder.js';
import { extractToolData, validateExtraction } from '../healing/contractValidator.js';
import { inRun } from '../proxy/proxyPool.js';
import { isActionCall, isRepeatable } from './apiPatterns.js';
import {
  compactSampleItems,
  isNonPrimaryApiCandidate,
  probeCapturedApiDirectHttp,
  promoteCapturedApiToTool,
  scoreCapturedApiForPromotion,
} from './apiPromoter.js';
import { analyzeDomForTools, buildDetailTool, LINK_LISTS } from './domAnalyzer.js';
import { dropUnshown } from './domTextUtils.js';
import {
  fetchPage,
  getHeadlessEnvironmentStatus,
  getSameOriginHeaders,
  headersForSameHost,
  UnsafeUrlError,
  type FetchOptions,
} from './fetcher.js';
import {
  isWeakDeterministicDiscovery,
  mergeLlmDiscoveryTools,
  nameFieldsFromProposal,
  proposeDiscoveryWithLlm,
  shouldUpgradeWithLlmProposal,
} from './llmDiscovery.js';
import { addPublished, readPublished, type PublishedFindings } from './publishedSources.js';
import { extractStructuredData } from './structuredExtractor.js';
import { asciiName, readingLength } from './textScripts.js';

export interface DiscoverSiteOptions extends FetchOptions {
  url: string;
  name?: string;
  slug?: string;
  renderJs?: boolean;
  llmConfig?: LlmProviderConfig;
  aiAssist?: boolean | 'auto';
  llmFetchImpl?: typeof fetch;
  skipLinkedDetail?: boolean;
  compareWithBrowser?: boolean;
  readPublished?: boolean;
  respectRobots?: boolean;
  onPage?: (page: { url: string; links: PageLink[] }) => void;
  onPublished?: (findings: PublishedFindings) => void;
}

function slugifySiteName(name: string, parsedUrl: URL): string {
  const base = asciiName(name, '-').slice(0, 48).replace(/-+$/, '');
  return base.length >= 2 ? base : asciiName(parsedUrl.hostname, '-');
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

const LOADING_PLACEHOLDER_RE = /(?:^|[-_\s])(?:skeleton|shimmer)(?:$|[-_\s])/i;

function hasLoadingPlaceholders($: cheerio.CheerioAPI): boolean {
  const empty = $('[class]')
    .toArray()
    .filter((el) => LOADING_PLACEHOLDER_RE.test(el.attribs.class ?? '') && $(el).text().trim() === '');
  return empty.length >= 5;
}

function isLikelySpaShell($: cheerio.CheerioAPI, tools: ToolSpec[]): boolean {
  const executableScripts = $('script')
    .toArray()
    .filter((el) => {
      const typeAttr = ($(el).attr('type') ?? '').toLowerCase().trim();
      return !typeAttr || typeAttr.includes('javascript') || typeAttr === 'module';
    });
  if (executableScripts.length === 0) {
    return false;
  }

  const $mounts = $('#spa-root, #root, #app, #__next, #__nuxt, [data-reactroot], [ng-app]');
  if ($mounts.length > 0) {
    for (let i = 0; i < $mounts.length; i++) {
      const $clone = $mounts.eq(i).clone();
      $clone.find('script, style, noscript').remove();
      const mountText = $clone.text().replace(/\s+/g, ' ').trim();
      if (
        readingLength(mountText) < 40 ||
        /^(?:loading\.{0,3}|please\s+enable\s+javascript)$/i.test(mountText)
      ) {
        return true;
      }
    }
  }

  const $bodyClone = $('body').clone();
  $bodyClone.find('script, style, noscript').remove();
  const visibleText = $bodyClone.text().replace(/\s+/g, ' ').trim();
  if (readingLength(visibleText) < 120) {
    return true;
  }

  const hasMeaningfulTools = tools.some(
    (t) =>
      t.kind === 'collection' ||
      t.kind === 'search' ||
      (t.kind === 'detail' && t.name !== 'get_page_summary'),
  );
  if (!hasMeaningfulTools) {
    return true;
  }

  return false;
}

function hasWeakCollectionDiscovery(tools: ToolSpec[]): boolean {
  const collectionTools = tools.filter((t) => t.kind === 'collection');
  if (collectionTools.length === 0) {
    return true;
  }
  const best = collectionTools.reduce((acc, t) =>
    (t.baselineSampleCount ?? 0) > (acc.baselineSampleCount ?? 0) ? t : acc,
  );
  if ((best.baselineSampleCount ?? 0) <= 3) {
    return true;
  }
  if (best.fields.length === 1) {
    return true;
  }
  if (!best.fields.some((f) => f.name === 'title' || f.name === 'name')) {
    return true;
  }
  return false;
}

function shownShare($: cheerio.CheerioAPI, tools: ToolSpec[], $shown: cheerio.CheerioAPI): { shown: number; listed: number } {
  const list = tools.find((tool) => tool.kind === 'collection');
  const label = list?.fields.find((field) => field.name === 'title') ?? list?.fields.find((field) => field.valueType === 'text');
  if (!list || !label) return { shown: 0, listed: 0 };
  const squash = (text: string) => text.replace(/\s+/g, '');
  dropUnshown($shown);
  const text = squash($shown('body').text());
  const titles = extractToolData('', list, list.urlTemplate, {}, $).items.map((item) => squash(String(item[label.name] ?? '')));
  return { shown: titles.filter((title) => text.includes(title)).length, listed: titles.length };
}

function scoreDiscoveryPass(
  tools: ToolSpec[],
  capturedApis: CapturedApiEndpoint[] | undefined,
): number {
  const listScore = (t: ToolSpec) => Math.min(t.baselineSampleCount ?? 0, 50) * 10 + t.fields.length * 15;
  const isLinkList = (t: ToolSpec) => Object.hasOwn(LINK_LISTS, t.name.replace('list_', ''));
  let score = Math.max(0, ...tools.filter((t) => t.kind === 'collection' && !isLinkList(t)).map(listScore));
  for (const t of tools) {
    if (t.kind === 'search') {
      score += 20;
    } else if (t.kind === 'detail' && t.name !== 'get_page_summary') {
      score += 10;
    } else if (t.kind === 'structured') {
      score += 5;
    }
  }
  if (capturedApis && capturedApis.length > 0) {
    score += Math.min(capturedApis.length, 5) * 25;
    if (capturedApis.some((ep) => (ep.itemCountHint ?? 0) >= 2)) {
      score += 40;
    }
  }
  return score;
}

export function discoverSite(options: DiscoverSiteOptions): Promise<SiteBlueprint> {
  return inRun(() => discover(options));
}

async function discover(options: DiscoverSiteOptions): Promise<SiteBlueprint> {
  const explicitUseHeadless = options.useHeadless ?? options.renderJs;

  let fetched = await fetchPage(options.url, {
    timeoutMs: options.timeoutMs,
    maxRetries: options.maxRetries,
    retryDelayMs: options.retryDelayMs,
    headers: options.headers,
    allowLocalhost: options.allowLocalhost,
    useHeadless: explicitUseHeadless === true,
    storageState: options.storageState,
    scrollPasses: options.scrollPasses,
    headlessAdapter: options.headlessAdapter,
    fetchImpl: options.fetchImpl,
    lookupImpl: options.lookupImpl,
    checkUrl: options.checkUrl,
  });

  if (!fetched.ok) {
    throw new Error(
      `Failed to fetch "${options.url}" during discovery: ${fetched.error ?? `HTTP ${fetched.statusCode}`}`,
    );
  }

  let $ = cheerio.load(fetched.html);
  let structured = extractStructuredData($, fetched.url);
  let tools = analyzeDomForTools($, fetched.url, structured);

  const spaShell = isLikelySpaShell($, tools);
  const weakCollection = hasWeakCollectionDiscovery(tools);
  const needsBrowser = spaShell || weakCollection || hasLoadingPlaceholders($);

  if (
    !fetched.renderedWithHeadless &&
    explicitUseHeadless !== false &&
    (needsBrowser || options.compareWithBrowser) &&
    getHeadlessEnvironmentStatus().ready
  ) {
    try {
      const headlessFetched = await fetchPage(options.url, {
        timeoutMs: options.timeoutMs,
        maxRetries: 0,
        headers: options.headers,
        allowLocalhost: options.allowLocalhost,
        useHeadless: true,
        storageState: options.storageState,
        scrollPasses: options.scrollPasses,
        headlessAdapter: options.headlessAdapter,
        fetchImpl: options.fetchImpl,
        lookupImpl: options.lookupImpl,
        checkUrl: options.checkUrl,
      });
      if (headlessFetched.ok && headlessFetched.renderedWithHeadless) {
        const $headless = cheerio.load(headlessFetched.html);
        const headlessStructured = extractStructuredData($headless, headlessFetched.url);
        const { shown, listed } = needsBrowser ? { shown: 0, listed: 0 } : shownShare($, tools, $headless);
        const isPartlyShown = shown < listed && shown >= listed / 3;
        const headlessTools = needsBrowser || isPartlyShown ? analyzeDomForTools($headless, headlessFetched.url, headlessStructured) : [];
        const staticScore = scoreDiscoveryPass(tools, fetched.capturedApis);
        const headlessScore = scoreDiscoveryPass(headlessTools, headlessFetched.capturedApis);
        const known = new Set(tools.map((tool) => tool.containerSelector));
        const bringsList = headlessTools.some((tool) => tool.kind === 'collection' && !known.has(tool.containerSelector));
        const tellsMore = bringsList || headlessScore > staticScore || (spaShell && headlessScore >= staticScore);
        const listsShown = (headlessTools.find((tool) => tool.kind === 'collection')?.baselineSampleCount ?? 0) >= shown * 0.8;
        if (needsBrowser ? tellsMore : isPartlyShown && listsShown) {
          fetched = headlessFetched;
          $ = $headless;
          structured = headlessStructured;
          tools = headlessTools;
        }
      }
    } catch {
      void 0;
    }
  }

  const links = collectPageLinks($, fetched.url);
  const parsedUrl = new URL(fetched.url);
  options.onPage?.({ url: fetched.url, links });
  const headers = headersForSameHost(options.url, fetched.url, options.headers);
  const now = new Date().toISOString();
  const reading = options.readPublished ? readPublished(parsedUrl.origin, options).catch(() => undefined) : undefined;

  const fragmentHtmlByUrl = new Map<
    string,
    { html: string; $: cheerio.CheerioAPI; isStatic: boolean }
  >();
  if (fetched.capturedHtmlFragments && fetched.capturedHtmlFragments.length > 0) {
    const mainCollectionScore = scoreDiscoveryPass(
      tools.filter((t) => t.kind === 'collection' || t.kind === 'search'),
      undefined,
    );
    let bestFragScore = mainCollectionScore;
    let bestFragTools: ToolSpec[] | undefined;

    for (const frag of fetched.capturedHtmlFragments) {
      try {
        const $frag = cheerio.load(frag.html);
        const fragStructured = extractStructuredData($frag, frag.url);
        const fragTools = analyzeDomForTools($frag, frag.url, fragStructured);
        const fragPrimary = fragTools.filter(
          (t) => t.kind === 'collection' || t.kind === 'search',
        );
        if (fragPrimary.length === 0) continue;
        const fragScore = scoreDiscoveryPass(fragPrimary, undefined);
        const hasScripts = $frag('script').length > 0;
        fragmentHtmlByUrl.set(frag.url, { html: frag.html, $: $frag, isStatic: !hasScripts });
        if (fragScore > bestFragScore) {
          bestFragScore = fragScore;
          bestFragTools = fragTools;
        }
      } catch {
        void 0;
      }
    }

    if (bestFragTools && bestFragTools.length > 0) {
      const mainStructuredTool = tools.find((t) => t.kind === 'structured');
      const adoptedTools = bestFragTools.filter((t) => t.kind !== 'structured');
      if (mainStructuredTool && !adoptedTools.some((t) => t.name === mainStructuredTool.name)) {
        adoptedTools.push(mainStructuredTool);
      }
      tools = adoptedTools;
    }
  }

  if (options.llmConfig?.enabled && options.llmConfig.provider !== 'none') {
    const explicitAiAssist = options.aiAssist === true;
    const shouldTriggerLlm =
      explicitAiAssist ||
      (options.aiAssist !== false && isWeakDeterministicDiscovery(tools));

    if (shouldTriggerLlm) {
      const primaryTool = tools.find((t) => t.kind === 'collection' && t.sourceMode !== 'json_api');
      const activeFragment = primaryTool ? fragmentHtmlByUrl.get(primaryTool.urlTemplate) : undefined;
      const llmProposal = await proposeDiscoveryWithLlm({
        $: activeFragment ? activeFragment.$ : $,
        html: activeFragment ? activeFragment.html : fetched.html,
        url: activeFragment && primaryTool ? primaryTool.urlTemplate : fetched.url,
        llmConfig: options.llmConfig,
        existingTools: tools,
        fetchImpl: options.llmFetchImpl,
      });

      if (llmProposal) {
        tools = shouldUpgradeWithLlmProposal(tools, llmProposal, explicitAiAssist)
          ? mergeLlmDiscoveryTools(tools, llmProposal)
          : nameFieldsFromProposal(tools, llmProposal);
      }
    }
  }

  const findings = await reading;
  if (findings) options.onPublished?.(findings);
  const checkRobots = robotsCheck(parsedUrl.origin, options.respectRobots ? enforcedRules(findings ?? {}) : undefined);
  const checkUrl = (address: string) => {
    checkRobots(address);
    if (isChangingLink(address)) throw new UnsafeUrlError('This address performs an action, so it was not opened');
  };
  const isOwn = (address: string) => URL.canParse(address) && new URL(address).origin === parsedUrl.origin;
  for (let i = 0; i < tools.length; i++) {
    const tool = tools[i];

    if (tool.kind === 'detail' && tool.urlTemplate !== fetched.url) {
      if (options.skipLinkedDetail) continue;
      try {
        const detailTimeout = Math.min(options.timeoutMs ?? 15000, 15000);
        const sourceCol = tool.sourceCollectionTool
          ? tools.find((t) => t.name === tool.sourceCollectionTool)
          : undefined;
        const candidateUrls: string[] = [tool.urlTemplate];
        if (sourceCol) {
          const urlField = sourceCol.fields.find((f) => f.valueType === 'url');
          for (const raw of urlField?.fingerprint.sampleValues ?? []) {
            try {
              const abs = new URL(raw, fetched.url).toString();
              const isSafe = !isChangingLink(abs) && !isActionCall(tool, abs);
              if (!candidateUrls.includes(abs) && candidateUrls.length < 5 && isSafe) {
                candidateUrls.push(abs);
              }
            } catch {
              continue;
            }
          }
        }
        candidateUrls.sort((a, b) => Number(isOwn(b)) - Number(isOwn(a)));
        candidateUrls.splice(3);

        let bestDetailFetch: typeof fetched | undefined;
        let bestDetail$: cheerio.CheerioAPI | null = null;
        let bestRefined: ToolSpec | undefined;

        for (const candUrl of candidateUrls) {
          const detailHeaders = getSameOriginHeaders(candUrl, parsedUrl.origin, headers);
          const storageState = isOwn(candUrl) ? options.storageState : undefined;
          const visit = (useHeadless: boolean) =>
            fetchPage(candUrl, {
              timeoutMs: detailTimeout,
              maxRetries: 0,
              headers: detailHeaders,
              allowLocalhost: options.allowLocalhost,
              useHeadless,
              storageState,
              headlessAdapter: options.headlessAdapter,
              fetchImpl: options.fetchImpl,
              lookupImpl: options.lookupImpl,
              checkUrl,
            }).catch(() => undefined);
          let detailFetch = await visit(false);
          let $detail = detailFetch?.ok && detailFetch.html.length > 0 ? cheerio.load(detailFetch.html) : null;
          let refined = $detail && detailFetch ? buildDetailTool($detail, detailFetch.url, tool.name, tool.params) : undefined;
          const hasHydrationRecipe = Boolean(
            refined && refined.fields.length >= 3 && refined.fields.every((f) => f.strategy === 'hydration'),
          );
          if (isOwn(candUrl) && Boolean(fetched.renderedWithHeadless) && !hasHydrationRecipe) {
            const headlessDetailFetch = await visit(true);
            if (headlessDetailFetch?.ok && headlessDetailFetch.html.length > 0) {
              const $headlessDetail = cheerio.load(headlessDetailFetch.html);
              const headlessRefined = buildDetailTool(
                $headlessDetail,
                headlessDetailFetch.url,
                tool.name,
                tool.params,
              );
              if (
                headlessRefined &&
                (!refined || headlessRefined.fields.length > refined.fields.length)
              ) {
                detailFetch = headlessDetailFetch;
                $detail = $headlessDetail;
                refined = headlessRefined;
              }
            }
          }
          if (refined && (!bestRefined || refined.fields.length > bestRefined.fields.length)) {
            bestDetailFetch = detailFetch;
            bestDetail$ = $detail;
            bestRefined = refined;
          }
          const hasDesc = Boolean(refined?.fields.some((f) => f.name === 'description'));
          if (refined && refined.fields.length >= 2 && hasDesc) {
            break;
          }
        }

        if (bestDetailFetch && bestDetailFetch.ok && bestDetailFetch.html.length > 0 && bestDetail$) {
          if (bestRefined && bestRefined.fields.length > 0) {
            tool.fields = bestRefined.fields;
          }
          const detailExtraction = extractToolData(
            bestDetailFetch.html,
            tool,
            bestDetailFetch.url,
            {},
            bestDetail$,
          );
          const detailValidation = validateExtraction(tool, detailExtraction, bestDetailFetch.html, {
            httpStatus: bestDetailFetch.statusCode,
          });
          tool.baselineSampleCount = detailExtraction.rawItemCount;
          if (detailValidation.valid) {
            tool.lastVerifiedAt = now;
          }
        }
      } catch {
        void 0;
      }
      continue;
    }

    const fragmentTarget = fragmentHtmlByUrl.get(tool.urlTemplate);
    const sourceHtml = fragmentTarget ? fragmentTarget.html : fetched.html;
    const source$ = fragmentTarget ? fragmentTarget.$ : $;
    const sourceUrl = fragmentTarget ? tool.urlTemplate : fetched.url;
    const extraction = extractToolData(sourceHtml, tool, sourceUrl, {}, source$);
    const validation = validateExtraction(tool, extraction, sourceHtml, {
      httpStatus: fetched.statusCode,
    });
    tool.baselineSampleCount = extraction.rawItemCount;
    if (validation.valid) {
      tool.lastVerifiedAt = now;
    }
  }

  const capturedApis: CapturedApiEndpoint[] | undefined =
    fetched.capturedApis && fetched.capturedApis.length > 0
      ? fetched.capturedApis.map((ep) => ({ ...ep }))
      : undefined;

  if (capturedApis && capturedApis.length > 0) {
    let bestVerifiedIndex = -1;
    let bestVerifiedScore = Number.NEGATIVE_INFINITY;
    const probeTimeout = Math.min(options.timeoutMs ?? 8000, 8000);
    const hasRealDomList = tools.some(
      (t) =>
        t.kind === 'collection' &&
        t.sourceMode !== 'json_api' &&
        (t.baselineSampleCount ?? 0) >= 2,
    );

    for (let idx = 0; idx < capturedApis.length; idx++) {
      const api = capturedApis[idx];
      const apiMethod = api.method.toUpperCase();
      if (apiMethod !== 'GET' && apiMethod !== 'POST') continue;
      if (apiMethod === 'POST' && !api.requestBody) continue;
      if (!isRepeatable(api)) continue;
      if ((api.itemCountHint ?? 0) < 2) continue;

      try {
        const probe = await probeCapturedApiDirectHttp(api, {
          headers: getSameOriginHeaders(api.url, parsedUrl.origin, headers),
          siteOrigin: parsedUrl.origin,
          allowLocalhost: options.allowLocalhost,
          timeoutMs: probeTimeout,
          fetchImpl: options.fetchImpl,
          lookupImpl: options.lookupImpl,
        });
        api.directHttpVerified = probe.ok;
        api.directHttpStatus = probe.statusCode;
        if (probe.ok && probe.items && probe.items.length > 0 && probe.itemsPath) {
          delete api.directHttpReason;
          api.itemsJsonPath = probe.itemsPath;
          api.itemCountHint = probe.items.length;
          api.sampleItems = compactSampleItems(probe.items, 3, 240);
          api.sampleKeys = Object.keys(probe.items[0]).slice(0, 12);
          if (hasRealDomList && isNonPrimaryApiCandidate(api)) {
            continue;
          }
          const score = scoreCapturedApiForPromotion(
            api,
            probe.items.length,
            api.sampleKeys.length,
            fetched.url,
          );
          if (score > bestVerifiedScore) {
            bestVerifiedScore = score;
            bestVerifiedIndex = idx;
          }
        } else {
          api.directHttpReason = probe.reason ?? 'Direct HTTP verification failed';
        }
      } catch (err) {
        api.directHttpVerified = false;
        api.directHttpStatus = 0;
        api.directHttpReason = err instanceof Error ? err.message : String(err);
      }
    }

    if (bestVerifiedIndex >= 0) {
      const targetApi = capturedApis[bestVerifiedIndex];
      try {
        const promoted = await promoteCapturedApiToTool(targetApi, {
          headers: getSameOriginHeaders(targetApi.url, parsedUrl.origin, headers),
          siteOrigin: parsedUrl.origin,
          allowLocalhost: options.allowLocalhost,
          timeoutMs: probeTimeout,
          fetchImpl: options.fetchImpl,
          lookupImpl: options.lookupImpl,
          existingToolNames: tools.map((t) => t.name),
        });
        capturedApis[bestVerifiedIndex] = promoted.updatedApi;
        const primaryDomTool = tools.find(
          (t) => t.kind === 'collection' && t.sourceMode !== 'json_api',
        );
        if (primaryDomTool) {
          promoted.tool.fallbackToolName = primaryDomTool.name;
        }
        tools.push(promoted.tool);
      } catch {
        void 0;
      }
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

  const primaryCollections = tools.filter(
    (t) => (t.kind === 'collection' || t.kind === 'search') && t.sourceMode !== 'json_api',
  );
  const allPrimaryStaticFragments =
    primaryCollections.length > 0 &&
    primaryCollections.every((t) => fragmentHtmlByUrl.get(t.urlTemplate)?.isStatic === true);
  const needsRuntimeHeadless = Boolean(fetched.renderedWithHeadless) && !allPrimaryStaticFragments;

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
    ...(fetched.renderedWithHeadless
      ? {
          ...(needsRuntimeHeadless ? { useHeadless: true } : {}),
          renderedWithHeadless: true,
        }
      : {}),
    ...(capturedApis && capturedApis.length > 0 ? { capturedApis } : {}),
    ...(headers ? { headers: { ...headers } } : {}),
    tools,
    tree: createTree(fetched.url, links),
    structuredData: structured.summary,
    createdAt: now,
    updatedAt: now,
    lastCheckedAt: now,
  };

  return findings ? addPublished(blueprint, findings, now) : blueprint;
}
