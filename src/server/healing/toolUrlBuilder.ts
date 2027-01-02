import type { ToolParam, ToolSpec } from '../../shared/types.js';
import { UnsafeUrlError } from '../discovery/fetcher.js';

export const PAGINATION_AND_SORT_PARAMS = new Set([
  'limit',
  'offset',
  'page',
  'per_page',
  'perPage',
  'maxPages',
  'cursor',
  'sort',
  'order',
]);

export interface BuiltRequestBody {
  body?: string;
  contentType?: string;
  parsedBody?: Record<string, unknown>;
}

function deepClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function setNestedProperty(
  target: Record<string, unknown>,
  pathExpr: string,
  value: unknown,
): void {
  const parts = pathExpr.split('.').filter(Boolean);
  if (parts.length === 0) return;
  let current: Record<string, unknown> = target;
  for (let i = 0; i < parts.length - 1; i++) {
    const key = parts[i];
    const next = current[key];
    if (isPlainRecord(next)) {
      current = next;
    } else {
      const created: Record<string, unknown> = {};
      current[key] = created;
      current = created;
    }
  }
  current[parts[parts.length - 1]] = value;
}

export function defaultParamsOf({ params }: ToolSpec, except?: ToolParam): Record<string, unknown> | undefined {
  const others = params.filter((param) => param !== except);
  if (others.some((param) => param.required && param.defaultValue === undefined)) return undefined;
  return Object.fromEntries(others.flatMap(({ name, defaultValue }) => (defaultValue === undefined ? [] : [[name, defaultValue]])));
}

export const MOST_PAGES = 5;

function askedPages(raw: unknown): number {
  const num =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && raw.trim() !== ''
        ? Number(raw)
        : 1;
  if (!Number.isFinite(num)) return 1;
  return Math.max(1, Math.floor(num));
}

export function clampMaxPages(raw: unknown): number {
  return Math.min(MOST_PAGES, askedPages(raw));
}

export function asksBeyondLimit(raw: unknown): boolean {
  return askedPages(raw) > MOST_PAGES;
}

function hasOtherValues(tool: ToolSpec, params: Record<string, unknown>): boolean {
  return Object.entries(params).some(([name, value]) => {
    const { defaultValue } = tool.params.find((param) => param.name === name) ?? {};
    return value !== undefined && value !== null && String(value) !== String(defaultValue ?? '');
  });
}

export function isPatternTool({ branchId, sourceMode, params }: ToolSpec): boolean {
  return Boolean(branchId) || (sourceMode === 'json_api' && params.some(({ required }) => required));
}

export function hasCustomUrlOverride(
  tool: ToolSpec,
  params: Record<string, unknown>,
): boolean {
  if (isPatternTool(tool) && hasOtherValues(tool, params)) return true;
  return tool.params.some((param) => {
    if (param.in !== 'url') return false;
    const raw = params[param.name];
    if (typeof raw !== 'string' || raw.trim() === '') return false;
    return raw.trim() !== tool.urlTemplate.trim();
  });
}

export function hasActiveSearchFilter(
  tool: ToolSpec,
  params: Record<string, unknown>,
): boolean {
  if (tool.kind !== 'search' && tool.sourceMode !== 'json_api') return false;
  const directQuery = params.query ?? params.q ?? params.search;
  if (typeof directQuery === 'string' && directQuery.trim().length > 0) {
    return true;
  }
  for (const param of tool.params) {
    if (
      param.in !== 'query' &&
      param.in !== 'filter' &&
      param.in !== 'body' &&
      param.in !== 'variable'
    ) {
      continue;
    }
    if (PAGINATION_AND_SORT_PARAMS.has(param.name)) continue;
    const val = params[param.name];
    if (typeof val === 'string' && val.trim().length > 0) {
      return true;
    }
    if (
      tool.sourceMode === 'json_api' &&
      (typeof val === 'number' || typeof val === 'boolean')
    ) {
      return true;
    }
  }
  if (tool.sourceMode === 'json_api') {
    for (const [key, val] of Object.entries(params)) {
      if (PAGINATION_AND_SORT_PARAMS.has(key)) continue;
      if (key === 'url') continue;
      if (typeof val === 'string' && val.trim().length > 0) {
        return true;
      }
      if (typeof val === 'number' && Number.isFinite(val)) {
        return true;
      }
      if (typeof val === 'boolean') {
        return true;
      }
    }
  }
  return false;
}

export function buildToolRequestUrl(
  tool: Pick<ToolSpec, 'urlTemplate' | 'params'>,
  params: Record<string, unknown> = {},
): string {
  const urlParam = tool.params.find((p) => p.in === 'url');
  if (urlParam && typeof params[urlParam.name] === 'string' && params[urlParam.name]) {
    return String(params[urlParam.name]);
  }

  let template = tool.urlTemplate;
  for (const param of tool.params) {
    if (param.in === 'path') {
      const val = params[param.name] ?? param.defaultValue;
      if (val === '') throw new UnsafeUrlError(`"${param.name}" must not be empty`);
      if (val !== undefined && val !== null) {
        template = template.replace(
          new RegExp(`\\{${param.name}\\}`, 'g'),
          encodeURIComponent(String(val)),
        );
      }
    }
  }

  if (template.split(/[?#]/)[0].split('/').some((segment) => segment === '.' || segment === '..')) {
    throw new UnsafeUrlError('A value must stay inside the address of its tool');
  }

  let parsed: URL;
  try {
    parsed = new URL(template);
  } catch {
    return template;
  }

  for (const param of tool.params) {
    if (param.in === 'query') {
      const val = params[param.name] ?? param.defaultValue;
      if (val !== undefined && val !== null && String(val).trim() !== '') {
        parsed.searchParams.set(param.queryParamName || param.name, String(val));
      }
    }
  }

  return parsed.toString();
}

export function hasFilledAddress({ urlTemplate }: ToolSpec, targetUrl: string): boolean {
  const addressOf = (address: string) => (URL.canParse(address) ? new URL(address).href : address);
  return addressOf(targetUrl) !== addressOf(urlTemplate);
}

type BodyTool = Pick<ToolSpec, 'method' | 'isGraphql' | 'requestBodyTemplate' | 'params' | 'jsonPagination'>;

export function isPostOrGraphqlTool(tool: Pick<ToolSpec, 'method' | 'isGraphql'>): boolean {
  return tool.method === 'POST' || Boolean(tool.isGraphql);
}

export function buildToolRequestBody(
  tool: BodyTool,
  params: Record<string, unknown> = {},
): BuiltRequestBody {
  if (!isPostOrGraphqlTool(tool) && !tool.requestBodyTemplate) {
    return {};
  }

  const baseBody: Record<string, unknown> = isPlainRecord(tool.requestBodyTemplate)
    ? deepClone(tool.requestBodyTemplate)
    : {};

  const isGraphql =
    Boolean(tool.isGraphql) ||
    (typeof baseBody.query === 'string' && baseBody.query.trim().length > 0);

  if (isGraphql) {
    const variables: Record<string, unknown> = isPlainRecord(baseBody.variables)
      ? deepClone(baseBody.variables)
      : {};
    const mappedKeys = new Set<string>();

    for (const param of tool.params) {
      const val = params[param.name] !== undefined ? params[param.name] : param.defaultValue;
      if (val === undefined || val === null || val === '') continue;
      if (param.in === 'variable') {
        const targetKey = param.queryParamName || param.name;
        variables[targetKey] = val;
        mappedKeys.add(param.name);
        mappedKeys.add(targetKey);
      } else if (param.in === 'body') {
        const targetKey = param.queryParamName || param.name;
        setNestedProperty(baseBody, targetKey, val);
        mappedKeys.add(param.name);
      }
    }

    if (tool.jsonPagination) {
      const pagKey = tool.jsonPagination.paramName;
      if (params[pagKey] !== undefined && params[pagKey] !== null && params[pagKey] !== '') {
        variables[pagKey] = params[pagKey];
        mappedKeys.add(pagKey);
      }
    }

    for (const [key, val] of Object.entries(params)) {
      if (mappedKeys.has(key)) continue;
      if (key === 'maxPages' || key === 'url') continue;
      if (val === undefined || val === null || val === '') continue;
      const declaredParam = tool.params.find((p) => p.name === key);
      if (declaredParam && declaredParam.in && declaredParam.in !== 'variable') {
        continue;
      }
      if (key in variables || !declaredParam) {
        variables[key] = val;
      }
    }

    baseBody.variables = variables;
    return {
      body: JSON.stringify(baseBody),
      contentType: 'application/json',
      parsedBody: baseBody,
    };
  }

  const mappedBodyKeys = new Set<string>();
  for (const param of tool.params) {
    if (param.in !== 'body' && param.in !== 'variable') continue;
    const val = params[param.name] !== undefined ? params[param.name] : param.defaultValue;
    if (val === undefined || val === null || val === '') continue;
    const targetKey = param.queryParamName || param.name;
    setNestedProperty(baseBody, targetKey, val);
    mappedBodyKeys.add(param.name);
    mappedBodyKeys.add(targetKey);
  }

  if (tool.jsonPagination) {
    const pagKey = tool.jsonPagination.paramName;
    if (
      !mappedBodyKeys.has(pagKey) &&
      params[pagKey] !== undefined &&
      params[pagKey] !== null &&
      params[pagKey] !== ''
    ) {
      setNestedProperty(baseBody, pagKey, params[pagKey]);
    }
  }

  return {
    body: JSON.stringify(baseBody),
    contentType: 'application/json',
    parsedBody: baseBody,
  };
}

export function buildJsonRequestHeaders(
  blueprintHeaders?: Record<string, string>,
  overrideHeaders?: Record<string, string>,
  contentType?: string,
): Record<string, string> {
  const merged: Record<string, string> = {
    ...(blueprintHeaders ?? {}),
    ...(overrideHeaders ?? {}),
  };
  const hasAccept = Object.keys(merged).some((k) => k.toLowerCase() === 'accept');
  if (!hasAccept) {
    merged.accept = 'application/json';
  }
  if (contentType) {
    const hasContentType = Object.keys(merged).some((k) => k.toLowerCase() === 'content-type');
    if (!hasContentType) {
      merged['content-type'] = contentType;
    }
  }
  return merged;
}
