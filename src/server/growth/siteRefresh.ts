import { findApiTool } from '../../shared/capturedApis.js';
import type { CapturedApiEndpoint, SiteBlueprint, ToolSpec } from '../../shared/types.js';
import { headersForSameHost } from '../discovery/fetcher.js';
import { addPublished, type PublishedFindings } from '../discovery/publishedSources.js';
import { keepChanges } from '../store/blueprintStore.js';
import type { PageLink } from './linkPatterns.js';
import { withFreeNames } from './siteGrower.js';
import { addLinks, createTree } from './treeBuilder.js';

export interface FreshReading {
  found: SiteBlueprint;
  links: PageLink[];
  findings?: PublishedFindings;
}

export type RefreshReport = Record<string, string[]>;

const namesOf = (tools: ToolSpec[]) => tools.map(({ name }) => name);

const keyOf = ({ method, url, graphqlOperationName }: CapturedApiEndpoint) =>
  `${method} ${url} ${graphqlOperationName}`;

export function refreshSite(
  site: SiteBlueprint,
  { found, links, findings }: FreshReading,
): { site: SiteBlueprint; report: RefreshReport } {
  const fresh = withFreeNames(found.tools, site.tools.filter(({ branchId }) => branchId));
  const findAgain = (tool: ToolSpec) => fresh.find(({ name }) => name === tool.name);
  const added = fresh.filter(({ name }) => !namesOf(site.tools).includes(name));
  const tools = [
    ...site.tools.map((tool) => {
      const again = findAgain(tool);
      return again ? { ...again, cacheTtlSeconds: tool.cacheTtlSeconds } : tool;
    }),
    ...added,
  ];
  const root = site.tree?.find(({ parentId }) => !parentId);
  const keptApis = (site.capturedApis ?? []).filter((api) => api.source || findApiTool(site, api));
  const keptKeys = new Set(keptApis.map(keyOf));
  const freshApis = (found.capturedApis ?? []).filter((api) => !api.source && !keptKeys.has(keyOf(api)));
  const refreshed: SiteBlueprint = {
    ...site,
    ...found,
    slug: site.slug,
    name: site.name,
    description: site.description,
    headers: headersForSameHost(site.url, found.url, site.headers),
    published: site.published,
    lastError: undefined,
    tools: keepChanges(tools, site.tools),
    tree: root ? addLinks(site.tree!, root.id, links) : createTree(found.url, links),
    capturedApis: [...keptApis, ...freshApis],
  };
  return {
    site: findings ? addPublished(refreshed, findings, found.updatedAt) : refreshed,
    report: {
      replaced: namesOf(site.tools.filter(findAgain)),
      added: namesOf(added),
      'not found again, kept': namesOf(site.tools.filter((tool) => !tool.branchId && !findAgain(tool))),
    },
  };
}
