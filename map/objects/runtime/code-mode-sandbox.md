---
type: object
cluster: runtime
universe: live
status: verified
verified: 2026-12-31
branch: main
entity: src/server/mcp/codeModeSandbox.ts
description: Sandboxed Node vm JavaScript runner and TypeScript SDK generator for optional MCP Code Mode
---

# CodeModeSandbox

**MCP Code Mode** (code: `executeCodeModeScript`, `generateCodeModeSdkTypes`, types `CodeModeExecuteResult` / `CodeModeToolCallSummary`) lets MCP agents and Studio users chain multiple `site.<toolName>(params)` calls in a single sandboxed async JavaScript snippet rather than issuing one schema-heavy tool call per step.

## Why this shape

Sites with many discovered tools inflate LLM tool schemas and require multi-turn round trips just to filter, slice, or join results. Exposing a compact two-tool surface (`describe_tools` + `execute_code`) backed by `vm.createContext(..., { codeGeneration: { strings: false, wasm: false } })` with context-owned frozen `site`, `console`, `URL`, and `URLSearchParams` wrappers cuts token overhead and round trips while blocking `eval`, `new Function`, host `.constructor.constructor` escapes, and forbidden Node globals (`process`, `require`, `fetch`, `Buffer`, `setTimeout`), and preserving transparent Tier 1–3 self-healing on every `site.*` call.

## Shape

- SDK generator: `generateCodeModeSdkTypes(blueprint)` emits zero-comment `interface SiteToolResult<T>`, `declare const site`, and `declare const console` declarations (`site://<slug>/sdk.d.ts` and `GET /api/sites/:slug/code-mode/sdk.d.ts`)
- Sandbox execution (`ExecuteCodeModeScriptOptions`): `blueprint`, `code` (`1..32000` chars), `executeToolFn`, `timeoutMs` (`100..15000`, default `5000`), `maxToolCalls` (default `10`), `maxOutputBytes` (default `256 KB`), `allowLocalhost`
- Result (`CodeModeExecuteResult`): `ok`, `result?`, `logs` (capped at 50 entries / 16 KB), `toolCalls` (`CodeModeToolCallSummary[]`), `durationMs`, `error?`
- Timeouts: dual guard using both sync `vm.Script.runInContext({ timeout })` (stops `while (true) {}`) and async `Promise.race` timer with `aborted` flag

Citations: `src/shared/types.ts:573-589`, `src/shared/schemas.ts:523-544`, `src/server/mcp/codeModeSandbox.ts:14-148`, `src/server/mcp/codeModeSandbox.ts:445-716`, `src/server/mcp/mcpServerFactory.ts:415-530`, `src/server/routes/apiRouter.ts:1174-1225`

## Connected to

- **owns:** isolated `node:vm` context bootstrap, safe `URL`/`URLSearchParams` bridge, tool-call/log/output budget enforcement, and `sdk.d.ts` generator
- **owned-by:** `registerCodeModeTools` (`src/server/mcp/mcpServerFactory.ts:415`), `GET /api/sites/:slug/code-mode/sdk.d.ts`, and `POST /api/sites/:slug/code-mode/execute` (`src/server/routes/apiRouter.ts:1174-1225`)
- **joins:** [../blueprint/site-blueprint.md](../blueprint/site-blueprint.md) (`SiteBlueprint.mcpCodeMode`), [../blueprint/tool-spec.md](../blueprint/tool-spec.md), [../healing/execution-result.md](../healing/execution-result.md)
- **looks-like-but-is-not:** `createSiteMcpServer` standard mode — standard mode registers one MCP tool per `ToolSpec`, whereas Code Mode registers `describe_tools`, `execute_code` and, unless agent growth is off, `explore_page` (per-site via `mcpCodeMode: true`, per-request via `?mode=code` / `?mode=standard`, or via CLI `--code-mode`).

## If you change this

- **Hits:** `src/server/mcp/codeModeSandbox.ts`, `src/server/mcp/mcpServerFactory.ts`, `src/server/mcp/httpTransport.ts`, `src/server/mcp/stdioRunner.ts`, `src/server/routes/apiRouter.ts`, `src/shared/types.ts`, `src/shared/schemas.ts`, `src/web/components/ToolPlayground.tsx`, `src/web/components/BlueprintInspector.tsx`, `src/web/api/client.ts`, `tests/qol-and-codemode.test.ts`, `tests/ui-e2e.test.ts`
- **Does not hit:** `src/server/discovery/domAnalyzer.ts` or `src/server/healing/tier2Synthesizer.ts`

## Surfaces

| Surface | Role |
|---|---|
| `/mcp/:slug?mode=code` & `/mcp/:slug?mode=standard` (`src/server/mcp/httpTransport.ts:64`) | overrides per-site `mcpCodeMode` over Streamable HTTP MCP |
| `site://<slug>/sdk.d.ts` (`src/server/mcp/mcpServerFactory.ts:647`) | MCP resource exposing generated TypeScript SDK declarations |
| `GET /api/sites/:slug/code-mode/sdk.d.ts` & `POST /api/sites/:slug/code-mode/execute` | REST endpoints backing the Studio Playground Code Mode runner |
| `web2mcp serve-mcp <slug> --code-mode` / `web2mcp mcp <url> --code-mode` | enables Code Mode over stdio MCP |
| `BlueprintInspector.tsx` & `ToolPlayground.tsx` | per-site toggle switch + interactive Code Mode script runner |

## See

- Process: [../../processes/serve-mcp-and-api.md](../../processes/serve-mcp-and-api.md)
- Source: `src/server/mcp/codeModeSandbox.ts`
- Tests: `tests/qol-and-codemode.test.ts`, `tests/ui-e2e.test.ts`
