import { isDisallowed } from '../../shared/robots.js';
import type { RobotsRule, SiteBlueprint } from '../../shared/types.js';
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

export function respectingRobots(executeToolFn: McpToolExecutor, store: BlueprintStore): McpToolExecutor {
  return async (site, toolName, params, options) => {
    const rules = await respectedRules(store, site);
    const tool = site.tools.find(({ name }) => name === toolName);
    const isChosenByUser = tool && isDisallowed(rules, buildToolRequestUrl(tool));
    const checkUrl = rules && !isChosenByUser ? robotsCheck(site.origin, rules) : undefined;
    return executeToolFn(site, toolName, params, { ...options, checkUrl });
  };
}
