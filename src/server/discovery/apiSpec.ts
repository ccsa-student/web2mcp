import { unescape } from 'node:querystring';
import type { CapturedApiEndpoint, ToolParam } from '../../shared/types.js';
import { isActionLink } from '../growth/linkPatterns.js';
import { PREFERRED_COLLECTION_KEYS, toSnakeCaseIdentifier } from './apiPromoter.js';
import { assertSafeUrl } from './fetcher.js';

type Node = Record<string, unknown>;
type Resolve = (value: unknown) => Node | undefined;

const LIMITS = { apis: 40, params: 20, references: 10, enumValues: 10, text: 200, schemaDepth: 3 };
const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];
const PLACEHOLDER = /\{([^{}]+)\}/g;

const isNode = (value: unknown): value is Node =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const valuesOf = (value: unknown): unknown[] => (isNode(value) ? Object.values(value) : []);

function textOf(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, LIMITS.text) : '';
}

function createResolver(doc: Node): Resolve {
  return (value) => {
    let current = value;
    for (let hop = 0; hop <= LIMITS.references; hop++) {
      if (!isNode(current)) return undefined;
      if (typeof current.$ref !== 'string') return current;
      if (!current.$ref.startsWith('#/')) return undefined;
      current = current.$ref
        .slice(2)
        .split('/')
        .map((part) => unescape(part).replaceAll('~1', '/').replaceAll('~0', '~'))
        .reduce<unknown>((parent, part) => (parent as Node | undefined)?.[part], doc);
    }
    return undefined;
  };
}

function typeOf(schema: Node): unknown {
  const type = Array.isArray(schema.type) ? schema.type.find((name) => name !== 'null') : schema.type;
  return type ?? (schema.properties || schema.allOf ? 'object' : schema.items ? 'array' : undefined);
}

function schemaOf(value: unknown, resolve: Resolve): Node | undefined {
  const schema = resolve(value);
  if (!schema || typeOf(schema)) return schema;
  const options = listOf(schema.anyOf ?? schema.oneOf).map(resolve);
  return options.find((option) => option && typeOf(option) !== 'null') ?? schema;
}

function propertiesOf(schema: Node, resolve: Resolve, depth = 0): [string, unknown][] {
  if (depth > LIMITS.schemaDepth) return [];
  const inherited = listOf(schema.allOf).flatMap((part) => propertiesOf(resolve(part) ?? {}, resolve, depth + 1));
  return [...inherited, ...(isNode(schema.properties) ? Object.entries(schema.properties) : [])];
}

function objectLists(schema: Node, resolve: Resolve, seen: Set<Node>, depth = 0): string[] {
  if (seen.has(schema) || depth > LIMITS.schemaDepth) return [];
  seen.add(schema);
  return propertiesOf(schema, resolve).flatMap(([name, value]) => {
    const property = schemaOf(value, resolve);
    if (!property) return [];
    if (typeOf(property) === 'object') return objectLists(property, resolve, seen, depth + 1);
    const items = typeOf(property) === 'array' && schemaOf(property.items, resolve);
    return items && typeOf(items) === 'object' ? [name] : [];
  });
}

function itemsPathOf(schema: Node | undefined, path: string, resolve: Resolve): '$' | undefined {
  const isItem = path.endsWith('}');
  const type = schema && typeOf(schema);
  if (type === 'array') return '$';
  if (type !== 'object') return isItem ? '$' : undefined;
  const lists = objectLists(schema!, resolve, new Set());
  return lists.length === 0 || (isItem && !lists.some((name) => PREFERRED_COLLECTION_KEYS.has(name.toLowerCase())))
    ? '$'
    : undefined;
}

function exampleOf(param: Node, schema: Node, type: ToolParam['type'], resolve: Resolve): ToolParam['defaultValue'] {
  const example = [
    param.example,
    param['x-example'],
    ...valuesOf(param.examples).map((entry) => resolve(entry)?.value),
    schema.example,
    schema.examples,
    schema.default,
    schema.enum,
  ]
    .flat()
    .find((value) => ['string', 'number', 'boolean'].includes(typeof value) && value !== '');
  if (example === undefined) return undefined;
  if (type === 'string') return String(example);
  if (type === 'boolean') return String(example) === 'true';
  return Number.isFinite(Number(example)) ? Number(example) : undefined;
}

function readParams(
  declared: Node[],
  path: string,
  resolve: Resolve,
): { params: ToolParam[]; pattern: string } | undefined {
  const placeholders = Array.from(path.matchAll(PLACEHOLDER), ([, name]) => name);
  const params: ToolParam[] = [];
  for (const param of declared) {
    const { name, in: place } = param;
    const isPath = place === 'path';
    const required = isPath || param.required === true;
    const schema = schemaOf(param.schema ?? param, resolve) ?? {};
    const isUsable = (isPath || place === 'query') && typeOf(schema) !== 'object' && !param.content;
    if (typeof name !== 'string' || (isPath && !placeholders.includes(name))) continue;
    if (!isUsable && required) return undefined;
    if (!isUsable) continue;

    const wanted = typeOf(schema);
    const type = wanted === 'integer' || wanted === 'number' ? 'number' : wanted === 'boolean' ? 'boolean' : 'string';
    const values = listOf(schema.enum).slice(0, LIMITS.enumValues).join(', ');
    const defaultValue = required ? exampleOf(param, schema, type, resolve) : undefined;
    params.push({
      name,
      type,
      description: `${textOf(param.description).replace(/\.$/, '') || `API parameter "${name}"`}${values && `. One of: ${values}`}`,
      required,
      ...(defaultValue === undefined ? {} : { defaultValue }),
      in: isPath ? 'path' : 'query',
      ...(isPath ? {} : { queryParamName: name }),
    });
  }
  const isDeclared = (placeholder: string) => params.some((param) => param.in === 'path' && param.name === placeholder);
  if (!placeholders.every(isDeclared)) return undefined;

  params.sort((a, b) => Number(b.required) - Number(a.required));
  const kept = params.slice(0, Math.max(LIMITS.params, params.filter(({ required }) => required).length));
  const taken = new Set<string>();
  const placeholderNames = new Map<string, string>();
  const renamed = kept.map((param) => {
    const base = toSnakeCaseIdentifier(param.name);
    let name = base;
    for (let count = 2; taken.has(name); count++) name = `${base}_${count}`;
    taken.add(name);
    if (param.in === 'path') placeholderNames.set(param.name, name);
    return { ...param, name };
  });
  return {
    params: renamed,
    pattern: path.replace(PLACEHOLDER, (_, name: string) => `{${placeholderNames.get(name)}}`),
  };
}

function serversOf(doc: Node, levels: Node[], specUrl: string): string[] {
  if (doc.swagger) {
    const { protocol, host } = new URL(specUrl);
    const schemes = listOf(doc.schemes);
    const scheme = schemes.includes('https') ? 'https' : (schemes[0] ?? protocol.slice(0, -1));
    return [`${scheme}://${doc.host ?? host}${doc.basePath ?? ''}`];
  }
  const servers = levels.map((level) => listOf(level.servers).filter(isNode)).find(({ length }) => length > 0);
  return (servers ?? [{ url: '/' }]).map(({ url, variables }) =>
    String(url).replace(PLACEHOLDER, (_, name: string) => {
      const variable = isNode(variables) ? variables[name] : undefined;
      return isNode(variable) ? String(variable.default ?? '') : '';
    }),
  );
}

function baseAddressOf(doc: Node, levels: Node[], specUrl: string, origin: string): string | undefined {
  const bases = serversOf(doc, levels, specUrl).flatMap((server) => {
    if (!URL.canParse(server, specUrl)) return [];
    const { host, origin: serverOrigin, pathname } = new URL(server, specUrl);
    const path = pathname.replace(/\/+$/, '');
    if (host === new URL(origin).host) return [origin + path];
    try {
      assertSafeUrl(serverOrigin);
      return [serverOrigin + path];
    } catch {
      return [];
    }
  });
  return bases.find((base) => new URL(base).origin === origin) ?? bases[0];
}

function answerOf(operation: Node, doc: Node, resolve: Resolve): { schema?: Node } | undefined {
  const responses = isNode(operation.responses) ? operation.responses : {};
  const status = Object.keys(responses).find((code) => /^2(\d\d|XX)$/i.test(code));
  const response = resolve(status && responses[status]) ?? {};
  const types = doc.swagger ? listOf(operation.produces ?? doc.produces) : Object.keys(response.content ?? {});
  const type = types.find((name) => /[/+]json\b|^(\*|application)\/\*/i.test(String(name)));
  if (types.length > 0 && type === undefined) return undefined;
  const content = isNode(response.content) ? resolve(response.content[String(type)]) : response;
  return { schema: schemaOf(content?.schema, resolve) };
}

function readOperation(
  doc: Node,
  path: string,
  item: Node,
  operation: Node,
  specUrl: string,
  origin: string,
  resolve: Resolve,
): CapturedApiEndpoint | undefined {
  const base = baseAddressOf(doc, [operation, item, doc], specUrl, origin);
  const answer = answerOf(operation, doc, resolve);
  const needsBody = resolve(operation.requestBody)?.required === true;
  if (!base || !answer || needsBody || operation.deprecated === true || !path.startsWith('/')) return undefined;

  const declared = new Map<string, Node>();
  for (const value of [...listOf(item.parameters), ...listOf(operation.parameters)]) {
    const param = resolve(value);
    if (param) declared.set(`${param.in} ${param.name}`, param);
  }
  const read = readParams([...declared.values()], path, resolve);
  if (!read) return undefined;

  const filled = base + path.replace(PLACEHOLDER, '1');
  if (/[{}#]/.test(filled) || !URL.canParse(filled) || isActionLink(filled)) return undefined;

  const { params, pattern } = read;
  const queryParams = params.flatMap(({ queryParamName }) => queryParamName ?? []);
  const itemsJsonPath = itemsPathOf(answer.schema, path, resolve);
  const description = textOf(operation.summary) || textOf(operation.description);
  return {
    url: base + pattern,
    method: 'GET',
    statusCode: 0,
    contentType: 'application/json',
    source: 'published',
    params,
    ...(description ? { description } : {}),
    ...(itemsJsonPath ? { itemsJsonPath } : {}),
    ...(queryParams.length > 0 ? { queryParams } : {}),
  };
}

export function parseApiSpec(
  doc: unknown,
  specUrl: string,
  origin: string,
): { apis: CapturedApiEndpoint[]; unused: number } | undefined {
  if (!isNode(doc) || !isNode(doc.paths)) return undefined;
  if (doc.swagger !== '2.0' && !String(doc.openapi).startsWith('3.')) return undefined;

  const resolve = createResolver(doc);
  const apis: CapturedApiEndpoint[] = [];
  let operations = 0;
  for (const [path, value] of Object.entries(doc.paths)) {
    const item = resolve(value) ?? {};
    operations += METHODS.filter((method) => isNode(item[method])).length;
    const api = isNode(item.get) && readOperation(doc, path, item, item.get, specUrl, origin, resolve);
    if (api) apis.push(api);
  }
  const requiredCount = ({ params = [] }: CapturedApiEndpoint) => params.filter(({ required }) => required).length;
  const simplest = apis.sort((a, b) => requiredCount(a) - requiredCount(b)).slice(0, LIMITS.apis);
  return { apis: simplest, unused: operations - simplest.length };
}
