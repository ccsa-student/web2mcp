import type { CapturedApiEndpoint, SiteBlueprint, ToolSpec } from './types.js';

export const APIS_PER_SOURCE = 40;

export function suggestedApis({ capturedApis = [] }: SiteBlueprint): CapturedApiEndpoint[] {
  return capturedApis.filter(({ source }) => source);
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
