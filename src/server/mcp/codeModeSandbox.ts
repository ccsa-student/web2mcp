import { spawn } from 'node:child_process';
import { addedPrices } from '../../shared/prices.js';
import { liveTools } from '../../shared/siteTree.js';
import type {
  CodeModeExecuteResult,
  CodeModeToolCallSummary,
  FieldRecipe,
  SiteBlueprint,
  ToolParam,
  ToolSpec,
  ValueType,
} from '../../shared/types.js';
import type { McpToolExecutor } from './mcpServerFactory.js';

export interface ExecuteCodeModeScriptOptions {
  blueprint: SiteBlueprint;
  code: string;
  executeToolFn: McpToolExecutor;
  timeoutMs?: number;
  maxToolCalls?: number;
  maxOutputBytes?: number;
  allowLocalhost?: boolean;
}

const DEFAULT_TIMEOUT_MS = 5000;
const MIN_TIMEOUT_MS = 100;
const MAX_TIMEOUT_MS = 15000;
const DEFAULT_MAX_TOOL_CALLS = 10;
const DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024;
const MAX_LOG_ENTRIES = 50;
const MAX_LOG_BYTES = 16 * 1024;
const MAX_PARAMS_LENGTH = 1024 * 1024;
const MAX_MEMORY_BYTES = 512 * 1024 * 1024;
const START_TIMEOUT_MS = 15000;

const IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function formatPropertyKey(name: string): string {
  return IDENTIFIER_RE.test(name) ? name : JSON.stringify(name);
}

function mapParamType(type: ToolParam['type']): string {
  switch (type) {
    case 'number':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'string':
    default:
      return 'string';
  }
}

function mapFieldValueType(valueType: ValueType): string {
  switch (valueType) {
    case 'number':
      return 'number';
    case 'price':
      return 'number | string';
    case 'boolean':
      return 'boolean';
    case 'text':
    case 'currency':
    case 'url':
    case 'email':
    case 'date':
    case 'image':
    default:
      return 'string';
  }
}

function buildFieldType(field: FieldRecipe): string {
  const base = mapFieldValueType(field.valueType);
  if (field.multiple) {
    return base.includes('|') ? `Array<${base}>` : `${base}[]`;
  }
  return base;
}

function buildParamsType(params: ToolParam[]): string {
  if (params.length === 0) {
    return 'params?: Record<string, unknown>';
  }
  const hasRequired = params.some((p) => p.required);
  const members = params.map(
    (p) => `${formatPropertyKey(p.name)}${p.required ? '' : '?'}: ${mapParamType(p.type)}`,
  );
  return `params${hasRequired ? '' : '?'}: { ${members.join('; ')} }`;
}

function buildToolDataType(tool: ToolSpec): string {
  const isList = tool.kind === 'collection' || tool.kind === 'search';
  if (tool.fields.length === 0) {
    return isList ? 'Array<Record<string, unknown>>' : 'Record<string, unknown>';
  }
  const members = tool.fields.map(
    (f) => `${formatPropertyKey(f.name)}${f.required ? '' : '?'}: ${buildFieldType(f)}`,
  );
  for (const { amount, currency } of addedPrices(tool.fields)) {
    if (amount) members.push(`${formatPropertyKey(amount)}?: number`);
    if (currency) members.push(`${formatPropertyKey(currency)}?: string`);
  }
  const itemType = `{ ${members.join('; ')} }`;
  return isList ? `Array<${itemType}>` : itemType;
}

export function generateCodeModeSdkTypes(blueprint: SiteBlueprint): string {
  const lines: string[] = [
    'interface SiteToolResult<T = unknown> {',
    '  ok: boolean;',
    '  data: T;',
    '  itemCount: number;',
    '  pagesFetched?: number;',
    '  hasMorePages?: boolean;',
    '  stoppedEarly?: "limit" | "failed" | "login" | "maintenance" | "repeated";',
    '  healed: boolean;',
    '  error?: string;',
    '  warning?: string;',
    '  trust?: { readAt: string; fromCache: boolean; certainty: "high" | "medium" | "low"; reasons: string[] };',
    '}',
    '',
    'declare const site: {',
  ];

  for (const tool of liveTools(blueprint)) {
    const key = formatPropertyKey(tool.name);
    const paramsSig = buildParamsType(tool.params);
    const dataType = buildToolDataType(tool);
    lines.push(`  readonly ${key}: (${paramsSig}) => Promise<SiteToolResult<${dataType}>>;`);
  }

  lines.push('};');
  lines.push('');
  lines.push('declare const console: {');
  lines.push('  readonly log: (...args: unknown[]) => void;');
  lines.push('  readonly warn: (...args: unknown[]) => void;');
  lines.push('  readonly error: (...args: unknown[]) => void;');
  lines.push('};');

  return lines.join('\n');
}

function clampTimeoutMs(timeoutMs: number | undefined): number {
  const raw = timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(raw)) return DEFAULT_TIMEOUT_MS;
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.floor(raw)));
}

function clampMaxToolCalls(maxToolCalls: number | undefined): number {
  const raw = maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS;
  if (!Number.isFinite(raw)) return DEFAULT_MAX_TOOL_CALLS;
  return Math.max(1, Math.floor(raw));
}

function clampMaxOutputBytes(maxOutputBytes: number | undefined): number {
  const raw = maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  if (!Number.isFinite(raw)) return DEFAULT_MAX_OUTPUT_BYTES;
  return Math.max(1024, Math.floor(raw));
}

const SANDBOX_BOOTSTRAP_SOURCE = `(function (bridge) {
  const _Object = Object;
  const _ObjectCreate = Object.create;
  const _ObjectFreeze = Object.freeze;
  const _ObjectDefineProperty = Object.defineProperty;
  const _Promise = Promise;
  const _Error = Error;
  const _TypeError = TypeError;
  const _JSONParse = JSON.parse;
  const _JSONStringify = JSON.stringify;
  const _ArrayIsArray = Array.isArray;
  const _String = String;
  const _SymbolIterator = Symbol.iterator;

  function formatArg(val) {
    if (typeof val === 'string') return val;
    if (val === null) return 'null';
    if (val === undefined) return 'undefined';
    if (typeof val === 'number' || typeof val === 'boolean' || typeof val === 'bigint') {
      return _String(val);
    }
    if (val instanceof _Error) {
      return val.message ? (val.name + ': ' + val.message) : val.name;
    }
    try {
      const s = _JSONStringify(val);
      return s === undefined ? _String(val) : s;
    } catch {
      return _String(val);
    }
  }

  function makeLogger(level) {
    return function () {
      const parts = [];
      for (let i = 0; i < arguments.length; i++) {
        parts.push(formatArg(arguments[i]));
      }
      bridge.log(level, parts.join(' '));
    };
  }

  const consoleObj = _ObjectCreate(null);
  consoleObj.log = makeLogger('log');
  consoleObj.warn = makeLogger('warn');
  consoleObj.error = makeLogger('error');
  _ObjectFreeze(consoleObj);

  const siteObj = _ObjectCreate(null);
  const toolNames = _JSONParse(bridge.toolNamesJson);
  for (let i = 0; i < toolNames.length; i++) {
    const toolName = toolNames[i];
    siteObj[toolName] = function (params) {
      let paramsJson = '{}';
      if (params !== undefined && params !== null) {
        if (typeof params !== 'object' || _ArrayIsArray(params)) {
          return _Promise.reject(new _TypeError('Tool params must be a plain object'));
        }
        try {
          paramsJson = _JSONStringify(params);
        } catch {
          return _Promise.reject(new _TypeError('Tool params must be JSON-serializable'));
        }
      }
      return new _Promise(function (resolve, reject) {
        bridge.callTool(toolName, paramsJson, function (ok, payload) {
          if (ok) {
            try {
              resolve(_JSONParse(payload));
            } catch {
              reject(new _Error('Failed to decode tool result'));
            }
          } else {
            reject(new _Error(_String(payload)));
          }
        });
      });
    };
  }
  _ObjectFreeze(siteObj);

  class SafeURLSearchParams {
    constructor(init, onChange) {
      this._onChange = typeof onChange === 'function' ? onChange : null;
      if (init === undefined || init === null) {
        this._entries = [];
      } else if (init instanceof SafeURLSearchParams) {
        this._entries = init._entries.map(function (pair) { return [pair[0], pair[1]]; });
      } else if (typeof init === 'string') {
        this._entries = _JSONParse(bridge.parseSearchParams(_JSONStringify({ kind: 'string', value: init })));
      } else if (_ArrayIsArray(init)) {
        const pairs = [];
        for (let i = 0; i < init.length; i++) {
          const entry = init[i];
          if (!_ArrayIsArray(entry) || entry.length !== 2) {
            throw new _TypeError('URLSearchParams sequence initializer must contain [key, value] pairs');
          }
          pairs.push([_String(entry[0]), _String(entry[1])]);
        }
        this._entries = pairs;
      } else if (typeof init === 'object') {
        const keys = _Object.keys(init);
        const pairs = [];
        for (let i = 0; i < keys.length; i++) {
          pairs.push([_String(keys[i]), _String(init[keys[i]])]);
        }
        this._entries = pairs;
      } else {
        this._entries = _JSONParse(bridge.parseSearchParams(_JSONStringify({ kind: 'string', value: _String(init) })));
      }
    }

    _notify() {
      if (this._onChange) this._onChange(this.toString());
    }

    get size() {
      return this._entries.length;
    }

    append(name, value) {
      this._entries.push([_String(name), _String(value)]);
      this._notify();
    }

    delete(name, value) {
      const targetName = _String(name);
      const hasVal = value !== undefined;
      const targetVal = hasVal ? _String(value) : '';
      this._entries = this._entries.filter(function (pair) {
        if (pair[0] !== targetName) return true;
        return hasVal ? pair[1] !== targetVal : false;
      });
      this._notify();
    }

    get(name) {
      const targetName = _String(name);
      for (let i = 0; i < this._entries.length; i++) {
        if (this._entries[i][0] === targetName) return this._entries[i][1];
      }
      return null;
    }

    getAll(name) {
      const targetName = _String(name);
      const out = [];
      for (let i = 0; i < this._entries.length; i++) {
        if (this._entries[i][0] === targetName) out.push(this._entries[i][1]);
      }
      return out;
    }

    has(name, value) {
      const targetName = _String(name);
      const hasVal = value !== undefined;
      const targetVal = hasVal ? _String(value) : '';
      for (let i = 0; i < this._entries.length; i++) {
        if (this._entries[i][0] === targetName && (!hasVal || this._entries[i][1] === targetVal)) {
          return true;
        }
      }
      return false;
    }

    set(name, value) {
      const targetName = _String(name);
      const targetVal = _String(value);
      let replaced = false;
      const next = [];
      for (let i = 0; i < this._entries.length; i++) {
        if (this._entries[i][0] === targetName) {
          if (!replaced) {
            next.push([targetName, targetVal]);
            replaced = true;
          }
        } else {
          next.push(this._entries[i]);
        }
      }
      if (!replaced) {
        next.push([targetName, targetVal]);
      }
      this._entries = next;
      this._notify();
    }

    sort() {
      this._entries.sort(function (a, b) {
        if (a[0] < b[0]) return -1;
        if (a[0] > b[0]) return 1;
        return 0;
      });
      this._notify();
    }

    keys() {
      return this._entries.map(function (pair) { return pair[0]; })[_SymbolIterator]();
    }

    values() {
      return this._entries.map(function (pair) { return pair[1]; })[_SymbolIterator]();
    }

    entries() {
      return this._entries.map(function (pair) { return [pair[0], pair[1]]; })[_SymbolIterator]();
    }

    forEach(callback, thisArg) {
      for (let i = 0; i < this._entries.length; i++) {
        callback.call(thisArg, this._entries[i][1], this._entries[i][0], this);
      }
    }

    [_SymbolIterator]() {
      return this.entries();
    }

    toString() {
      return bridge.stringifySearchParams(_JSONStringify(this._entries));
    }
  }

  class SafeURL {
    constructor(input, base) {
      const parsed = _JSONParse(
        bridge.parseUrl(_String(input), base === undefined ? undefined : _String(base))
      );
      if (!parsed.ok) {
        throw new _TypeError(parsed.error || 'Invalid URL');
      }
      this.href = parsed.href;
      this.origin = parsed.origin;
      this.protocol = parsed.protocol;
      this.username = parsed.username;
      this.password = parsed.password;
      this.host = parsed.host;
      this.hostname = parsed.hostname;
      this.port = parsed.port;
      this.pathname = parsed.pathname;
      this.search = parsed.search;
      this.hash = parsed.hash;
      const self = this;
      this.searchParams = new SafeURLSearchParams(parsed.search, function (serialized) {
        const nextSearch = serialized ? ('?' + serialized) : '';
        const baseWithoutSearch = self.href.split('?')[0].split('#')[0];
        const rebuilt = _JSONParse(bridge.parseUrl(baseWithoutSearch + nextSearch + self.hash, undefined));
        if (rebuilt.ok) {
          self.href = rebuilt.href;
          self.search = rebuilt.search;
        }
      });
    }

    toString() {
      return this.href;
    }

    toJSON() {
      return this.href;
    }

    static canParse(input, base) {
      const parsed = _JSONParse(
        bridge.parseUrl(_String(input), base === undefined ? undefined : _String(base))
      );
      return Boolean(parsed.ok);
    }
  }

  _ObjectDefineProperty(globalThis, 'site', { value: siteObj, enumerable: true, writable: false, configurable: false });
  _ObjectDefineProperty(globalThis, 'console', { value: consoleObj, enumerable: true, writable: false, configurable: false });
  _ObjectDefineProperty(globalThis, 'URL', { value: SafeURL, enumerable: true, writable: false, configurable: false });
  _ObjectDefineProperty(globalThis, 'URLSearchParams', { value: SafeURLSearchParams, enumerable: true, writable: false, configurable: false });

  return function serializeResult(value) {
    if (value === undefined) {
      return { defined: false, json: '' };
    }
    return { defined: true, json: _JSONStringify(value) };
  };
})`;

const SANDBOX_WATCHDOG_SOURCE = `
const { workerData } = require('node:worker_threads');
const stop = () => process.kill(process.pid, 'SIGKILL');
setTimeout(stop, workerData.timeoutMs + 1000);
setInterval(() => {
  if (process.memoryUsage.rss() > workerData.maxMemoryBytes) stop();
}, 25);
`;

const SANDBOX_RUNNER_SOURCE = `
'use strict';
const vm = require('node:vm');
const { Worker } = require('node:worker_threads');

Object.freeze(Object.prototype);
Object.freeze(Array.prototype);
Object.freeze(Function.prototype);

function describeError(err) {
  try {
    return (err instanceof Error ? err.message : String(err)).slice(0, ${MAX_LOG_BYTES});
  } catch {
    return 'Unknown error';
  }
}

function createBridge({ toolNames, maxToolCalls }) {
  const waiting = new Map();
  let logCount = 0;
  let logBytes = 0;
  process.on('message', ({ id, ok, payload }) => {
    const done = waiting.get(id);
    if (!done) return;
    waiting.delete(id);
    done(ok, payload);
  });
  let callCount = 0;
  return {
    toolNamesJson: JSON.stringify(toolNames),
    log(level, message) {
      if (logCount >= ${MAX_LOG_ENTRIES} || logBytes >= ${MAX_LOG_BYTES}) return;
      const formatted = level === 'log' ? message : '[' + level + '] ' + message;
      const bytes = Buffer.from(formatted, 'utf8').subarray(0, ${MAX_LOG_BYTES} - logBytes);
      logCount += 1;
      logBytes += bytes.length;
      process.send({ type: 'log', text: bytes.toString('utf8') });
    },
    callTool(toolName, paramsJson, done) {
      if (callCount >= maxToolCalls) {
        done(false, 'Tool call limit (' + maxToolCalls + ') exceeded');
        return;
      }
      let params;
      try {
        params = JSON.parse(paramsJson);
      } catch {
        done(false, 'Invalid tool params JSON');
        return;
      }
      if (paramsJson.length > ${MAX_PARAMS_LENGTH}) {
        done(false, 'Tool params are larger than 1 MB');
        return;
      }
      if (!params || typeof params !== 'object' || Array.isArray(params)) params = {};
      callCount += 1;
      waiting.set(callCount, done);
      process.send({ type: 'call', id: callCount, toolName, params });
    },
    parseUrl(input, base) {
      try {
        const parsed = base !== undefined ? new URL(input, base) : new URL(input);
        return JSON.stringify({
          ok: true,
          href: parsed.href,
          origin: parsed.origin,
          protocol: parsed.protocol,
          username: parsed.username,
          password: parsed.password,
          host: parsed.host,
          hostname: parsed.hostname,
          port: parsed.port,
          pathname: parsed.pathname,
          search: parsed.search,
          hash: parsed.hash,
        });
      } catch (err) {
        return JSON.stringify({ ok: false, error: describeError(err) });
      }
    },
    parseSearchParams(initJson) {
      try {
        const parsed = JSON.parse(initJson);
        return JSON.stringify(Array.from(new URLSearchParams(parsed.value ?? '')));
      } catch {
        return '[]';
      }
    },
    stringifySearchParams(entriesJson) {
      try {
        return new URLSearchParams(JSON.parse(entriesJson)).toString();
      } catch {
        return '';
      }
    },
  };
}

async function run(job) {
  const context = vm.createContext(Object.create(null), {
    name: 'unlatch-codemode',
    codeGeneration: { strings: false, wasm: false },
  });
  const serializeResult = new vm.Script(job.bootstrap, {
    filename: 'unlatch-sandbox-bootstrap.js',
  }).runInContext(context)(createBridge(job));
  process.send({ type: 'started' });

  const value = await new vm.Script(job.script, {
    filename: 'unlatch-codemode-script.js',
  }).runInContext(context);

  let json;
  try {
    json = serializeResult(value).json;
  } catch (err) {
    throw new Error('Result is not JSON-serializable: ' + describeError(err));
  }
  if (!json) return undefined;
  const byteLength = Buffer.byteLength(json, 'utf8');
  if (byteLength > job.maxOutputBytes) {
    throw new Error(
      'Result size (' + byteLength + ' bytes) exceeds maximum allowed (' + job.maxOutputBytes + ' bytes)',
    );
  }
  return json;
}

process.on('unhandledRejection', () => undefined);
process.once('message', (job) => {
  new Worker(job.watchdog, { eval: true, workerData: job }).once('online', () => {
    run(job).then(
      (json) => process.send({ type: 'done', json }),
      (err) => process.send({ type: 'done', error: describeError(err) }),
    );
  });
});
`;

type SandboxMessage =
  | { type: 'started' }
  | { type: 'log'; text: string }
  | { type: 'call'; id: number; toolName: string; params: Record<string, unknown> }
  | { type: 'done'; json?: string; error?: string };

export function executeCodeModeScript(
  options: ExecuteCodeModeScriptOptions,
): Promise<CodeModeExecuteResult> {
  const startedAt = Date.now();
  const timeoutMs = clampTimeoutMs(options.timeoutMs);
  const logs: string[] = [];
  const toolCalls: CodeModeToolCallSummary[] = [];
  const toolNames = new Set(liveTools(options.blueprint).map((tool) => tool.name));
  const maxToolCalls = clampMaxToolCalls(options.maxToolCalls);

  return new Promise((resolve) => {
    let finished = false;
    const child = spawn(process.execPath, ['--disallow-code-generation-from-strings', '-e', SANDBOX_RUNNER_SOURCE], {
      env: { ...process.env, NODE_OPTIONS: '', ELECTRON_RUN_AS_NODE: '1' },
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      windowsHide: true,
    });

    const finish = (outcome: { result?: unknown; error?: string }): void => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      child.kill('SIGKILL');
      resolve({
        ok: outcome.error === undefined,
        ...outcome,
        logs,
        toolCalls,
        durationMs: Date.now() - startedAt,
      });
    };

    let timer = setTimeout(
      () => finish({ error: 'The Code Mode sandbox did not start' }),
      START_TIMEOUT_MS,
    );

    const callTool = async (
      toolName: string,
      params: Record<string, unknown>,
    ): Promise<string | undefined> => {
      const callStarted = Date.now();
      const summary: CodeModeToolCallSummary = {
        toolName,
        ok: false,
        itemCount: 0,
        healed: false,
        durationMs: 0,
      };
      toolCalls.push(summary);
      try {
        const { ok, data, itemCount, pagesFetched, hasMorePages, stoppedEarly, healed, durationMs, error, warning, trust } = await options.executeToolFn(
          options.blueprint,
          toolName,
          params,
          {
            autoHeal: true,
            allowLocalhost: options.allowLocalhost ?? options.blueprint.allowLocalhost,
          },
        );
        if (finished) return undefined;
        Object.assign(summary, { ok, itemCount, healed, durationMs, ...(error ? { error } : {}) });
        return JSON.stringify({ ok, data, itemCount, pagesFetched, hasMorePages, stoppedEarly, healed, error, warning, trust });
      } catch (err) {
        if (finished) return undefined;
        const error = err instanceof Error ? err.message : String(err);
        Object.assign(summary, { ok: false, durationMs: Date.now() - callStarted, error });
        return JSON.stringify({ ok: false, data: null, itemCount: 0, healed: false, error });
      }
    };

    const handle = (message: SandboxMessage): void => {
      switch (message.type) {
        case 'started':
          clearTimeout(timer);
          timer = setTimeout(
            () => finish({ error: `Code Mode execution timed out after ${timeoutMs}ms` }),
            timeoutMs,
          );
          break;
        case 'log':
          if (logs.length < MAX_LOG_ENTRIES) logs.push(message.text);
          break;
        case 'call': {
          const refusal = !toolNames.has(message.toolName)
            ? `Unknown tool "${message.toolName}"`
            : toolCalls.length >= maxToolCalls
              ? `Tool call limit (${maxToolCalls}) exceeded`
              : undefined;
          const answer =
            refusal === undefined
              ? callTool(message.toolName, message.params).then((payload) => ({ ok: true, payload }))
              : Promise.resolve({ ok: false, payload: refusal });
          void answer.then((reply) => {
            if (!finished) child.send?.({ id: message.id, ...reply }, () => undefined);
          });
          break;
        }
        case 'done':
          if (message.error !== undefined) finish({ error: message.error });
          else finish(message.json === undefined ? {} : { result: JSON.parse(message.json) });
      }
    };
    child.on('message', (message: SandboxMessage) => {
      if (finished) return;
      try {
        handle(message);
      } catch {
        finish({ error: 'The Code Mode sandbox sent an unreadable message' });
      }
    });
    child.on('error', (err) =>
      finish({ error: `The Code Mode sandbox did not start: ${err.message}` }),
    );
    child.on('disconnect', () =>
      finish({ error: 'The Code Mode script was stopped because it used too much memory' }),
    );

    child.send?.(
      {
        bootstrap: SANDBOX_BOOTSTRAP_SOURCE,
        watchdog: SANDBOX_WATCHDOG_SOURCE,
        script: `(async () => {\n${options.code}\n})()`,
        toolNames: [...toolNames],
        timeoutMs,
        maxToolCalls,
        maxOutputBytes: clampMaxOutputBytes(options.maxOutputBytes),
        maxMemoryBytes: MAX_MEMORY_BYTES,
      },
      () => undefined,
    );
  });
}
