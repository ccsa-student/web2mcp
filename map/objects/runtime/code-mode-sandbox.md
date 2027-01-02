---
type: object
cluster: runtime
universe: live
status: verified
verified: 2027-01-02
branch: main
entity: src/server/mcp/codeModeSandbox.ts
description: Code Mode JavaScript runner in its own process with time and memory limits, and the TypeScript SDK generator
---

# CodeModeSandbox

**MCP Code Mode** (code: `executeCodeModeScript`, `generateCodeModeSdkTypes`, types `CodeModeExecuteResult` / `CodeModeToolCallSummary`) lets MCP agents and Studio users chain multiple `site.<toolName>(params)` calls in a single sandboxed async JavaScript snippet rather than issuing one schema-heavy tool call per step.

## Why this shape

Sites with many discovered tools inflate LLM tool schemas and require multi-turn round trips just to filter, slice, or join results. Exposing a compact two-tool surface (`describe_tools` + `execute_code`) backed by a new Node process for each script, which runs it in `vm.createContext(..., { codeGeneration: { strings: false, wasm: false } })` with context-owned frozen `site`, `console`, `URL`, and `URLSearchParams` wrappers cuts token overhead and round trips while blocking `eval`, `new Function`, host `.constructor.constructor` escapes, and forbidden Node globals (`process`, `require`, `fetch`, `Buffer`, `setTimeout`), and preserving transparent Tier 1–3 self-healing on every `site.*` call.

## Shape

- SDK generator: `generateCodeModeSdkTypes(blueprint)` emits zero-comment `interface SiteToolResult<T>`, `declare const site`, and `declare const console` declarations, with the price amount and currency members and the `warning`, `trust` and paging fields of a result (`site://<slug>/sdk.d.ts` and `GET /api/sites/:slug/code-mode/sdk.d.ts`)
- Sandbox execution (`ExecuteCodeModeScriptOptions`): `blueprint`, `code` (`1..32000` chars), `executeToolFn`, `timeoutMs` (`100..15000`, default `5000`), `maxToolCalls` (default `10`), `maxOutputBytes` (default `256 KB`), `allowLocalhost`
- Result (`CodeModeExecuteResult`): `ok`, `result?`, `logs` (capped at 50 entries / 16 KB), `toolCalls` (`CodeModeToolCallSummary[]`), `durationMs`, `error?`
- Own process: `process.execPath` with `--disallow-code-generation-from-strings`, empty `NODE_OPTIONS` and `ELECTRON_RUN_AS_NODE` (the desktop app's binary then runs as Node). Tool calls, logs and the result cross over IPC; tools run in the parent. The call limit is checked on both sides, and params over 1 MB are refused
- Changing tools cannot be called from code: the call is refused with `needs_approval`. They are registered as normal MCP tools next to the two Code Mode tools, unless their name is one of those two (`agentTools`, `src/server/mcp/mcpServerFactory.ts:260`)
- Limits: the parent kills the process when `timeoutMs` is over (15 s to start). A watchdog thread in the process kills it one second after that, or once it uses more than 512 MB

Citations: `src/shared/types.ts:619-635`, `src/shared/schemas.ts:531-552`, `src/server/mcp/codeModeSandbox.ts:15-34`, `src/server/mcp/codeModeSandbox.ts:162-591`, `src/server/mcp/codeModeSandbox.ts:599-731`, `src/server/mcp/mcpServerFactory.ts:516-631`, `src/server/routes/apiRouter.ts:1223-1274`

## Connected to

- **owns:** the child process and its runner, the `node:vm` context bootstrap, safe `URL`/`URLSearchParams` bridge, memory watchdog, tool-call/log/output budget enforcement, and `sdk.d.ts` generator
- **owned-by:** `registerCodeModeTools` (`src/server/mcp/mcpServerFactory.ts:516`), `GET /api/sites/:slug/code-mode/sdk.d.ts`, and `POST /api/sites/:slug/code-mode/execute` (`src/server/routes/apiRouter.ts:1223-1274`)
- **joins:** [../blueprint/site-blueprint.md](../blueprint/site-blueprint.md) (`SiteBlueprint.mcpCodeMode`), [../blueprint/tool-spec.md](../blueprint/tool-spec.md), [../healing/execution-result.md](../healing/execution-result.md)
- **looks-like-but-is-not:** `createSiteMcpServer` standard mode — standard mode registers one MCP tool per `ToolSpec`, whereas Code Mode registers `describe_tools`, `execute_code`, the changing tools with `check_request` and, unless agent growth is off, `explore_page` (per-site via `mcpCodeMode: true`, per-request via `?mode=code` / `?mode=standard`, or via CLI `--code-mode`).

## If you change this

- **Hits:** `src/server/mcp/codeModeSandbox.ts`, `src/server/mcp/mcpServerFactory.ts`, `src/server/mcp/httpTransport.ts`, `src/server/mcp/stdioRunner.ts`, `src/server/routes/apiRouter.ts`, `src/shared/types.ts`, `src/shared/schemas.ts`, `src/web/components/ToolPlayground.tsx`, `src/web/components/BlueprintInspector.tsx`, `src/web/api/client.ts`, `tests/qol-and-codemode.test.ts`, `tests/code-mode-sandbox.test.ts`, `tests/ui-e2e.test.ts`
- **Does not hit:** `src/server/discovery/domAnalyzer.ts` or `src/server/healing/tier2Synthesizer.ts`

## Surfaces

| Surface | Role |
|---|---|
| `/mcp/:slug?mode=code` & `/mcp/:slug?mode=standard` (`src/server/mcp/httpTransport.ts:66`) | overrides per-site `mcpCodeMode` over Streamable HTTP MCP |
| `site://<slug>/sdk.d.ts` (`src/server/mcp/mcpServerFactory.ts:749`) | MCP resource exposing generated TypeScript SDK declarations |
| `GET /api/sites/:slug/code-mode/sdk.d.ts` & `POST /api/sites/:slug/code-mode/execute` | REST endpoints backing the Studio Playground Code Mode runner |
| `web2mcp serve-mcp <slug> --code-mode` / `web2mcp mcp <url> --code-mode` | enables Code Mode over stdio MCP |
| `BlueprintInspector.tsx` & `ToolPlayground.tsx` | per-site toggle switch + interactive Code Mode script runner |

## See

- Process: [../../processes/serve-mcp-and-api.md](../../processes/serve-mcp-and-api.md)
- Source: `src/server/mcp/codeModeSandbox.ts`
- Tests: `tests/qol-and-codemode.test.ts`, `tests/code-mode-sandbox.test.ts`, `tests/ui-e2e.test.ts`
