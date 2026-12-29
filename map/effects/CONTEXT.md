# Change-Impact Index

Open this file before editing code. It lists which cards to open for a given change, and which **external consumers** outside this repository depend on paths, env vars, or contracts inside `web2mcp`.

## Outward Impact — "If you are changing X, open these cards"

| If you are changing… | Open these cards first |
|---|---|
| `SiteBlueprint` fields, status, or schema | [site-blueprint.md](../objects/blueprint/site-blueprint.md), [blueprint-store.md](../objects/runtime/blueprint-store.md), [serve-mcp-and-api.md](../processes/serve-mcp-and-api.md) |
| `ToolSpec` (`sourceMode`, `isGraphql`, `actionSteps`, `jsonPagination`, `fallbackToolName`, `cacheTtlSeconds`, `params`) | [tool-spec.md](../objects/blueprint/tool-spec.md), [execute-and-heal.md](../processes/execute-and-heal.md), [response-cache.md](../objects/runtime/response-cache.md), [action-runner.md](../objects/runtime/action-runner.md), [pagination-runner.md](../objects/healing/pagination-runner.md) |
| `FieldRecipe` or `SemanticFingerprint` | [field-recipe.md](../objects/blueprint/field-recipe.md), [discover-site.md](../processes/discover-site.md), [execute-and-heal.md](../processes/execute-and-heal.md) |
| Discovery, DOM/API ranking, or SPA auto-detection (`discoverSite.ts`, `domAnalyzer.ts`, `apiPromoter.ts`) | [discover-site.md](../processes/discover-site.md), [captured-api-endpoint.md](../objects/blueprint/captured-api-endpoint.md), [promote-captured-api.md](../processes/promote-captured-api.md) |
| Multi-tier DOM/JSON healing, Canary verification, `healPolicy` approvals, before/after samples, or Tier 2.5 endpoint rediscovery | [execute-and-heal.md](../processes/execute-and-heal.md), [canary-verifier.md](../objects/healing/canary-verifier.md), [heal-event.md](../objects/healing/heal-event.md), [execution-result.md](../objects/healing/execution-result.md) |
| Tool response caching (`responseCache.ts`, `cacheTtlSeconds`, `skipCache`) | [response-cache.md](../objects/runtime/response-cache.md), [tool-spec.md](../objects/blueprint/tool-spec.md), [execute-and-heal.md](../processes/execute-and-heal.md) |
| Live Studio SSE stream (`eventBus.ts`, `GET /api/events`, `subscribeStudioEvents`) | [studio-event-bus.md](../objects/runtime/studio-event-bus.md), [serve-mcp-and-api.md](../processes/serve-mcp-and-api.md), [security-bundle.md](../objects/runtime/security-bundle.md) |
| Encrypted Session Vault, `web2mcp login`, or `auth_expired` | [session-vault.md](../objects/runtime/session-vault.md), [execute-and-heal.md](../processes/execute-and-heal.md), [serve-mcp-and-api.md](../processes/serve-mcp-and-api.md) |
| Drift Alert Webhooks, HMAC signing, or MCP resource notifications | [webhook-notifier.md](../objects/runtime/webhook-notifier.md), [app-settings.md](../objects/runtime/app-settings.md), [serve-mcp-and-api.md](../processes/serve-mcp-and-api.md) |
| Revisions or rollback behavior | [blueprint-revision.md](../objects/healing/blueprint-revision.md), [rollback-revision.md](../processes/rollback-revision.md), [blueprint-store.md](../objects/runtime/blueprint-store.md) |
| LLM providers, OpenRouter routing, or `.env` key fallback | [app-settings.md](../objects/runtime/app-settings.md), [execute-and-heal.md](../processes/execute-and-heal.md) |
| Auth, CORS, `Host` guard, or `POST`-only invoke | [security-bundle.md](../objects/runtime/security-bundle.md), [serve-mcp-and-api.md](../processes/serve-mcp-and-api.md) |
| Drift Lab sites or `v1`–`v4` fixtures | [drift-lab.md](../objects/runtime/drift-lab.md) |
| Standalone portable MCP export & browser `.zip` (`portableExporter.ts`, `zipBuilder.ts`, `web2mcp export`, `ExportPackageModal.tsx`) | [portable-exporter.md](../objects/runtime/portable-exporter.md), [serve-mcp-and-api.md](../processes/serve-mcp-and-api.md) |
| Visual Field Picker & Parent/Child/Undo nudge (`visualPicker.ts`, `/picker/*`, `VisualFieldPickerModal.tsx`) | [visual-picker.md](../objects/runtime/visual-picker.md), [serve-mcp-and-api.md](../processes/serve-mcp-and-api.md), [tool-spec.md](../objects/blueprint/tool-spec.md) |
| Optional MCP Code Mode sandbox (`codeModeSandbox.ts`, `mcpServerFactory.ts`, `httpTransport.ts`, `/code-mode/*`, `ToolPlayground.tsx`) | [code-mode-sandbox.md](../objects/runtime/code-mode-sandbox.md), [serve-mcp-and-api.md](../processes/serve-mcp-and-api.md), [site-blueprint.md](../objects/blueprint/site-blueprint.md) |
| CLI QoL (`doctor.ts`, `clientInstaller.ts`, `src/cli/index.ts`, `scripts/dev-all.ts`, `.env.example`) | [serve-mcp-and-api.md](../processes/serve-mcp-and-api.md), [security-bundle.md](../objects/runtime/security-bundle.md) |
| Any `src/**`, `tests/**`, `scripts/**`, or root JS/TS config file | Remember zero-comments invariant (`tests/no-comments.test.ts`) |

## Outside-In Consumers (Silent External Breakage)

Nothing inside `src/` references these external consumers — check them before changing CLI args, MCP URLs, env var names, or storage layout:

| External consumer | What it depends on | Owning card / source |
|---|---|---|
| **Claude Desktop** (`claude_desktop_config.json`) | Absolute path to `dist/cli/index.js` + `serve-mcp <slug> --data-dir <dir>` (optional `--code-mode`) or `npx web2mcp mcp <url>` generated by `buildMcpClientConfigs`, `web2mcp mcp --print-config`, or `web2mcp install <slug> --client claude` | [serve-mcp-and-api.md](../processes/serve-mcp-and-api.md) (`src/server/mcp/mcpServerFactory.ts:86`, `src/cli/clientInstaller.ts:51`, `src/cli/index.ts:271`) |
| **Exported standalone MCP bundles** (`web2mcp export <slug>`) | Emitted `server.mjs`, `blueprint.json`, `package.json`, `Dockerfile`, `.env.example`, `WEB2MCP_HEADER_*` env vars, and `WEB2MCP_API_TOKEN` | [portable-exporter.md](../objects/runtime/portable-exporter.md) (`src/server/export/portableExporter.ts:1925`) |
| **Cursor / Antigravity** MCP configs | Streamable HTTP URL `http://<host>:<port>/mcp/<slug>[?mode=code]` and optional `Authorization: Bearer <token>` header (`web2mcp install <slug> --client cursor\|antigravity`) | [serve-mcp-and-api.md](../processes/serve-mcp-and-api.md), [code-mode-sandbox.md](../objects/runtime/code-mode-sandbox.md), [security-bundle.md](../objects/runtime/security-bundle.md) |
| **Environment variables & `.env`** | `OPENROUTER_API_KEY`, `GEMINI_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `WEB2MCP_LLM_API_KEY`, `WEB2MCP_API_TOKEN`, `WEB2MCP_SESSION_SECRET`, `WEB2MCP_DATA_DIR`, `WEB2MCP_ALLOWED_ORIGINS`, `WEB2MCP_ALLOWED_HOSTS`, `WEB2MCP_ALLOW_UNAUTHENTICATED_REMOTE`, `WEB2MCP_HEADLESS_NO_SANDBOX`, `HOST`, `PORT`, `PUBLIC_BASE_URL` | [app-settings.md](../objects/runtime/app-settings.md), [session-vault.md](../objects/runtime/session-vault.md), [security-bundle.md](../objects/runtime/security-bundle.md), [blueprint-store.md](../objects/runtime/blueprint-store.md) |
| **Persisted `data/` directory** | `sites.json`, `revisions/<siteId>.json`, `heal-events.json`, `settings.json`, `sessions/<siteId>.enc.json`, `.session-key` | [blueprint-store.md](../objects/runtime/blueprint-store.md), [session-vault.md](../objects/runtime/session-vault.md) |
| **Host `playwright-core` + Edge / Chromium binary** | Dynamically resolved from local or parent `node_modules` and `DEFAULT_EDGE_EXECUTABLE_PATH` (`C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe` on Windows); not listed in `package.json` | [discover-site.md](../processes/discover-site.md) (`src/server/discovery/headlessBrowser.ts:12`) |
