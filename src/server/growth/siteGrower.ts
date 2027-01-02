import { isBranchDisallowed, isDisallowed } from '../../shared/robots.js';
import { findBranch, hasLoginHeader, isGrowable, TREE_LIMITS } from '../../shared/siteTree.js';
import type {
  ExecutionResult,
  RobotsRule,
  SiteBlueprint,
  SiteBranch,
  StudioEventType,
  ToolSpec,
} from '../../shared/types.js';
import { addPublished, readPublished, readRobots, type ReadOptions } from '../discovery/publishedSources.js';
import { fetchPage, UnsafeUrlError, type FetchOptions, type UrlCheck } from '../discovery/fetcher.js';
import { addScriptApis } from '../discovery/scriptApis.js';
import { readSiteScripts, type ScriptPage } from '../discovery/scriptFiles.js';
import { compactHealSamples } from '../healing/healOrchestrator.js';
import {
  attachCookieHeader,
  buildSameOriginSessionCookie,
  resolveSessionContext,
} from '../healing/authGuard.js';
import { toolResponseCache } from '../healing/responseCache.js';
import type { McpNotificationHub, McpToolExecutor } from '../mcp/mcpServerFactory.js';
import { inRun } from '../proxy/proxyPool.js';
import type { DiscoverSiteFn } from '../routes/apiRouter.js';
import type { StudioEventBus } from '../routes/eventBus.js';
import type { BlueprintStore } from '../store/blueprintStore.js';
import type { SessionVault } from '../store/sessionVault.js';
import {
  buildPatternTemplate,
  canonicalUrl,
  decodeSegment,
  isActionLink,
  isChangingLink,
  isPaged,
  matchesPattern,
  paramsForSample,
  stemOf,
  type PageLink,
} from './linkPatterns.js';
import { isRobotsError, respectedRules, respectingRobots, robotsCheck } from './robotsPolicy.js';
import {
  addLinks,
  contentKeys,
  createTree,
  isSameContent,
  removeBranch,
  resolveBranch,
  splitBranch,
} from './treeBuilder.js';

const HOUR_MS = 3_600_000;
const RULES_LAST_MS = 24 * HOUR_MS;
const SAMPLE_ITEMS = 3;
const PARAM_EXAMPLES = 3;
const NAME_LENGTH = 40;
const SCRIPT_LIMITS = { branches: 4, pageMs: 15_000, totalMs: 60_000 };
const CHECK_OPTIONS = { autoHeal: false, dryRun: true, skipCache: true };

type GrownBy = 'user' | 'agent';

export class GrowthError extends Error {
  constructor(
    readonly statusCode: 404 | 409 | 429,
    message: string,
  ) {
    super(message);
    this.name = 'GrowthError';
  }
}

export interface GrowResult {
  site: SiteBlueprint;
  branch: SiteBranch;
}

export interface SiteGrower {
  start(slug: string, by?: GrownBy): Promise<SiteBlueprint>;
  readPublished(slug: string): Promise<SiteBlueprint>;
  readRules(siteId: string): Promise<SiteBlueprint>;
  searchScripts(slug: string, hosts?: string[]): Promise<SiteBlueprint>;
  grow(slug: string, branch: string, by: GrownBy): Promise<GrowResult>;
  approve(slug: string, branchId: string): Promise<GrowResult>;
  setEnabled(slug: string, branchId: string, enabled: boolean): Promise<GrowResult>;
  remove(slug: string, branchId: string): Promise<SiteBlueprint>;
}

export interface SiteGrowerOptions {
  store: BlueprintStore;
  discoverSiteFn: DiscoverSiteFn;
  executeToolFn: McpToolExecutor;
  sessionVault?: SessionVault;
  notificationHub?: McpNotificationHub;
  eventBus?: StudioEventBus;
  allowLocalhost?: boolean;
  pauseMs?: number;
  now?: () => number;
}

interface Page {
  sample: string;
  found: SiteBlueprint;
  links: PageLink[];
}

interface Closed {
  state: 'duplicate' | 'empty' | 'failed';
  duplicateOf?: string;
  error?: string;
}

interface Explored {
  tools: ToolSpec[];
  links: PageLink[];
  partial: boolean;
  sampleItems: Record<string, unknown>[];
  contentKeys: string[];
}

type Assessment = (Closed | Explored) & { homeKeys?: string[] };
type Outcome = Assessment & { landedUrl?: string };

interface ChangeOptions {
  branchId?: string;
  typeOf?: (site: SiteBlueprint) => StudioEventType;
  createRevision?: boolean;
}

function stayOn(site: SiteBlueprint, requested: string): UrlCheck {
  return (url) => {
    const { origin } = new URL(url);
    if (origin !== site.origin) throw new UnsafeUrlError(`The page leads to another site: ${origin}`);
    if (isChangingLink(url) && !isChangingLink(requested)) {
      throw new UnsafeUrlError('The page leads to an address that performs an action, so it was not opened');
    }
  };
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function requireBranch(site: SiteBlueprint, branchId: string): SiteBranch {
  const branch = findBranch(site.tree ?? [], branchId);
  if (!branch) throw new GrowthError(404, `Branch "${branchId}" not found`);
  return branch;
}

function resolveRequested(site: SiteBlueprint, requested: string): SiteBranch {
  const elsewhere = URL.canParse(requested) && new URL(requested).origin !== site.origin;
  const branch = elsewhere ? undefined : resolveBranch(site.tree!, requested);
  if (!branch) throw new GrowthError(404, `No known page matches "${requested}"`);
  return branch;
}

function findRoot(site: SiteBlueprint): SiteBranch {
  return site.tree!.find(({ parentId }) => !parentId)!;
}

function patchBranch(site: SiteBlueprint, branchId: string, patch: Partial<SiteBranch>): SiteBlueprint {
  return {
    ...site,
    tree: site.tree!.map((branch) => (branch.id === branchId ? { ...branch, ...patch } : branch)),
  };
}

function isPatterned({ pattern }: SiteBranch): boolean {
  return pattern.includes('{slug') || pattern.includes('?');
}

function prefer(urls: string[], isPreferred: (url: string) => boolean): string[] {
  const preferred = urls.filter(isPreferred);
  return preferred.length > 0 ? preferred : urls;
}

function examplesOf({ samples }: SiteBranch, rules?: RobotsRule[]): Set<string> {
  const safe = prefer(samples, (url) => !isActionLink(url));
  const allowed = prefer(safe, (url) => !isDisallowed(rules, url));
  const usable = prefer(allowed, (url) => !isPaged(url));
  return new Set([usable[0], usable.at(-1)!]);
}

function refuseWhenOff({ agentGrowth }: SiteBlueprint, by: GrownBy): void {
  if (by === 'agent' && agentGrowth === 'off') {
    throw new GrowthError(409, 'Agent growth is off for this site');
  }
}

function nounOf(pattern: string): string {
  const literal = pattern
    .split('?')[0]
    .split('/')
    .filter((part) => part && !part.startsWith('{slug'))
    .at(-1);
  const snake = decodeSegment(stemOf(literal ?? ''))
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/([a-z\d])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[^a-z\d]+/g, '_')
    .slice(0, NAME_LENGTH)
    .replace(/^_+|_+$/g, '');
  return snake || 'page';
}

export function withFreeNames(tools: ToolSpec[], existing: ToolSpec[]): ToolSpec[] {
  const taken = new Set(existing.map((tool) => tool.name));
  const renamed = new Map<string, string>();
  for (const { name } of tools) {
    let free = name;
    for (let count = 2; taken.has(free); count++) free = `${name}_${count}`;
    taken.add(free);
    renamed.set(name, free);
  }
  return tools.map((tool) => ({
    ...tool,
    name: renamed.get(tool.name)!,
    fallbackToolName: tool.fallbackToolName && renamed.get(tool.fallbackToolName),
  }));
}

function pickMain(pages: Page[], patterned: boolean): { page: Page; tool: ToolSpec } | undefined {
  const found = pages.flatMap((page) => page.found.tools.map((tool) => ({ page, tool })));
  const isList = ({ tool }: { tool: ToolSpec }) => Number(tool.kind === 'collection');
  const [best] = found
    .filter(
      ({ tool }) =>
        tool.sourceMode !== 'json_api' &&
        (tool.kind === 'collection' || (tool.kind === 'detail' && !tool.sourceCollectionTool)),
    )
    .sort(
      (a, b) =>
        isList(b) - isList(a) || (b.tool.baselineSampleCount ?? 0) - (a.tool.baselineSampleCount ?? 0),
    );
  return best ?? (patterned ? undefined : found.find(({ tool }) => tool.sourceMode === 'json_api'));
}

function buildPageTool(branch: SiteBranch, { sample, found }: Page, tool: ToolSpec): ToolSpec {
  const template = buildPatternTemplate(branch.pattern, sample);
  const params = template.params.map((param) => {
    const values = branch.samples.map((url) => paramsForSample(branch.pattern, url)[param.name]);
    const examples = [...new Set(values)].filter(Boolean).slice(0, PARAM_EXAMPLES);
    return examples.length > 0
      ? { ...param, description: `${param.description}, e.g. ${examples.join(', ')}` }
      : param;
  });
  const ownAddress = params.length === 0 && tool.urlTemplate !== found.url;
  const urlTemplate = ownAddress ? tool.urlTemplate : template.urlTemplate;
  return {
    ...tool,
    name: `${tool.kind === 'collection' ? 'list' : 'get'}_${nounOf(branch.pattern)}`,
    description: tool.description.replaceAll(found.url, () => urlTemplate),
    urlTemplate,
    params: [...params, ...tool.params.filter(({ name }) => !params.some((param) => param.name === name))],
  };
}

function buildTools(site: SiteBlueprint, branch: SiteBranch, pages: Page[]): ToolSpec[] {
  const patterned = isPatterned(branch);
  const main = pickMain(pages, patterned);
  if (!main) return [];
  const { page, tool } = main;
  const noun = nounOf(branch.pattern);
  const usedAddresses = new Set(
    [...site.tools, ...site.tree!.flatMap(({ proposedTools }) => proposedTools ?? [])].map(
      ({ urlTemplate }) => urlTemplate,
    ),
  );
  const search = page.found.tools.find(
    ({ kind, params, urlTemplate }) =>
      kind === 'search' &&
      params.some((param) => param.name === 'query' && param.in === 'query') &&
      !usedAddresses.has(urlTemplate) &&
      !(patterned && matchesPattern(branch.pattern, urlTemplate)),
  );
  const json = patterned ? undefined : page.found.tools.find(({ sourceMode }) => sourceMode === 'json_api');
  const html = tool === json ? undefined : buildPageTool(branch, page, tool);
  const tools = [
    ...(html ? [html] : []),
    ...(search ? [{ ...search, name: `search_${noun}` }] : []),
    ...(json
      ? [
          {
            ...json,
            name: `list_${noun}_api`,
            fallbackToolName: json.fallbackToolName === tool.name ? html?.name : undefined,
          },
        ]
      : []),
  ];
  const useHeadless = page.found.useHeadless && !site.useHeadless ? true : undefined;
  return tools.map((grown) => ({ ...grown, branchId: branch.id, useHeadless }));
}

function goLive(site: SiteBlueprint, branch: SiteBranch): SiteBlueprint {
  return {
    ...patchBranch(site, branch.id, { state: 'live', proposedTools: undefined }),
    tools: [...site.tools, ...withFreeNames(branch.proposedTools ?? [], site.tools)],
  };
}

function storeExplored(
  site: SiteBlueprint,
  branch: SiteBranch,
  { tools, links, partial, ...content }: Explored,
): SiteBlueprint {
  const children = partial ? splitBranch(site.tree!, branch) : [];
  if (children.length > 0) {
    const split = patchBranch(site, branch.id, { state: 'split' });
    return { ...split, tree: [...split.tree!, ...children] };
  }
  const pending = patchBranch(site, branch.id, {
    ...content,
    state: 'pending',
    proposedTools: withFreeNames(tools, site.tools),
    ...(partial ? { error: 'Works on some pages only' } : {}),
  });
  return { ...pending, tree: addLinks(pending.tree!, branch.id, links) };
}

export function createSiteGrower(options: SiteGrowerOptions): SiteGrower {
  const { store, sessionVault, now = Date.now, pauseMs = 500 } = options;
  const executeForAgent = respectingRobots(options.executeToolFn, store);
  const queues = new Map<string, Promise<unknown>>();
  const inFlight = new Map<string, Promise<GrowResult>>();
  const removed = new Set<string>();
  const failedMappings = new Map<string, number>();
  const rulesReads = new Map<string, Promise<SiteBlueprint | undefined>>();
  const failedRules = new Map<string, number>();

  const keyOf = (site: SiteBlueprint, branch: SiteBranch) => `${site.id}/${branch.id}`;
  const pause = () => new Promise((resolve) => setTimeout(resolve, pauseMs));
  const isWithinHour = (time: number) => now() - time < HOUR_MS;
  const timestamp = () => new Date(now()).toISOString();
  const hasFreshRules = ({ published }: SiteBlueprint) =>
    published !== undefined && now() - Date.parse(published.robotsReadAt) < RULES_LAST_MS;
  const isRecent = ({ exploredAt }: SiteBranch) =>
    exploredAt !== undefined && isWithinHour(Date.parse(exploredAt));

  function enqueue<T>(siteId: string, job: () => Promise<T>): Promise<T> {
    const result = (queues.get(siteId) ?? Promise.resolve()).then(job);
    const tail = result
      .catch(() => undefined)
      .then(() => {
        if (queues.get(siteId) === tail) queues.delete(siteId);
      });
    queues.set(siteId, tail);
    return result;
  }

  async function loadSite(idOrSlug: string): Promise<SiteBlueprint> {
    const site = await store.getSite(idOrSlug);
    if (!site) throw new GrowthError(404, `Site "${idOrSlug}" not found`);
    return site;
  }

  async function change(
    idOrSlug: string,
    summary: string,
    mutator: (latest: SiteBlueprint) => SiteBlueprint | null,
    { branchId, typeOf = () => 'site_updated', createRevision }: ChangeOptions = {},
  ): Promise<SiteBlueprint> {
    const saved = await store.mutateSite(idOrSlug, mutator, { reason: summary, source: 'growth', createRevision });
    if (!saved) return loadSite(idOrSlug);
    toolResponseCache.invalidateSite(saved.id);
    await options.notificationHub?.notifySiteUpdated(saved.slug);
    options.eventBus?.emit({
      id: crypto.randomUUID(),
      type: typeOf(saved),
      siteSlug: saved.slug,
      siteId: saved.id,
      timestamp: saved.updatedAt,
      summary,
      data: { branchId },
    });
    return saved;
  }

  async function readOptionsFor(site: SiteBlueprint): Promise<ReadOptions> {
    const settings = await store.getSettings();
    return {
      allowLocalhost: site.allowLocalhost ?? options.allowLocalhost ?? settings.allowLocalhost,
      timeoutMs: settings.defaultTimeoutMs,
      respectRobots: settings.respectRobots,
    };
  }

  async function loginOptionsFor(
    site: SiteBlueprint,
    url: string,
  ): Promise<Pick<FetchOptions, 'headers' | 'storageState' | 'useHeadless'>> {
    const { sessionKey, storageState } = await resolveSessionContext(sessionVault, site);
    const cookie = await buildSameOriginSessionCookie(sessionVault, sessionKey, url, site.origin);
    return { headers: attachCookieHeader({ ...site.headers }, cookie), storageState, useHeadless: site.useHeadless };
  }

  async function discover(
    site: SiteBlueprint,
    url: string,
    by?: GrownBy,
    checkUrl?: UrlCheck,
  ): Promise<Omit<Page, 'sample'>> {
    const settings = await store.getSettings();
    const checkPage = stayOn(site, url);
    let links: PageLink[] = [];
    const found = await options.discoverSiteFn({
      url,
      ...(await loginOptionsFor(site, url)),
      ...(await readOptionsFor(site)),
      maxRetries: settings.maxRetries,
      llmConfig: by === 'user' ? settings.llm : undefined,
      skipLinkedDetail: true,
      checkUrl: (address) => {
        checkPage(address);
        checkUrl?.(address);
      },
      onPage: (page) => {
        checkPage(page.url);
        links = page.links;
      },
    });
    return { found, links };
  }

  async function mapHome(site: SiteBlueprint): Promise<SiteBlueprint> {
    const { found, links } = await discover(site, site.url);
    if (isActionLink(found.url) && !isActionLink(site.url)) {
      throw new GrowthError(409, 'The page needs sign-in');
    }
    const tree = createTree(found.url, links);
    const findings = await readPublished(site.origin, await readOptionsFor(site)).catch(() => undefined);
    return change(site.id, `Mapped ${site.name}`, (latest) => {
      if (latest.tree) return null;
      const mapped = { ...latest, tree };
      return findings ? addPublished(mapped, findings, timestamp()) : mapped;
    });
  }

  async function mapOnce(siteId: string, by: GrownBy): Promise<SiteBlueprint> {
    const site = await loadSite(siteId);
    if (site.tree) return site;
    refuseWhenOff(site, by);
    if (by === 'agent' && isWithinHour(failedMappings.get(siteId) ?? -Infinity)) {
      throw new GrowthError(429, 'The home page could not be mapped within the last hour');
    }
    try {
      const mapped = await mapHome(site);
      failedMappings.delete(siteId);
      return mapped;
    } catch (err) {
      failedMappings.set(siteId, now());
      if (err instanceof GrowthError) throw err;
      throw new GrowthError(409, `The home page could not be mapped: ${messageOf(err)}`);
    }
  }

  async function start(slug: string, by: GrownBy = 'user'): Promise<SiteBlueprint> {
    const site = await loadSite(slug);
    refuseWhenOff(site, by);
    return site.tree ? site : enqueue(site.id, () => mapOnce(site.id, by));
  }

  async function readAgain(slug: string): Promise<SiteBlueprint> {
    const { id, tree } = await loadSite(slug);
    if (!tree) return start(id);
    return enqueue(id, async () => {
      const site = await loadSite(id);
      const findings = await readPublished(site.origin, await readOptionsFor(site));
      if (!findings) throw new GrowthError(409, 'robots.txt could not be read, so nothing else was tried');
      return change(id, `Read the published files of ${site.name}`, (latest) =>
        addPublished(latest, findings, timestamp()),
      );
    });
  }

  async function loadPages(site: SiteBlueprint, deadline: number): Promise<ScriptPage[]> {
    const { allowLocalhost } = await readOptionsFor(site);
    const branches = (site.tree ?? []).filter(({ parentId, state }) => parentId && state === 'live');
    const examples = branches.slice(0, SCRIPT_LIMITS.branches).map((branch) => [...examplesOf(branch)][0]);
    const pages: ScriptPage[] = [];
    for (const url of new Set([site.url, ...examples.filter((example) => !isActionLink(example))])) {
      if (pages.length > 0) await pause();
      const timeoutMs = Math.min(SCRIPT_LIMITS.pageMs, deadline - Date.now());
      if (timeoutMs <= 0) break;
      const page = await fetchPage(url, {
        ...(await loginOptionsFor(site, url)),
        allowLocalhost,
        timeoutMs,
        maxRetries: 0,
        checkUrl: stayOn(site, url),
      }).catch(() => undefined);
      if (page?.ok && new URL(page.url).origin === site.origin) pages.push(page);
      else if (pages.length === 0) {
        throw new GrowthError(409, `The home page could not be read${page?.error ? `: ${page.error}` : ''}`);
      }
    }
    return pages;
  }

  async function searchScripts(slug: string, hosts: string[] = []): Promise<SiteBlueprint> {
    const { id } = await loadSite(slug);
    return enqueue(id, () =>
      inRun(async () => {
        const site = await loadSite(id);
        const deadline = Date.now() + SCRIPT_LIMITS.totalMs;
        const { allowLocalhost } = await readOptionsFor(site);
        const { hasSession } = await resolveSessionContext(sessionVault, site);
        const { findings, ...search } = await readSiteScripts(await loadPages(site, deadline), {
          siteUrl: site.url,
          hosts,
          signedIn: hasSession || hasLoginHeader(site),
          deadline,
          allowLocalhost,
        });
        if (search.files === 0 && search.skippedFiles > 0) {
          throw new GrowthError(409, 'None of the scripts could be read');
        }
        return change(
          id,
          `Searched the scripts of ${site.name}`,
          (latest) => addScriptApis(latest, findings, { searchedAt: timestamp(), ...search }),
          { createRevision: false },
        );
      }),
    );
  }

  function refreshRules(siteId: string): Promise<SiteBlueprint | undefined> {
    const running = rulesReads.get(siteId) ?? refreshOnce(siteId).finally(() => rulesReads.delete(siteId));
    rulesReads.set(siteId, running);
    return running;
  }

  async function refreshOnce(siteId: string): Promise<SiteBlueprint | undefined> {
    const site = await loadSite(siteId);
    if (hasFreshRules(site)) return site;
    const robots = await readRobots(site.origin, await readOptionsFor(site));
    if (!robots) {
      failedRules.set(siteId, now());
      return undefined;
    }
    const { rules, rulesCut } = robots;
    return change(site.id, `Read robots.txt of ${site.name}`, (latest) => ({
      ...latest,
      published: { ...latest.published, robotsReadAt: timestamp(), rules, rulesCut },
    }));
  }

  async function readRules(siteId: string): Promise<SiteBlueprint> {
    const mayRead = !isWithinHour(failedRules.get(siteId) ?? -Infinity);
    const site = mayRead ? await refreshRules(siteId) : undefined;
    if (!site) {
      throw new GrowthError(429, "The site's robots.txt could not be read. Agents can try again after an hour.");
    }
    return site;
  }

  function needsExploring(
    site: SiteBlueprint,
    branch: SiteBranch,
    by: GrownBy,
    rules: RobotsRule[] | undefined,
  ): boolean {
    const tree = site.tree!;
    if (branch.state === 'skipped') {
      throw new GrowthError(409, `"${branch.pattern}" performs an action, so it is never opened`);
    }
    if (!isGrowable(branch) || (by === 'agent' && !branch.enabled)) return false;
    const isFreed = !rules && isRobotsError(branch.error);
    if (by === 'agent' && branch.state === 'failed' && isRecent(branch) && !isFreed) return false;
    refuseWhenOff(site, by);
    if (by === 'agent' && hasFreshRules(site) && isBranchDisallowed(rules, branch)) {
      throw new GrowthError(409, `The site's robots.txt asks robots not to open "${branch.pattern}"`);
    }
    const parent = tree.find(({ id }) => id === branch.parentId);
    if (parent?.state !== 'live' && parent?.state !== 'split') {
      throw new GrowthError(409, `Approve "${parent?.pattern}" before exploring "${branch.pattern}"`);
    }
    const explored = tree.filter((other) => other.parentId && other.exploredAt && other !== branch);
    if (explored.length >= TREE_LIMITS.explored) {
      throw new GrowthError(429, `This site already has ${TREE_LIMITS.explored} explored branches`);
    }
    const byAgents = explored.filter((other) => other.grownBy === 'agent' && isRecent(other));
    if (by === 'agent' && byAgents.length >= TREE_LIMITS.agentPerHour) {
      throw new GrowthError(429, `Agents may explore ${TREE_LIMITS.agentPerHour} branches an hour per site`);
    }
    return true;
  }

  async function visit(
    site: SiteBlueprint,
    branch: SiteBranch,
    sample: string,
    by: GrownBy,
    checkUrl: UrlCheck | undefined,
  ): Promise<Page | Closed> {
    const failed = (error: string): Closed => ({ state: 'failed', error });
    if (isActionLink(sample)) return failed('This address performs an action, so it was not opened');
    let page: Page;
    try {
      page = { sample, ...(await discover(site, sample, by, checkUrl)) };
    } catch (err) {
      return failed(messageOf(err));
    }
    const { url } = page.found;
    if (isActionLink(url)) return failed('The page needs sign-in');
    const landed = canonicalUrl(url) === canonicalUrl(sample) ? branch : resolveBranch(site.tree!, url);
    return landed && landed.id !== branch.id ? { state: 'duplicate', duplicateOf: landed.id } : page;
  }

  async function readHomeKeys(
    site: SiteBlueprint,
    root: SiteBranch,
    executeToolFn: McpToolExecutor,
  ): Promise<string[] | undefined> {
    const tool = site.tools.find(
      ({ kind, sourceMode, branchId }) =>
        kind === 'collection' && sourceMode !== 'json_api' && (!branchId || branchId === root.id),
    );
    if (root.contentKeys || !tool) return root.contentKeys;
    await pause();
    const result = await executeToolFn(site, tool.name, {}, CHECK_OPTIONS);
    return result.ok ? contentKeys(tool, result.data) : undefined;
  }

  async function explore(site: SiteBlueprint, branch: SiteBranch, by: GrownBy): Promise<Outcome> {
    const visits: (Page | Closed)[] = [];
    const rules = await respectedRules(store, site);
    const checkUrl = by === 'agent' ? robotsCheck(site.origin, rules) : undefined;
    for (const sample of examplesOf(branch, rules)) {
      if (visits.length > 0) await pause();
      visits.push(await visit(site, branch, sample, by, checkUrl));
    }
    const pages = visits.filter((visited): visited is Page => 'found' in visited);
    if (pages.length === 0) return visits[0] as Closed;

    const [{ sample, found }] = pages;
    const moved = !isPatterned(branch) && canonicalUrl(found.url) !== canonicalUrl(sample);
    return { ...(await assess(site, branch, pages, by)), landedUrl: moved ? found.url : undefined };
  }

  async function assess(
    site: SiteBlueprint,
    branch: SiteBranch,
    pages: Page[],
    by: GrownBy,
  ): Promise<Assessment> {
    const executeToolFn = by === 'agent' ? executeForAgent : options.executeToolFn;
    const tools = buildTools(site, branch, pages);
    if (tools.length === 0) return { state: 'empty' };
    const [main] = tools;
    const results: ExecutionResult[] = [];
    for (const { sample } of pages) {
      await pause();
      const params = paramsForSample(branch.pattern, sample);
      results.push(await executeToolFn({ ...site, tools }, main.name, params, CHECK_OPTIONS));
    }
    const blocked = results.find(
      ({ validation, errorKind }) =>
        validation.failureKind === 'transient_http' ||
        errorKind === 'bot_blocked' ||
        errorKind === 'auth_expired',
    );
    if (blocked) return { state: 'failed', error: blocked.error };
    const working = results.filter(({ ok }) => ok);
    if (working.length === 0) return { state: 'empty' };

    const partial = working.length < results.length;
    const lists = working.map(({ data }) => contentKeys(main, data));
    let homeKeys: string[] | undefined;
    if (!partial && lists.every((keys) => keys.length > 0)) {
      const root = findRoot(site);
      homeKeys = await readHomeKeys(site, root, executeToolFn);
      const twin = site.tree!.find((other) => {
        const known = (other === root ? homeKeys : other.contentKeys) ?? [];
        return lists.every((keys) => isSameContent(keys, known));
      });
      if (twin) return { state: 'duplicate', duplicateOf: twin.id, homeKeys };
    }
    return {
      homeKeys,
      tools,
      links: [
        ...new Map(pages.flatMap(({ links }) => links).map((link) => [canonicalUrl(link.url), link])).values(),
      ],
      partial,
      sampleItems: compactHealSamples(working[0].data, SAMPLE_ITEMS),
      contentKeys: lists[0],
    };
  }

  async function saveOutcome(
    site: SiteBlueprint,
    branch: SiteBranch,
    by: GrownBy,
    { homeKeys, ...outcome }: Outcome,
  ): Promise<GrowResult> {
    const hasSession = 'tools' in outcome && (await resolveSessionContext(sessionVault, site)).hasSession;
    const saved = await change(
      site.id,
      `Explored ${branch.pattern}`,
      (latest) => {
        const current = findBranch(latest.tree ?? [], branch.id);
        if (!current || removed.has(keyOf(site, branch))) {
          throw new GrowthError(409, `"${branch.pattern}" was removed while it was being explored`);
        }
        if (!isGrowable(current)) return null;
        const root = findRoot(latest);
        const compared = patchBranch(latest, root.id, { contentKeys: root.contentKeys ?? homeKeys });
        const stamped = patchBranch(compared, branch.id, {
          error: undefined,
          landedUrl: undefined,
          grownBy: by,
          exploredAt: timestamp(),
        });
        if ('state' in outcome) return patchBranch(stamped, branch.id, outcome);
        const stored = storeExplored(stamped, current, outcome);
        const grown = requireBranch(stored, branch.id);
        const signedIn = hasSession || hasLoginHeader(latest);
        const auto = by === 'agent' && latest.agentGrowth === 'auto' && current.enabled && !signedIn;
        return auto && grown.state === 'pending' ? goLive(stored, grown) : stored;
      },
      {
        branchId: branch.id,
        typeOf: (latest) =>
          by === 'agent' && requireBranch(latest, branch.id).state === 'pending'
            ? 'pending_growth'
            : 'site_updated',
      },
    );
    return { site: saved, branch: requireBranch(saved, branch.id) };
  }

  async function exploreAndSave(siteId: string, branchId: string, by: GrownBy): Promise<GrowResult> {
    const site = await loadSite(siteId);
    const branch = requireBranch(site, branchId);
    const rules = await respectedRules(store, site);
    if (!needsExploring(site, branch, by, rules)) return { site, branch };
    try {
      if (by === 'agent' && rules && !hasFreshRules(site)) {
        return (await refreshRules(siteId))
          ? await exploreAndSave(siteId, branchId, by)
          : await saveOutcome(site, branch, by, { state: 'failed', error: 'robots.txt could not be read' });
      }
      return await saveOutcome(site, branch, by, await explore(site, branch, by));
    } catch (err) {
      if (err instanceof GrowthError) throw err;
      return saveOutcome(site, branch, by, { state: 'failed', error: messageOf(err) });
    }
  }

  async function grow(slug: string, requested: string, by: GrownBy): Promise<GrowResult> {
    const site = await start(slug, by);
    const branch = resolveRequested(site, requested);
    if (!needsExploring(site, branch, by, await respectedRules(store, site))) return { site, branch };
    const key = keyOf(site, branch);
    const running =
      inFlight.get(key) ??
      enqueue(site.id, () => exploreAndSave(site.id, branch.id, by)).finally(() => {
        inFlight.delete(key);
        removed.delete(key);
      });
    inFlight.set(key, running);
    return running;
  }

  async function changeBranch(
    slug: string,
    branchId: string,
    action: string,
    mutator: (latest: SiteBlueprint, branch: SiteBranch) => SiteBlueprint,
  ): Promise<GrowResult> {
    const { pattern } = requireBranch(await loadSite(slug), branchId);
    const site = await change(
      slug,
      `${action} ${pattern}`,
      (latest) => mutator(latest, requireBranch(latest, branchId)),
      { branchId },
    );
    return { site, branch: requireBranch(site, branchId) };
  }

  return {
    start,
    grow,
    readPublished: readAgain,
    readRules,
    searchScripts,

    approve: (slug, branchId) =>
      changeBranch(slug, branchId, 'Approved', (latest, branch) => {
        if (branch.state !== 'pending') {
          throw new GrowthError(409, `"${branch.pattern}" has nothing to approve`);
        }
        return goLive(latest, branch);
      }),

    setEnabled: (slug, branchId, enabled) =>
      changeBranch(slug, branchId, enabled ? 'Switched on' : 'Switched off', (latest, branch) =>
        patchBranch(latest, branch.id, { enabled }),
      ),

    async remove(slug, branchId) {
      const site = await loadSite(slug);
      const key = keyOf(site, requireBranch(site, branchId));
      if (inFlight.has(key)) removed.add(key);
      const result = await changeBranch(slug, branchId, 'Removed', (latest, branch) => {
        if (!branch.parentId) throw new GrowthError(409, 'The home page cannot be removed');
        return removeBranch(latest, branch.id);
      });
      return result.site;
    },
  };
}
