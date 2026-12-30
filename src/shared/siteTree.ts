import type { SiteBlueprint, SiteBranch, ToolSpec } from './types.js';

export const TREE_LIMITS = { depth: 3, branches: 60, explored: 25, agentPerHour: 10 };

export function findBranch(tree: SiteBranch[], idPatternOrUrl: string): SiteBranch | undefined {
  return tree.find((branch) => branch.id === idPatternOrUrl || branch.pattern === idPatternOrUrl);
}

export function pageUrlOf(site: SiteBlueprint, tool: ToolSpec): string {
  const branch = site.tree?.find(({ id }) => id === tool.branchId);
  return branch ? (branch.landedUrl ?? branch.samples[0]) : site.url;
}

export function liveTools(site: SiteBlueprint): ToolSpec[] {
  const branches = new Map(site.tree?.map((branch) => [branch.id, branch]));
  const root = site.tree?.find((branch) => !branch.parentId);
  return site.tools.filter((tool) => (branches.get(tool.branchId ?? '') ?? root)?.enabled !== false);
}
