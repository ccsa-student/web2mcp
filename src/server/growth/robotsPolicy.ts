import { isDisallowed } from '../../shared/robots.js';
import type { RobotsRule, SiteBlueprint, ToolSpec } from '../../shared/types.js';
import { UnsafeUrlError, type UrlCheck } from '../discovery/fetcher.js';
import { buildToolRequestUrl } from '../healing/toolUrlBuilder.js';
import type { McpToolExecutor } from '../mcp/mcpServerFactory.js';
import type { BlueprintStore } from '../store/blueprintStore.js';

const CLOSED: RobotsRule[] = [{ allow: false, path: '/' }];

export function enforcedRules({ rules = [], rulesCut }: { rules?: RobotsRule[]; rulesCut?: boolean }): RobotsRule[] {
  return rulesCut ? CLOSED : rules;
}

export async function respectedRules(
  store: BlueprintStore,
  { published }: SiteBlueprint,
): Promise<RobotsRule[] | undefined> {
  const { respectRobots } = await store.getSettings();
  return respectRobots ? enforcedRules(published ?? {}) : undefined;
}

export function robotsCheck(origin: string, rules: RobotsRule[] | undefined): UrlCheck {
  const { host } = new URL(origin);
  return (url) => {
    if (new URL(url).host === host && isDisallowed(rules, url)) {
      throw new UnsafeUrlError(`The site's robots.txt asks robots not to open "${url}"`);
    }
  };
}

function isDisallowedByDefault(rules: RobotsRule[] | undefined, tool: ToolSpec | undefined): boolean {
  try {
    return tool !== undefined && isDisallowed(rules, buildToolRequestUrl(tool));
  } catch {
    return false;
  }
}

export const isRobotsError = (error = ''): boolean => error.includes('robots.txt');

function wereRulesRead({ published }: SiteBlueprint): boolean {
  return published !== undefined && Date.parse(published.robotsReadAt) > 0;
}

export async function urlCheckFor(
  stored: SiteBlueprint,
  toolName: string,
  store: BlueprintStore,
  readRules?: (siteId: string) => Promise<SiteBlueprint>,
): Promise<{ site: SiteBlueprint; checkUrl?: UrlCheck }> {
  const { respectRobots } = await store.getSettings();
  const site = respectRobots && readRules && !wereRulesRead(stored) ? await readRules(stored.id) : stored;
  const rules = await respectedRules(store, site);
  const tool = site.tools.find(({ name }) => name === toolName);
  const checkUrl = rules && !isDisallowedByDefault(site.published?.rules, tool) ? robotsCheck(site.origin, rules) : undefined;
  return { site, checkUrl };
}

export function respectingRobots(
  executeToolFn: McpToolExecutor,
  store: BlueprintStore,
  readRules?: (siteId: string) => Promise<SiteBlueprint>,
): McpToolExecutor {
  return async (stored, toolName, params, options) => {
    const { site, checkUrl } = await urlCheckFor(stored, toolName, store, readRules);
    return executeToolFn(site, toolName, params, { ...options, checkUrl });
  };
}
