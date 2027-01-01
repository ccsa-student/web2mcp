import { unescape } from 'node:querystring';
import { APIS_PER_SOURCE } from '../../shared/capturedApis.js';
import type { CapturedApiEndpoint, ToolParam } from '../../shared/types.js';
import { hasWriteWord } from '../growth/actionWords.js';
import { buildToolRequestUrl } from '../healing/toolUrlBuilder.js';
import { isActionKey, isPlainRead, isWriteLike, isWriteParam, startsWithWriteVerb } from './apiPatterns.js';
import { PREFERRED_COLLECTION_KEYS, toSnakeCaseIdentifier } from './apiPromoter.js';
import { assertSafeUrl } from './fetcher.js';

type Node = Record<string, unknown>;
type Resolve = (value: unknown) => Node | undefined;

const LIMITS = {
  readMs: 1_000,
  address: 500,
  servers: 5,
  params: 20,
  declaredParams: 100,
  paramName: 100,
  paramText: 300,
  references: 10,
  referenceLength: 1_000,
  listItems: 100,
  checkedValues: 1_000,
  enumValues: 10,
  enumText: 50,
  rawText: 2_000,
  text: 200,
  schemaDepth: 4,
};
const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];
const PLACEHOLDER = /\{([^{}]+)\}/g;

const isNode = (value: unknown): value is Node =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value.slice(0, LIMITS.listItems) : []);
const valuesOf = (value: unknown): unknown[] => (isNode(value) ? listOf(Object.values(value)) : []);
const isPlain = (value: unknown) => ['string', 'number', 'boolean'].includes(typeof value);
const plainText = (value: unknown, length: number) => (isPlain(value) ? String(value).slice(0, length) : '');

function textOf(value: unknown): string {
  return typeof value === 'string' ? value.slice(0, LIMITS.rawText).replace(/\s+/g, ' ').trim().slice(0, LIMITS.text) : '';
}

function createResolver(doc: Node, isLate: () => boolean): Resolve {
  return (value) => {
    if (isLate()) return undefined;
    let current = value;
    for (let hop = 0; hop <= LIMITS.references; hop++) {
      if (!isNode(current)) return undefined;
      if (typeof current.$ref !== 'string') return current;
      if (!current.$ref.startsWith('#/') || current.$ref.length > LIMITS.referenceLength) return undefined;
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

function objectLists(schema: Node, resolve: Resolve, seen: Set<Node>, depth = 0): string[] {
  if (seen.has(schema) || depth > LIMITS.schemaDepth) return [];
  seen.add(schema);
  const inherited = listOf(schema.allOf).flatMap((part) => objectLists(resolve(part) ?? {}, resolve, seen, depth + 1));
  const own = Object.entries(isNode(schema.properties) ? schema.properties : {}).flatMap(([name, value]) => {
    const property = schemaOf(value, resolve);
    if (!property) return [];
    if (typeOf(property) === 'object') return objectLists(property, resolve, seen, depth + 1);
    const items = typeOf(property) === 'array' && schemaOf(property.items, resolve);
    return items && typeOf(items) === 'object' ? [name] : [];
  });
  return [...inherited, ...own];
}

function itemsPathOf(schema: Node | undefined, isItem: boolean, resolve: Resolve, isLate: () => boolean): '$' | undefined {
  const type = schema && !isLate() ? typeOf(schema) : undefined;
  if (type === 'array') return '$';
  if (type !== 'object') return isItem ? '$' : undefined;
  const lists = objectLists(schema!, resolve, new Set());
  if (isLate()) return isItem ? '$' : undefined;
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
    ...listOf(schema.examples),
    schema.default,
    ...listOf(schema.enum),
  ]
    .find((value) => isPlain(value) && value !== '' && String(value).length <= LIMITS.text);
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
    if (typeof name !== 'string' || (isPath && !placeholders.includes(name))) continue;
    const isSent = isPath || place === 'query';
    const isUsable =
      isSent &&
      typeOf(schema) !== 'object' &&
      !param.content &&
      name.length <= LIMITS.paramName;
    const wanted = typeOf(schema);
    const listed = [[schema.const], schema.enum, resolve(schema.items)?.enum].filter(Array.isArray).flat();
    const choices = listed
      .slice(0, LIMITS.checkedValues)
      .filter(isPlain)
      .map((choice) => plainText(choice, LIMITS.text));
    const isAction = isSent && isActionKey(name);
    if (isAction && choices.some(hasWriteWord)) return undefined;
    const isFree = choices.length === 0 || listed.length > LIMITS.checkedValues;
    const isRisky =
      (isAction && isFree && !['integer', 'number', 'boolean'].includes(String(wanted))) ||
      ['', ...choices].some((choice) => isWriteParam(isPath ? '' : name, choice));
    if (!isUsable || isRisky) {
      if (required) return undefined;
      continue;
    }

    const type = wanted === 'integer' || wanted === 'number' ? 'number' : wanted === 'boolean' ? 'boolean' : 'string';
    const values = listOf(schema.enum)
      .slice(0, LIMITS.enumValues)
      .map((value) => plainText(value, LIMITS.enumText))
      .join(', ');
    const text = textOf(param.description).replace(/\.$/, '') || `API parameter "${name}"`;
    const defaultValue = required ? exampleOf(param, schema, type, resolve) : undefined;
    params.push({
      name,
      type,
      description: `${text}${values && `. One of: ${values}`}`.slice(0, LIMITS.paramText),
      required,
      ...(defaultValue === undefined ? {} : { defaultValue }),
      in: isPath ? 'path' : 'query',
      ...(isPath ? {} : { queryParamName: name }),
    });
  }
  const isDeclared = (placeholder: string) => params.some((param) => param.in === 'path' && param.name === placeholder);
  if (!placeholders.every(isDeclared) || params.filter(({ required }) => required).length > LIMITS.params) {
    return undefined;
  }

  params.sort((a, b) => Number(b.required) - Number(a.required));
  const kept = params.slice(0, LIMITS.params);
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

function serversOf(doc: Node, level: Node, specUrl: string): string[] {
  if (doc.swagger) {
    const { protocol, host } = new URL(specUrl);
    const schemes = listOf(doc.schemes);
    const scheme = schemes.includes('https') ? 'https' : (schemes[0] ?? protocol.slice(0, -1));
    return [`${scheme}://${doc.host ?? host}${doc.basePath ?? ''}`];
  }
  const servers = listOf(level.servers).filter(isNode).slice(0, LIMITS.servers);
  return (servers.length > 0 ? servers : [{ url: '/' } as Node]).map(({ url, variables }) =>
    plainText(url, LIMITS.address).replace(PLACEHOLDER, (_, name: string) => {
      const variable = isNode(variables) ? variables[name] : undefined;
      return isNode(variable) ? plainText(variable.default, LIMITS.address) : '';
    }),
  );
}

function baseAddressOf(doc: Node, level: Node, specUrl: string, origin: string): string | undefined {
  const bases = serversOf(doc, level, specUrl).flatMap((server) => {
    if (server.length > LIMITS.address || !URL.canParse(server, specUrl)) return [];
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

interface Reading {
  api: CapturedApiEndpoint;
  schema?: Node;
  isItem: boolean;
  requiredCount: number;
}

function readOperation(
  doc: Node,
  path: string,
  item: Node,
  operation: Node,
  baseOf: (level: Node) => string | undefined,
  resolve: Resolve,
): Reading | undefined {
  if (!path.startsWith('/') || path.length > LIMITS.address) return undefined;
  const base = baseOf([operation, item].find(({ servers }) => listOf(servers).some(isNode)) ?? doc);
  const answer = answerOf(operation, doc, resolve);
  const needsBody = resolve(operation.requestBody)?.required === true;
  if (!base || !answer || needsBody || operation.deprecated === true) return undefined;
  const lists = [item.parameters, operation.parameters];
  if (lists.some((list) => Array.isArray(list) && list.length > LIMITS.declaredParams)) return undefined;

  const declared = new Map<string, Node>();
  for (const value of lists.flatMap(listOf)) {
    const param = resolve(value);
    if (param) declared.set(`${param.in} ${param.name}`, param);
  }
  const read = readParams([...declared.values()], path, resolve);
  if (!read) return undefined;

  const filled = base + path.replace(PLACEHOLDER, '1');
  if (/[{}#]/.test(filled) || !URL.canParse(filled)) return undefined;

  const { params, pattern } = read;
  const operationId = plainText(operation.operationId, LIMITS.text);
  const isRead = isPlainRead(operationId);
  const texts = [textOf(operation.summary), textOf(operation.description)];
  if (
    hasWriteWord(operationId) ||
    texts.some((text) => startsWithWriteVerb(text, isRead)) ||
    isWriteLike(buildToolRequestUrl({ urlTemplate: base + pattern, params }), isRead ? base + pattern : undefined)
  ) {
    return undefined;
  }
  const queryParams = params.flatMap(({ queryParamName }) => queryParamName ?? []);
  const description = texts.find(Boolean);
  return {
    api: {
      url: base + pattern,
      method: 'GET',
      statusCode: 0,
      contentType: 'application/json',
      source: 'published',
      params,
      ...(description ? { description } : {}),
      ...(queryParams.length > 0 ? { queryParams } : {}),
    },
    schema: answer.schema,
    isItem: path.endsWith('}'),
    requiredCount: params.filter(({ required }) => required).length,
  };
}

export interface ApiFindings {
  apis: CapturedApiEndpoint[];
  unused: number;
  apisCut?: boolean;
}

export function parseApiSpec(
  doc: unknown,
  specUrl: string,
  origin: string,
): ApiFindings | undefined {
  if (!isNode(doc) || !isNode(doc.paths)) return undefined;
  if (doc.swagger !== '2.0' && !String(doc.openapi).startsWith('3.')) return undefined;

  const deadline = performance.now() + LIMITS.readMs;
  const isLate = () => performance.now() > deadline;
  const resolve = createResolver(doc, isLate);
  const docBase = baseAddressOf(doc, doc, specUrl, origin);
  const baseOf = (level: Node) => (level === doc ? docBase : baseAddressOf(doc, level, specUrl, origin));
  const readings: Reading[] = [];
  let operations = 0;
  for (const [path, value] of Object.entries(doc.paths)) {
    const item = resolve(value) ?? (isNode(value) ? value : {});
    let reading: Reading | undefined;
    try {
      reading = isNode(item.get) ? readOperation(doc, path, item, item.get, baseOf, resolve) : undefined;
    } catch {
      reading = undefined;
    }
    if (isLate()) break;
    operations += METHODS.filter((method) => isNode(item[method])).length;
    if (reading) readings.push(reading);
  }
  const apis = readings
    .sort((a, b) => a.requiredCount - b.requiredCount)
    .slice(0, APIS_PER_SOURCE)
    .map(({ api, schema, isItem }) => {
      const itemsJsonPath = itemsPathOf(schema, isItem, resolve, isLate);
      return itemsJsonPath ? { ...api, itemsJsonPath } : api;
    });
  return { apis, unused: operations - apis.length, ...(readings.length > apis.length ? { apisCut: true } : {}) };
}
