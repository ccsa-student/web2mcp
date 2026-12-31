import { constants, gunzipSync } from 'node:zlib';
import { APIS_PER_SOURCE, findApiTool } from '../../shared/capturedApis.js';
import { isDisallowed } from '../../shared/robots.js';
import type { CapturedApiEndpoint, RobotsRule, SiteBlueprint } from '../../shared/types.js';
import { isActionLink, pageAddress } from '../growth/linkPatterns.js';
import { enforcedRules, robotsCheck } from '../growth/robotsPolicy.js';
import { addSitemapPages } from '../growth/treeBuilder.js';
import { inRun, NoProxyError } from '../proxy/proxyPool.js';
import { parseApiSpec, type ApiFindings } from './apiSpec.js';
import { fetchBytes, type FetchOptions } from './fetcher.js';
import { dropScriptRepeats, knownApis } from './scriptApis.js';

const MB = 1024 * 1024;
const LIMITS = {
  requests: 15,
  requestMs: 5_000,
  totalMs: 20_000,
  rulesMs: 1_000,
  robotsBytes: 500 * 1024,
  rules: 1_000,
  ruleLength: 500,
  ruleStars: 10,
  sitemaps: 6,
  indexEntries: 5_000,
  sitemapEntries: 50_000,
  sitemapBytes: 5 * MB,
  unzippedBytes: 50 * MB,
  pagesPerSitemap: 1_000,
  addressLength: 2_000,
  specBytes: 5 * MB,
};
const SPEC_PATHS = [
  '/openapi.json',
  '/swagger.json',
  '/api/openapi.json',
  '/api/swagger.json',
  '/v3/api-docs',
  '/v2/api-docs',
  '/swagger/v1/swagger.json',
  '/openapi/v1.json',
];

export type ReadOptions = Pick<FetchOptions, 'timeoutMs' | 'allowLocalhost' | 'fetchImpl' | 'lookupImpl' | 'checkUrl'> & {
  respectRobots?: boolean;
};

export interface Robots {
  rules: RobotsRule[];
  rulesCut?: boolean;
  sitemaps: string[];
}

export interface PublishedFindings {
  rules?: RobotsRule[];
  rulesCut?: boolean;
  pages: string[];
  spec?: ApiFindings & { url: string };
}

type Download = (url: string, maxBytes: number) => Promise<Buffer | undefined>;

export function parseRobots(text: string, isCut = false): Robots {
  const sitemaps: string[] = [];
  const groups = new Map<string, Map<string, RobotsRule>>();
  let agents = new Set<string>();
  let namingAgents = false;
  if (text.trimStart().startsWith('<')) return { rules: [], sitemaps };

  for (const line of text.split(/\r\n?|\n/).slice(0, isCut ? -1 : undefined)) {
    const [, field, value] = /^\s*([\w-]+)\s*:\s*([^#]*)/.exec(line) ?? [];
    const key = field?.toLowerCase();
    if (key === 'sitemap') sitemaps.push(value.trim());
    if (key === 'user-agent') {
      const agent = value.split('/')[0].trim().toLowerCase();
      if (!namingAgents) agents = new Set();
      namingAgents = true;
      if (agent === 'web2mcp' || agent === '*') {
        agents.add(agent);
        groups.set(agent, groups.get(agent) ?? new Map());
      }
    }
    if (key === 'allow' || key === 'disallow') {
      namingAgents = false;
      const path = value.trim();
      const fits = path.length <= LIMITS.ruleLength && path.split('*').length <= LIMITS.ruleStars + 1;
      if (key === 'allow' && !fits) continue;
      const shortened = path.split('*', LIMITS.ruleStars + 1).join('*').slice(0, LIMITS.ruleLength);
      const rule = { allow: key === 'allow', path: fits ? path : shortened.replace(/\$$/, '') };
      for (const agent of agents) {
        const group = groups.get(agent)!;
        if (group.size <= LIMITS.rules) group.set(`${key} ${rule.path}`, rule);
      }
    }
  }
  const rules = [...(groups.get('web2mcp') ?? groups.get('*') ?? new Map()).values()];
  const rulesCut = isCut || rules.length > LIMITS.rules;
  return { rules: rules.slice(0, LIMITS.rules), sitemaps, ...(rulesCut ? { rulesCut } : {}) };
}

export function parseSitemap(bytes: Buffer): { isIndex: boolean; urls: string[] } {
  const zipped = bytes[0] === 0x1f && bytes[1] === 0x8b;
  const text = (
    zipped
      ? gunzipSync(bytes, { finishFlush: constants.Z_SYNC_FLUSH, maxOutputLength: LIMITS.unzippedBytes })
      : bytes
  ).toString('utf8');
  const isIndex = /<sitemapindex[\s>]/i.test(text);
  const urls: string[] = [];
  for (const [, url] of text.matchAll(/<loc>(?:\s*<!\[CDATA\[)?([^<]*?)(?:\]\]>\s*)?<\/loc>/gi)) {
    urls.push(url.trim().replaceAll('&amp;', '&'));
    if (urls.length === (isIndex ? LIMITS.indexEntries : LIMITS.sitemapEntries)) break;
  }
  return { isIndex, urls };
}

function onSite(raw: string, origin: string): string | undefined {
  if (raw.length > LIMITS.addressLength || !URL.canParse(raw, origin)) return undefined;
  const site = new URL(origin);
  const url = new URL(raw, origin);
  if (url.host !== site.host || !/^https?:$/.test(url.protocol)) return undefined;
  url.protocol = site.protocol;
  return url.href;
}

function pickEvenly(urls: string[], count: number): string[] {
  if (urls.length <= count) return urls;
  return Array.from({ length: count }, (_, index) => urls[Math.floor((index * urls.length) / count)]);
}

function oneOfEachKindFirst(urls: string[]): string[] {
  const kinds = new Map<string, string>();
  for (const url of urls) {
    const kind = url.replace(/\d+/g, '');
    if (!kinds.has(kind)) kinds.set(kind, url);
  }
  return [...kinds.values(), ...urls];
}

async function readSitemaps(
  origin: string,
  { rules, sitemaps }: Robots,
  download: Download,
): Promise<string[]> {
  const ownAddresses = (urls: string[]) =>
    urls.map((url) => onSite(url, origin)).filter((url): url is string => url !== undefined);
  let rulesMs = 0;
  const isAllowed = (url: string) => {
    if (rulesMs > LIMITS.rulesMs) return false;
    const startedAt = performance.now();
    const allowed = !isDisallowed(rules, url);
    rulesMs += performance.now() - startedAt;
    return allowed;
  };
  const named = ownAddresses(sitemaps);
  const sources = new Set(named.length > 0 ? named : [`${origin}/sitemap.xml`].filter(isAllowed));
  const files = new Set(sources);
  const pages = new Set<string>();
  let requests = 0;

  for (const file of files) {
    if (requests === LIMITS.sitemaps) break;
    requests += 1;
    const bytes = await download(file, LIMITS.sitemapBytes);
    if (!bytes) continue;
    try {
      const { isIndex, urls } = parseSitemap(bytes);
      if (!isIndex) {
        ownAddresses(pickEvenly(urls, LIMITS.pagesPerSitemap))
          .filter((url) => url.length <= LIMITS.addressLength && pageAddress(url, origin, origin))
          .filter((url) => !isActionLink(url) && isAllowed(url))
          .forEach((url) => pages.add(url));
      } else if (sources.has(file)) {
        oneOfEachKindFirst(ownAddresses(urls).filter(isAllowed)).forEach((url) => files.add(url));
      }
    } catch {
      continue;
    }
  }
  return [...pages];
}

async function readSpec(
  origin: string,
  { rules }: Robots,
  download: Download,
): Promise<PublishedFindings['spec']> {
  for (const url of SPEC_PATHS.map((path) => origin + path)) {
    if (isDisallowed(rules, url)) continue;
    const bytes = await download(url, LIMITS.specBytes);
    try {
      const found = bytes && parseApiSpec(JSON.parse(new TextDecoder().decode(bytes)), url, origin);
      if (found) return { url, ...found };
    } catch {
      continue;
    }
  }
  return undefined;
}

export async function readRobots(origin: string, options: ReadOptions): Promise<Robots | undefined> {
  try {
    const { statusCode, bytes, truncated } = await fetchBytes(`${origin}/robots.txt`, {
      ...options,
      timeoutMs: Math.min(options.timeoutMs ?? LIMITS.requestMs, LIMITS.requestMs),
      maxBytes: LIMITS.robotsBytes,
    });
    if (statusCode >= 500) return undefined;
    return statusCode < 300 ? parseRobots(bytes.toString('utf8'), truncated) : { rules: [], sitemaps: [] };
  } catch (err) {
    if (err instanceof NoProxyError) throw err;
    return undefined;
  }
}

export function readPublished(origin: string, options: ReadOptions): Promise<PublishedFindings | undefined> {
  return inRun(() => readFiles(origin, options));
}

async function readFiles(
  origin: string,
  { respectRobots, ...rest }: ReadOptions,
): Promise<PublishedFindings | undefined> {
  let requests = 0;
  const countRequest = () => {
    requests += 1;
    if (requests > LIMITS.requests) throw new Error('Too many requests');
  };
  const options: ReadOptions = { ...rest, checkUrl: countRequest };
  const deadline = Date.now() + LIMITS.totalMs;
  const robots = await readRobots(origin, options);
  if (!robots && respectRobots) return undefined;
  const respected = { sitemaps: robots?.sitemaps ?? [], rules: respectRobots && robots ? enforcedRules(robots) : [] };
  const checkUrl = robotsCheck(origin, respected.rules);

  const download: Download = async (url, maxBytes) => {
    const timeoutMs = Math.min(options.timeoutMs ?? LIMITS.requestMs, LIMITS.requestMs, deadline - Date.now());
    if (timeoutMs <= 0) return undefined;
    try {
      const file = await fetchBytes(url, {
        ...options,
        timeoutMs,
        maxBytes,
        checkUrl: (address) => {
          countRequest();
          if (address !== url) checkUrl(address);
        },
      });
      return file.statusCode < 300 && onSite(file.url, origin) ? file.bytes : undefined;
    } catch (err) {
      if (err instanceof NoProxyError) throw err;
      return undefined;
    }
  };
  const pages = await readSitemaps(origin, respected, download);
  const spec = await readSpec(origin, respected, download);
  return { rules: robots?.rules, rulesCut: robots?.rulesCut, pages, ...(spec ? { spec } : {}) };
}

function mergeApis(site: SiteBlueprint, published: CapturedApiEndpoint[]): CapturedApiEndpoint[] {
  const kept = dropScriptRepeats(site, published).filter(
    (api) => api.source !== 'published' || api.dismissed || findApiTool(site, api),
  );
  const known = new Set(kept.map(({ method, url }) => `${method} ${url}`));
  const isDismissed = knownApis(kept.filter(({ dismissed }) => dismissed));
  const room = APIS_PER_SOURCE - kept.filter(({ source, dismissed }) => source === 'published' && !dismissed).length;
  const added = published.filter((api) => !known.has(`${api.method} ${api.url}`) && !isDismissed(api));
  return [...kept, ...added.slice(0, Math.max(0, room))];
}

export function addPublished(
  site: SiteBlueprint,
  { rules, rulesCut, pages, spec }: PublishedFindings,
  readAt: string,
): SiteBlueprint {
  return {
    ...site,
    tree: site.tree && addSitemapPages(site.tree, pages),
    ...(spec ? { capturedApis: mergeApis(site, spec.apis) } : {}),
    published: {
      ...site.published,
      robotsReadAt: rules ? readAt : (site.published?.robotsReadAt ?? new Date(0).toISOString()),
      readAt,
      rules: rules ?? site.published?.rules ?? [],
      rulesCut: rules ? rulesCut : site.published?.rulesCut,
      sitemapPages: pages.length,
      ...(spec ? { specUrl: spec.url, unusedApis: spec.unused, apisCut: spec.apisCut } : {}),
    },
  };
}
