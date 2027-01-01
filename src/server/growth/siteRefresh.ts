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
  const unknown = fresh.filter(({ name }) => !namesOf(site.tools).includes(name));
  const isRemoved = ({ name }: ToolSpec) => site.removedTools?.includes(name);
  const added = unknown.filter((tool) => !isRemoved(tool));
  const own = site.tools.filter(({ branchId }) => !branchId);
  const tools = [
    ...site.tools.map((tool) => {
      const again = findAgain(tool);
      return again && !tool.editedByUser ? { ...again, cacheTtlSeconds: tool.cacheTtlSeconds } : tool;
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
      replaced: namesOf(own.filter((tool) => !tool.editedByUser && findAgain(tool))),
      added: namesOf(added),
      'kept as you left them': namesOf(own.filter((tool) => tool.editedByUser)),
      'not found again, kept': namesOf(own.filter((tool) => !tool.editedByUser && !findAgain(tool))),
      'left out, as you renamed or deleted them': namesOf(unknown.filter(isRemoved)),
    },
  };
}
