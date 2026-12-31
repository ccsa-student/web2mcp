import type { CapturedApiEndpoint, SiteBlueprint, ToolSpec } from './types.js';

export const APIS_PER_SOURCE = 40;
export const HOST_NAME = /^[a-z\d.-]+(:\d{1,5})?$/;

export function suggestedApis({ capturedApis = [] }: SiteBlueprint): CapturedApiEndpoint[] {
  return capturedApis.filter(({ source, dismissed }) => source && !dismissed);
}

export function isSameAddress(api: CapturedApiEndpoint, other: CapturedApiEndpoint): boolean {
  const [[path, query], [otherPath, otherQuery]] = [api, other].map(({ url }) => url.split('?'));
  const sent = new URLSearchParams(otherQuery);
  const isSent = ([name, value]: [string, string]) => sent.get(name) === value;
  return api.method === other.method && path === otherPath && [...new URLSearchParams(query)].every(isSent);
}

function queryOf(body = ''): unknown {
  try {
    return JSON.parse(body).query;
  } catch {
    return undefined;
  }
}

export function findApiTool(
  { tools }: Pick<SiteBlueprint, 'tools'>,
  { url, method, isGraphql, graphqlOperationName, requestBody }: CapturedApiEndpoint,
): ToolSpec | undefined {
  const query = isGraphql ? queryOf(requestBody) : undefined;
  return tools.find((tool) => {
    if (tool.sourceMode !== 'json_api' || tool.urlTemplate !== url) return false;
    if (!isGraphql) return tool.method.toUpperCase() === method.toUpperCase();
    const { operationName: operation, query: toolQuery } = tool.requestBodyTemplate ?? {};
    const isSameOperation =
      !graphqlOperationName || typeof operation !== 'string' || !operation || operation === graphqlOperationName;
    const isSameQuery = typeof query !== 'string' || typeof toolQuery !== 'string' || toolQuery === query;
    return Boolean(tool.isGraphql) && isSameOperation && isSameQuery;
  });
}
