import { findApiTool } from '../../shared/capturedApis.js';
import type { CapturedApiEndpoint, SiteBlueprint } from '../../shared/types.js';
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

const keyOf = ({ method, url, graphqlOperationName }: CapturedApiEndpoint) =>
  `${method} ${url} ${graphqlOperationName}`;

export function refreshSite(site: SiteBlueprint, { found, links, findings }: FreshReading): SiteBlueprint {
  const fresh = withFreeNames(found.tools, site.tools.filter(({ branchId }) => branchId));
  const known = new Set(site.tools.map(({ name }) => name));
  const tools = [
    ...site.tools.map((tool) => {
      const again = fresh.find(({ name }) => name === tool.name);
      return again ? { ...again, cacheTtlSeconds: tool.cacheTtlSeconds } : tool;
    }),
    ...fresh.filter(({ name }) => !known.has(name)),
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
  return findings ? addPublished(refreshed, findings, found.updatedAt) : refreshed;
}
