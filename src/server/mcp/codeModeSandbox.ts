import vm from 'node:vm';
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
  const itemType = `{ ${members.join('; ')} }`;
  return isList ? `Array<${itemType}>` : itemType;
}

export function generateCodeModeSdkTypes(blueprint: SiteBlueprint): string {
  const lines: string[] = [
    'interface SiteToolResult<T = unknown> {',
    '  ok: boolean;',
    '  data: T;',
    '  itemCount: number;',
    '  healed: boolean;',
    '  error?: string;',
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

interface SandboxBridge {
  toolNames: string[];
  log: (level: string, message: string) => void;
  callTool: (
    toolName: string,
    paramsJson: string,
    done: (ok: boolean, payloadJsonOrError: string) => void,
  ) => void;
  parseUrl: (input: string, base: string | undefined) => string;
  parseSearchParams: (initJson: string) => string;
  stringifySearchParams: (entriesJson: string) => string;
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

export async function executeCodeModeScript(
  options: ExecuteCodeModeScriptOptions,
): Promise<CodeModeExecuteResult> {
  const startedAt = Date.now();
  const timeoutMs = clampTimeoutMs(options.timeoutMs);
  const maxToolCalls = clampMaxToolCalls(options.maxToolCalls);
  const maxOutputBytes = clampMaxOutputBytes(options.maxOutputBytes);
  const logs: string[] = [];
  let totalLogBytes = 0;
  const toolCalls: CodeModeToolCallSummary[] = [];
  let aborted = false;

  const toolMap = new Map<string, ToolSpec>();
  const tools = liveTools(options.blueprint);
  for (const tool of tools) {
    toolMap.set(tool.name, tool);
  }

  const pushLog = (level: string, message: string): void => {
    if (logs.length >= MAX_LOG_ENTRIES || totalLogBytes >= MAX_LOG_BYTES) {
      return;
    }
    const formatted =
      level === 'warn'
        ? `[warn] ${message}`
        : level === 'error'
          ? `[error] ${message}`
          : message;
    const remaining = MAX_LOG_BYTES - totalLogBytes;
    const byteLen = Buffer.byteLength(formatted, 'utf8');
    if (byteLen <= remaining) {
      logs.push(formatted);
      totalLogBytes += byteLen;
    } else if (remaining > 0) {
      const truncated = Buffer.from(formatted, 'utf8').subarray(0, remaining).toString('utf8');
      logs.push(truncated);
      totalLogBytes = MAX_LOG_BYTES;
    }
  };

  const bridge: SandboxBridge & { toolNamesJson: string } = {
    toolNames: tools.map((t) => t.name),
    toolNamesJson: JSON.stringify(tools.map((t) => t.name)),
    log(level: string, message: string): void {
      pushLog(level, message);
    },
    callTool(
      toolName: string,
      paramsJson: string,
      done: (ok: boolean, payloadJsonOrError: string) => void,
    ): void {
      if (aborted) {
        done(false, 'Script execution timed out');
        return;
      }
      if (!toolMap.has(toolName)) {
        done(false, `Unknown tool "${toolName}"`);
        return;
      }
      if (toolCalls.length >= maxToolCalls) {
        done(false, `Tool call limit (${maxToolCalls}) exceeded`);
        return;
      }

      let parsedParams: Record<string, unknown> = {};
      try {
        const raw: unknown = JSON.parse(paramsJson);
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
          parsedParams = raw as Record<string, unknown>;
        }
      } catch {
        done(false, 'Invalid tool params JSON');
        return;
      }

      const callStarted = Date.now();
      const placeholder: CodeModeToolCallSummary = {
        toolName,
        ok: false,
        itemCount: 0,
        healed: false,
        durationMs: 0,
      };
      toolCalls.push(placeholder);

      void options
        .executeToolFn(options.blueprint, toolName, parsedParams, {
          autoHeal: true,
          allowLocalhost: options.allowLocalhost ?? options.blueprint.allowLocalhost,
        })
        .then((execResult) => {
          placeholder.ok = execResult.ok;
          placeholder.itemCount = execResult.itemCount;
          placeholder.healed = execResult.healed;
          placeholder.durationMs = execResult.durationMs;
          if (execResult.error) {
            placeholder.error = execResult.error;
          }
          if (aborted) {
            done(false, 'Script execution timed out');
            return;
          }
          const plainPayload: Record<string, unknown> = {
            ok: execResult.ok,
            data: execResult.data,
            itemCount: execResult.itemCount,
            healed: execResult.healed,
            ...(execResult.error !== undefined ? { error: execResult.error } : {}),
          };
          done(true, JSON.stringify(plainPayload));
        })
        .catch((err: unknown) => {
          const errMessage = err instanceof Error ? err.message : String(err);
          placeholder.ok = false;
          placeholder.durationMs = Date.now() - callStarted;
          placeholder.error = errMessage;
          if (aborted) {
            done(false, 'Script execution timed out');
            return;
          }
          done(
            true,
            JSON.stringify({
              ok: false,
              data: null,
              itemCount: 0,
              healed: false,
              error: errMessage,
            }),
          );
        });
    },
    parseUrl(input: string, base: string | undefined): string {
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
        return JSON.stringify({
          ok: false,
          error: err instanceof Error ? err.message : 'Invalid URL',
        });
      }
    },
    parseSearchParams(initJson: string): string {
      try {
        const parsed = JSON.parse(initJson) as { kind?: string; value?: string };
        const sp = new URLSearchParams(parsed.value ?? '');
        return JSON.stringify(Array.from(sp.entries()));
      } catch {
        return '[]';
      }
    },
    stringifySearchParams(entriesJson: string): string {
      try {
        const entries = JSON.parse(entriesJson) as Array<[string, string]>;
        return new URLSearchParams(entries).toString();
      } catch {
        return '';
      }
    },
  };

  const sandbox = Object.create(null) as Record<string, unknown>;
  const context = vm.createContext(sandbox, {
    name: `web2mcp-codemode-${options.blueprint.slug}`,
    codeGeneration: {
      strings: false,
      wasm: false,
    },
  });

  const bootstrapScript = new vm.Script(SANDBOX_BOOTSTRAP_SOURCE, {
    filename: 'web2mcp-sandbox-bootstrap.js',
  });
  const bootstrapFn = bootstrapScript.runInContext(context, {
    timeout: 1000,
  }) as (b: typeof bridge) => (value: unknown) => { defined: boolean; json: string | undefined };
  const serializeInContext = bootstrapFn(bridge);

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const wrappedSource = `(async () => {\n${options.code}\n})()`;
    const userScript = new vm.Script(wrappedSource, {
      filename: 'web2mcp-codemode-script.js',
    });

    const executionPromise = Promise.resolve(
      userScript.runInContext(context, {
        timeout: timeoutMs,
        breakOnSigint: false,
      }) as Promise<unknown>,
    );

    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        aborted = true;
        reject(new Error(`Code Mode execution timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });

    const rawResult = await Promise.race([executionPromise, timeoutPromise]);

    let serialized: { defined: boolean; json: string | undefined };
    try {
      serialized = serializeInContext(rawResult);
    } catch (err) {
      return {
        ok: false,
        logs,
        toolCalls,
        durationMs: Date.now() - startedAt,
        error: `Result is not JSON-serializable: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    if (!serialized.defined || serialized.json === undefined) {
      return {
        ok: true,
        logs,
        toolCalls,
        durationMs: Date.now() - startedAt,
      };
    }

    const byteLength = Buffer.byteLength(serialized.json, 'utf8');
    if (byteLength > maxOutputBytes) {
      return {
        ok: false,
        logs,
        toolCalls,
        durationMs: Date.now() - startedAt,
        error: `Result size (${byteLength} bytes) exceeds maximum allowed (${maxOutputBytes} bytes)`,
      };
    }

    const clonedResult: unknown = JSON.parse(serialized.json);
    return {
      ok: true,
      result: clonedResult,
      logs,
      toolCalls,
      durationMs: Date.now() - startedAt,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      logs,
      toolCalls,
      durationMs: Date.now() - startedAt,
      error: message,
    };
  } finally {
    aborted = true;
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}
