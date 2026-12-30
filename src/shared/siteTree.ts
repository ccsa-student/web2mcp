import type { SiteBlueprint, SiteBranch, ToolSpec } from './types.js';

export const TREE_LIMITS = { depth: 3, branches: 60, explored: 25, agentPerHour: 10 };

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
