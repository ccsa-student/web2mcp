import { scanScript, type Token } from './scriptScanner.js';

export interface ScriptCall {
  address: string;
  method?: string;
  request: boolean;
  kind: 'fetch' | 'open' | 'verb' | 'options' | 'call' | 'text';
}

export interface ScriptFindings {
  calls: ScriptCall[];
  imports: string[];
  bases: string[];
  isPrivate: boolean;
}

interface Reader {
  tokens: Token[];
  constants: Map<string, string | undefined>;
  steps: number;
}

interface Joined {
  text: string;
  end: number;
  strings: number[];
}

type FoundCall = Omit<ScriptCall, 'address'> & Joined;

export const UNKNOWN = '{x}';
const ADDRESS_LENGTH = 300;
const LIMITS = { lookAhead: 200, steps: 3_000_000, calls: 5_000, imports: 200, bases: 20 };
const SHORTEST_NAME = 3;
const BASE_NAMES = 'apis?|rest|ajax|rpc|wp-json|v\\d{1,2}';
export const BASE_NAME = new RegExp(`^(${BASE_NAMES})$`, 'i');
const VERBS = new Map([
  ['get', 'GET'],
  ['getjson', 'GET'],
  ['post', 'POST'],
  ['put', 'PUT'],
  ['patch', 'PATCH'],
  ['delete', 'DELETE'],
  ['head', 'HEAD'],
]);
const METHOD = /^(get|head|post|put|patch|delete|options)$/i;
const ADDRESS = /^(https?:\/|(\{x\})*)\/[^\s"'`<>\\]+$/i;
const RELATIVE = new RegExp(`^(\\./)?(${BASE_NAMES})/[^\\s"'\`<>\\\\]+$`, 'i');
const IMPORT = /^(\.{0,2}\/|https?:\/\/)[^\s"'`<>\\]+\.m?js$/i;

function constantsOf(tokens: Token[]): Map<string, string | undefined> {
  const constants = new Map<string, string | undefined>();
  for (let at = 2; at < tokens.length; at++) {
    const [name, sign, value, next] = [tokens[at - 2], tokens[at - 1], tokens[at], tokens[at + 1]];
    const isGiven = value.kind === 'string' && name.kind === 'name' && sign.kind === 'mark' && '=:'.includes(sign.text);
    const isWhole = next?.kind !== 'mark' || !'+.'.includes(next.text);
    if (!isGiven || !isWhole) continue;
    const isSame = !constants.has(name.text) || constants.get(name.text) === value.text;
    constants.set(name.text, isSame ? value.text : undefined);
  }
  return constants;
}

function isMark(tokens: Token[], at: number, marks: string): boolean {
  return tokens[at]?.kind === 'mark' && marks.includes(tokens[at].text);
}

function isConcat(tokens: Token[], at: number): boolean {
  return isMark(tokens, at, '.') && tokens[at + 1]?.text === 'concat' && isMark(tokens, at + 2, '(');
}

function endOfPart(reader: Reader, from: number, stops: string): number {
  const { tokens } = reader;
  const limit = Math.min(tokens.length, from + LIMITS.lookAhead);
  let depth = 0;
  let at = from;
  for (; at < limit; at++) {
    reader.steps += 1;
    if (depth === 0 && (isMark(tokens, at, stops) || isConcat(tokens, at))) break;
    if (isMark(tokens, at, '([{')) depth += 1;
    else if (isMark(tokens, at, ')]}')) depth -= 1;
  }
  return at;
}

function addPart({ tokens, constants }: Reader, joined: Joined, from: number, to: number): void {
  const isWrapped = isMark(tokens, from, '(') && isMark(tokens, to - 1, ')') && to - from > 2;
  const [start, end] = isWrapped ? [from + 1, to - 1] : [from, to];
  const last = tokens[end - 1];
  const isString = end - start === 1 && last.kind === 'string';
  if (isString) joined.strings.push(start);
  const isNamed = last.kind === 'name' && last.text.length >= SHORTEST_NAME;
  joined.text += isString ? last.text : ((isNamed && constants.get(last.text)) || UNKNOWN);
}

function addConcats(reader: Reader, joined: Joined, from: number): number {
  const { tokens } = reader;
  let at = from;
  while (isConcat(tokens, at) && at < from + LIMITS.lookAhead) {
    at += 2;
    do {
      const stop = endOfPart(reader, at + 1, ',)');
      if (stop > at + 1) addPart(reader, joined, at + 1, stop);
      at = stop;
    } while (isMark(tokens, at, ',') && at < from + LIMITS.lookAhead);
    at += 1;
  }
  return at;
}

function readAddress(reader: Reader, from: number, isRelativeToo = false): Joined | undefined {
  const { tokens } = reader;
  const joined: Joined = { text: '', end: from, strings: [] };
  while (joined.end < from + LIMITS.lookAhead && joined.text.length <= ADDRESS_LENGTH) {
    reader.steps += 1;
    const at = joined.end;
    const end = tokens[at]?.kind === 'string' ? at + 1 : endOfPart(reader, at, '+,;:?=<>&|)]}');
    if (end === at) return undefined;
    addPart(reader, joined, at, end);
    joined.end = addConcats(reader, joined, end);
    if (isMark(tokens, joined.end, '+') && !isMark(tokens, joined.end + 1, '+')) {
      joined.end += 1;
      continue;
    }
    const { text, strings } = joined;
    const isWhole = strings.length > 0 && !isMark(tokens, joined.end, '?=<>&|') && text.length <= ADDRESS_LENGTH;
    return isWhole && (ADDRESS.test(text) || (isRelativeToo && RELATIVE.test(text))) ? joined : undefined;
  }
  return undefined;
}

function methodIn(reader: Reader, opening: number): string | undefined {
  const { tokens } = reader;
  const limit = Math.min(tokens.length, opening + LIMITS.lookAhead);
  let depth = 0;
  let hasMore = false;
  for (let at = opening; at < limit; at++) {
    reader.steps += 1;
    if (isMark(tokens, at, '([{')) depth += 1;
    else if (isMark(tokens, at, ')]}') && --depth === 0) return hasMore ? undefined : '';
    if (depth !== 1 || !isMark(tokens, at, '{,')) continue;
    hasMore ||= isMark(tokens, at + 1, '.');
    const name = tokens[at + 1]?.text;
    const value = tokens[at + 3];
    const isStated = isMark(tokens, at + 2, ':') && value?.kind === 'string' && METHOD.test(value.text);
    if (isStated && (name === 'method' || name === 'type')) return value.text.toUpperCase();
    if (name === 'method') return undefined;
  }
  return undefined;
}

function openingBefore(reader: Reader, from: number): number {
  const { tokens } = reader;
  let depth = 0;
  for (let at = from - 1; at >= Math.max(0, from - LIMITS.lookAhead); at--) {
    reader.steps += 1;
    if (isMark(tokens, at, ')]}')) depth += 1;
    else if (isMark(tokens, at, '([{') && depth-- === 0) return at;
  }
  return tokens.length;
}

function callAt(reader: Reader, opening: number): FoundCall | undefined {
  const { tokens } = reader;
  const nameAt = isMark(tokens, opening - 1, ')') ? opening - 2 : opening - 1;
  if (tokens[nameAt]?.kind !== 'name') return undefined;
  const name = tokens[nameAt].text;
  const verb = isMark(tokens, nameAt - 1, '.') ? VERBS.get(name.toLowerCase()) : undefined;
  const address = readAddress(reader, opening + 1, name === 'fetch' || verb !== undefined);
  if (!address) return undefined;
  if (verb) return { ...address, method: verb, request: true, kind: 'verb' };
  if (name === 'sendBeacon') return { ...address, method: 'POST', request: true, kind: 'fetch' };
  const { end } = address;
  const hasOptions = isMark(tokens, end, ',');
  const method = !hasOptions ? '' : isMark(tokens, end + 1, '{') ? methodIn(reader, end + 1) : undefined;
  if (name === 'fetch') return { ...address, method: method === '' ? 'GET' : method, request: true, kind: 'fetch' };
  return { ...address, method: method || undefined, request: Boolean(method), kind: 'call' };
}

function openAt(reader: Reader, at: number): FoundCall | undefined {
  const { tokens } = reader;
  const address = readAddress(reader, at + 2, true);
  const kind = isMark(tokens, at - 1, '(') ? 'open' : 'options';
  return address && { ...address, method: tokens[at].text.toUpperCase(), request: true, kind };
}

function optionsAt(reader: Reader, at: number): FoundCall | undefined {
  const address = readAddress(reader, at + 2);
  const method = address && (methodIn(reader, openingBefore(reader, at)) || undefined);
  if (!address || (reader.tokens[at].text === 'path' && !method)) return undefined;
  return { ...address, method, request: method !== undefined, kind: 'options' };
}

function requestAt(reader: Reader, at: number): FoundCall | undefined {
  const { tokens } = reader;
  const { kind, text } = tokens[at];
  if (isMark(tokens, at, '(')) return callAt(reader, at);
  if (kind === 'string' && METHOD.test(text) && isMark(tokens, at + 1, ',')) return openAt(reader, at);
  if ((text === 'url' || text === 'path') && isMark(tokens, at + 1, ':')) return optionsAt(reader, at);
  return undefined;
}

function textAt(reader: Reader, at: number): FoundCall | undefined {
  const { tokens } = reader;
  const { kind, text } = tokens[at];
  const canStart = text === '' ? isMark(tokens, at + 1, '+') || isConcat(tokens, at + 1) : /^(\/|https?:)/i.test(text);
  const address = kind === 'string' && canStart ? readAddress(reader, at) : undefined;
  const start = isMark(tokens, at - 1, '+') ? UNKNOWN : '';
  return address && { ...address, text: start + address.text, request: false, kind: 'text' };
}

function baseAt({ tokens, constants }: Reader, at: number): string | undefined {
  const value = tokens[at + 2];
  if (!/^baseurl$/i.test(tokens[at].text) || !isMark(tokens, at + 1, ':=') || !value) return undefined;
  if (value.kind === 'string') return isMark(tokens, at + 3, '+.') ? undefined : value.text;
  const named = value.kind === 'name' && !isMark(tokens, at + 3, '+.([?|&') ? constants.get(value.text) : undefined;
  return named && /^(\/|https?:)/i.test(named) ? named : undefined;
}

export function readScript(source: string, isPrivate = false): ScriptFindings {
  const tokens = scanScript(source);
  const reader: Reader = { tokens, constants: isPrivate ? new Map() : constantsOf(tokens), steps: 0 };
  const calls = new Map<string, ScriptCall>();
  const imports = new Set<string>();
  const bases = new Set<string>();
  const used = new Uint8Array(tokens.length);
  const add = (found: FoundCall | undefined) => {
    if (!found || (isPrivate && !['fetch', 'open', 'verb'].includes(found.kind))) return;
    const { text: address, strings, method, request, kind } = found;
    for (const at of strings) used[at] = 1;
    if (calls.size < LIMITS.calls) calls.set(`${method} ${request} ${kind} ${address}`, { address, method, request, kind });
  };

  for (let at = 0; at < tokens.length; at++) {
    const { kind, text } = tokens[at];
    const base = isPrivate ? undefined : baseAt(reader, at);
    if (base !== undefined && bases.size < LIMITS.bases) bases.add(base);
    if (kind === 'string' && text.length <= ADDRESS_LENGTH && IMPORT.test(text) && imports.size < LIMITS.imports) imports.add(text);
    if (reader.steps < LIMITS.steps) add(requestAt(reader, at));
  }
  for (let at = 0; !isPrivate && at < tokens.length && reader.steps < LIMITS.steps; at++) {
    if (!used[at]) add(textAt(reader, at));
  }
  return { calls: [...calls.values()], imports: [...imports], bases: [...bases], isPrivate };
}
