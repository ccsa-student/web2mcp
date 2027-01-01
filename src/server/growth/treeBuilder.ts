import { findBranch, subtreeIds, TREE_LIMITS } from '../../shared/siteTree.js';
import type { SiteBlueprint, SiteBranch, ToolSpec } from '../../shared/types.js';
import {
  groupLinks,
  isActionLink,
  isPagerLink,
  isSamePage,
  matchesPattern,
  patternOf,
  type PageLink,
} from './linkPatterns.js';

const SAMPLES = 10;
const CONTENT_KEYS = 50;
const SAME_CONTENT = 0.8;

function newBranch(fields: Omit<SiteBranch, 'id' | 'enabled'>): SiteBranch {
  return { id: `branch_${crypto.randomUUID().slice(0, 8)}`, enabled: true, ...fields };
}

export function resolveBranch(tree: SiteBranch[], idPatternOrUrl: string): SiteBranch | undefined {
  const exact = findBranch(tree, idPatternOrUrl);
  if (exact || !URL.canParse(idPatternOrUrl)) return exact;
  const matches = tree.filter((branch) => matchesPattern(branch.pattern, idPatternOrUrl));
  return (
    matches.find((branch) => !branch.pattern.includes('{slug')) ??
    tree.find(({ landedUrl }) => landedUrl && isSamePage(landedUrl, idPatternOrUrl)) ??
    matches[0]
  );
}

export function addLinks(tree: SiteBranch[], parentId: string, links: PageLink[]): SiteBranch[] {
  const parent = tree.find((branch) => branch.id === parentId);
  if (!parent || parent.depth >= TREE_LIMITS.depth) return [...tree];
  const urls = links
    .filter((link) => !isPagerLink(link) && !resolveBranch(tree, link.url))
    .map((link) => link.url);
  const added = [...groupLinks(urls)]
    .filter(([pattern]) => !tree.some((branch) => branch.pattern === pattern))
    .map(([pattern, grouped]): SiteBranch => {
      const safe = grouped.filter((url) => !isActionLink(url));
      const samples = safe.length > 0 ? safe : grouped;
      return newBranch({
        parentId,
        pattern,
        depth: parent.depth + 1,
        samples: samples.slice(0, SAMPLES),
        linkCount: samples.length,
        state: safe.length > 0 ? 'unexplored' : 'skipped',
      });
    })
    .sort((a, b) => Number(a.state === 'skipped') - Number(b.state === 'skipped'));
  return [...tree, ...added.slice(0, TREE_LIMITS.branches - tree.length)];
}

export function createTree(homeUrl: string, links: PageLink[]): SiteBranch[] {
  const root = newBranch({
    pattern: patternOf(homeUrl),
    depth: 0,
    samples: [homeUrl],
    linkCount: 1,
    state: 'live',
  });
  return addLinks([root], root.id, links);
}

export function addSitemapPages(tree: SiteBranch[], urls: string[]): SiteBranch[] {
  const root = tree.find(({ parentId }) => !parentId)!;
  const sectionOf = (pattern: string) => pattern.split(/[/?]/)[1];
  const isOtherLanguage = (pattern: string) =>
    /^[a-z]{2}([-_][a-z]{2})?$/i.test(sectionOf(pattern)) && sectionOf(pattern) !== sectionOf(root.pattern);
  const ranked = [...groupLinks(urls)].sort(
    ([a, first], [b, second]) =>
      Number(isOtherLanguage(a)) - Number(isOtherLanguage(b)) ||
      second.length - first.length ||
      a.split('/').length - b.split('/').length,
  );
  const grown = [...tree];
  const limit = Math.min(tree.length + TREE_LIMITS.sitemapBranches, TREE_LIMITS.sitemapFill);
  for (const [pattern, grouped] of ranked) {
    if (grown.length >= limit) break;
    const samples = grouped.slice(0, SAMPLES);
    const known =
      tree.some((branch) => branch.pattern === pattern) || samples.every((url) => resolveBranch(tree, url));
    if (known) continue;
    grown.push(
      newBranch({
        parentId: root.id,
        pattern,
        depth: root.depth + 1,
        samples,
        linkCount: grouped.length,
        state: 'unexplored',
      }),
    );
  }
  return grown;
}

export function splitBranch(tree: SiteBranch[], branch: SiteBranch): SiteBranch[] {
  const pages = new Map<string, string>();
  for (const url of branch.samples) {
    const pattern = patternOf(url);
    if (!pages.has(pattern)) pages.set(pattern, url);
  }
  if ([...pages.keys()].some((pattern) => pattern === branch.pattern || pattern.includes('{slug'))) return [];
  return [...pages]
    .filter(([pattern]) => !tree.some((other) => other.pattern === pattern))
    .slice(0, TREE_LIMITS.branches - tree.length)
    .map(([pattern, url]) =>
      newBranch({
        parentId: branch.id,
        pattern,
        depth: branch.depth,
        samples: [url],
        linkCount: 1,
        state: isActionLink(url) ? 'skipped' : 'unexplored',
      }),
    );
}

export function removeBranch(site: SiteBlueprint, branchId: string): SiteBlueprint {
  const tree = site.tree ?? [];
  const removed = subtreeIds(tree, branchId);
  return {
    ...site,
    tree: tree
      .filter((branch) => branch.id === branchId || !removed.has(branch.id))
      .map((branch) => {
        if (branch.id !== branchId) return branch;
        const { id, parentId, pattern, depth, samples, linkCount, enabled } = branch;
        const state = branch.state === 'skipped' ? 'skipped' : 'unexplored';
        return { id, parentId, pattern, depth, samples, linkCount, enabled, state };
      }),
    tools: site.tools.filter((tool) => !tool.branchId || !removed.has(tool.branchId)),
  };
}

export function contentKeys(tool: ToolSpec, data: unknown): string[] {
  const field =
    tool.fields.find((candidate) => candidate.valueType === 'url') ??
    tool.fields.find((candidate) => candidate.required);
  if (tool.kind !== 'collection' || !field || !Array.isArray(data)) return [];
  return (data as Record<string, unknown>[])
    .map((item) => String(item[field.name] ?? ''))
    .filter(Boolean)
    .slice(0, CONTENT_KEYS);
}

export function isSameContent(a: string[], b: string[]): boolean {
  const first = new Set(a);
  const second = new Set(b);
  const shared = [...first].filter((key) => second.has(key)).length;
  return shared > 0 && shared >= SAME_CONTENT * Math.max(first.size, second.size);
}
