import type { CapturedApiEndpoint, SiteBlueprint, ToolSpec } from './types.js';

export const APIS_PER_SOURCE = 40;

export function suggestedApis({ capturedApis = [] }: SiteBlueprint): CapturedApiEndpoint[] {
  return capturedApis.filter(({ source }) => source);
}

export function findApiTool(
  { tools }: Pick<SiteBlueprint, 'tools'>,
  { url, method, isGraphql, graphqlOperationName }: CapturedApiEndpoint,
): ToolSpec | undefined {
  return tools.find((tool) => {
    if (tool.sourceMode !== 'json_api' || tool.urlTemplate !== url) return false;
    if (!isGraphql) return tool.method.toUpperCase() === method.toUpperCase();
    const operation = tool.requestBodyTemplate?.operationName;
    const isSameOperation =
      !graphqlOperationName || typeof operation !== 'string' || !operation || operation === graphqlOperationName;
    return Boolean(tool.isGraphql) && isSameOperation;
  });
}
