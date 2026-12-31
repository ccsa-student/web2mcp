import { isSensitiveHeaderName } from './headerNames.js';
import type { SiteBlueprint, SiteBranch, ToolSpec } from './types.js';

export const TREE_LIMITS = {
  depth: 3,
  branches: 60,
  explored: 25,
  agentPerHour: 10,
  sitemapBranches: 20,
  sitemapFill: 45,
};

export function findBranch(tree: SiteBranch[], idPatternOrUrl: string): SiteBranch | undefined {
  return tree.find((branch) => branch.id === idPatternOrUrl || branch.pattern === idPatternOrUrl);
}

export function pageUrlOf(site: SiteBlueprint, tool: ToolSpec): string {
  const branch = site.tree?.find(({ id }) => id === tool.branchId);
  return branch ? (branch.landedUrl ?? branch.samples[0]) : site.url;
}

function branchFinder({ tree }: SiteBlueprint): (tool: ToolSpec) => SiteBranch | undefined {
  const branches = new Map(tree?.map((branch) => [branch.id, branch]));
  const root = tree?.find((branch) => !branch.parentId);
  return (tool) => branches.get(tool.branchId ?? '') ?? root;
}

export function liveTools(site: SiteBlueprint): ToolSpec[] {
  const branchOf = branchFinder(site);
  return site.tools.filter((tool) => branchOf(tool)?.enabled !== false);
}

export function branchTools(site: SiteBlueprint, { id }: SiteBranch): ToolSpec[] {
  const branchOf = branchFinder(site);
  return site.tools.filter((tool) => branchOf(tool)?.id === id);
}

export function subtreeIds(tree: SiteBranch[], branchId: string): Set<string> {
  const ids = new Set([branchId]);
  for (const { id, parentId } of tree) {
    if (parentId && ids.has(parentId)) ids.add(id);
  }
  return ids;
}

export function isGrowable({ state }: SiteBranch): boolean {
  return state === 'unexplored' || state === 'failed';
}

export function branchName({ parentId, pattern }: SiteBranch): string {
  return parentId ? pattern : 'Home';
}

export function hasLoginHeader({ headers = {} }: SiteBlueprint): boolean {
  return Object.keys(headers).some(isSensitiveHeaderName);
}
