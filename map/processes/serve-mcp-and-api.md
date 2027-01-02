---
type: process
universe: live
status: verified
verified: 2027-01-02
branch: main
description: Boot Express + security + Watchdog + Drift Lab and expose REST, OpenAPI 3.1, Streamable HTTP & stdio MCP (Standard + Code Mode), CLI QoL tools, visual picker, and portable export
consumes: [../objects/blueprint/site-blueprint.md, ../objects/runtime/blueprint-store.md, ../objects/runtime/security-bundle.md, ../objects/runtime/drift-lab.md, ../objects/runtime/app-settings.md, ../objects/runtime/portable-exporter.md, ../objects/runtime/visual-picker.md, ../objects/runtime/code-mode-sandbox.md, ../objects/runtime/response-cache.md, ../objects/runtime/studio-event-bus.md, ../objects/runtime/proxy-pool.md, ../objects/runtime/header-privacy.md]
produces: [../objects/healing/execution-result.md, ../objects/runtime/action-request.md]
---

# serve-mcp-and-api

Boots the `unlatch` server (or instant/saved stdio MCP runner), enforces inbound security and non-loopback bind rules, and serves every saved `SiteBlueprint` as REST endpoints, an OpenAPI 3.1 document, Streamable HTTP MCP (`/mcp/:slug`), stdio MCP (`unlatch mcp <url>` / `unlatch serve-mcp <slug>`), standalone portable exports (`unlatch export <slug>`), Visual Field Picker snapshot/preview APIs, and the built Studio UI.

## Input → Movement → Output

Input: process environment (`.env` loaded via `loadDotEnv`, `HOST`, `PORT`, `UNLATCH_DATA_DIR`, `UNLATCH_API_TOKEN`) and persisted blueprints in `BlueprintStore`.
Movement: `assertSafeBindConfig` validates the bind host, `createApp` wires `SecurityBundle`, `/health`, `/lab`, `/api/v1`, `/api`, `/mcp`, and static `dist/web`, and per-request MCP/REST handlers dynamically load the latest `SiteBlueprint` from `BlueprintStore` so healed versions take effect immediately without restarting.
Output: live HTTP/MCP/OpenAPI responses, client config snippets (`claudeDesktop`, `cursor`, `antigravity`), and clean graceful shutdown of Watchdog + pooled Playwright browser.

## Why this shape

Running MCP Streamable HTTP statelessly (`sessionIdGenerator: undefined`) and re-reading the latest blueprint from `BlueprintStore` on each invocation means self-healed selectors and promoted tools are immediately active for every connected agent without session invalidation. Mounting `security.authMiddleware` directly on `/api`, `/api/v1`, and `/mcp` closes mixed-case path bypasses while keeping `/health`, `/lab/*`, and static UI assets reachable.

## Steps

1. Load `<cwd>/.env` without overwriting existing env vars (`loadDotEnv`, `src/server/store/envLoader.ts:37`) and validate bind safety (`assertSafeBindConfig`, `src/server/middleware/security.ts:115`) in `src/server/index.ts:7-14` or `src/cli/index.ts:266-297`.
2. Instantiate `createBlueprintStore` (`src/server/store/blueprintStore.ts:268`), `createSessionVault` (`src/server/store/sessionVault.ts:238`), `createMcpNotificationHub` (`src/server/mcp/mcpServerFactory.ts:463`), `createStudioEventBus` (`src/server/routes/eventBus.ts:15`), and `createApp` (`src/server/app.ts:141`), mounting `security.middleware` globally and `security.authMiddleware` on `/api/v1`, `/api`, and `/mcp`.
3. Serve live SSE at `GET /api/events` (`StudioEventBus.attachSseHandler`), clean `POST`-only JSON tool invocation at `/api/v1/:slug/:toolName` (accepting `skipCache`; the management invoke also takes `acceptChange`), management + heal proposal approval/rejection (`POST /api/sites/:slug/heals/:eventId/approve|reject`) + session vault (`/api/sites/:slug/session`) + webhook test (`/api/settings/webhook/test`) + OpenAPI 3.1 (`generateOpenApiSpec`) + client configs (`buildMcpClientConfigs`, respecting `codeMode`; `instantCommand` runs this installation while the npm package is not published) + Code Mode REST endpoints (`GET /api/sites/:slug/code-mode/sdk.d.ts`, `POST /api/sites/:slug/code-mode/execute`) + portable export (`GET /api/sites/:slug/export-bundle`) + Visual Field Picker (`POST /api/sites/:slug/picker/snapshot` and `/preview-selector`) on `/api/*`. The Map tab uses `/api/sites/:slug/tree/*`, `/published`, `/recording`, `/scripts` and `/apis` (`src/server/routes/apiRouter.ts:831-970`); Settings uses `/api/proxies` (`src/server/routes/apiRouter.ts:1488-1561`). `/api/v1` and OpenAPI contain only live tools, and answers pass through [header-privacy.md](../objects/runtime/header-privacy.md).
   Calling a tool that changes the site answers `202` with a request and the address to check it (`src/server/routes/apiRouter.ts:386-391`). `/api/requests` lists, shows, answers and clears requests (`src/server/requests/requestRouter.ts`, mounted at `src/server/app.ts:259`). OpenAPI describes such a tool with `202` only (`src/server/openapi/generator.ts:326`).
4. Serve Streamable HTTP MCP at `/mcp/:slug` (`createMcpHttpRouter`, `src/server/mcp/httpTransport.ts:29`, supporting `?mode=code` and `?mode=standard` overrides), registering either individual Zod v4 tools (`buildZodInputShape`, `src/server/mcp/mcpServerFactory.ts:86`) or Code Mode `describe_tools` + `execute_code`, which runs each script in its own process ([code-mode-sandbox.md](../objects/runtime/code-mode-sandbox.md)) (`registerCodeModeTools`, `src/server/mcp/mcpServerFactory.ts:516`), `explore_page` in both modes unless agent growth is off (`agentTools`, `src/server/mcp/mcpServerFactory.ts:260`; see [grow-site.md](grow-site.md)), a note on `trust` on the descriptions of reading tools (`TRUST_NOTE`), changing tools in both modes with MCP hints and `check_request` beside them, live resources `site://<slug>/spec`, `site://<slug>/health`, `site://<slug>/heal-log`, and `site://<slug>/sdk.d.ts` (`createSiteMcpServer`, `src/server/mcp/mcpServerFactory.ts:633`), and pushing `notifications/resources/updated` and `notifications/tools/list_changed` via `McpNotificationHub.notifySiteUpdated(slug)` on blueprint/heal changes.
5. For CLI & stdio MCP mode, `unlatch mcp <url>` (`src/cli/index.ts:381`) auto-discovers (or reuses cached blueprints with optional `SessionVault` cookies), supports `--print-config` and `--code-mode` (`--print-config` prints a `local` entry, and an `npx` entry only once the package is published, `buildPrintConfig`, `src/cli/clientInstaller.ts:163`), and runs `runStdioMcp` (`src/server/mcp/stdioRunner.ts`) over `StdioServerTransport`; `unlatch serve-mcp <slug> [--code-mode]` serves an existing slug; `unlatch export <slug>` (`src/cli/index.ts:461`) writes a standalone package via `writePortableExportToDir`; `unlatch invoke --accept` takes the current answer as right, and `--at <YYYY-MM-DD>` reads the Internet Archive copy (`src/server/archive/waybackArchive.ts`, `archivedRun.ts`; `UNLATCH_ARCHIVE_URL` replaces the archive address; `tests/archived-copies.test.ts`); `unlatch invoke` on a changing tool creates a request and waits up to 45 seconds (`src/cli/index.ts:769-776`); `unlatch login <url-or-slug>` captures encrypted browser sessions into `SessionVault`; and QoL commands `unlatch doctor [--json]`, `unlatch list [--json]`, `unlatch status [slug] [--json]`, and `unlatch install <slug> --client claude|cursor|antigravity [--mode stdio|http|instant] [--code-mode] [--dry-run]` (`src/cli/doctor.ts`, `src/cli/clientInstaller.ts`) verify environments and safely merge client MCP configs with `.bak` backups. `install` prints only its own entry, never the other servers in the file, and says nothing of the text of a config that is not valid JSON (`src/cli/clientInstaller.ts:272`). The npm package is `unlatch`; while `NPM_PACKAGE_PUBLISHED` (`src/shared/npmPackage.ts`) is `false`, `npxCommand` (`src/shared/commands.ts:3`) gives no npx command and the local CLI is used. `commandLine` (`src/shared/commands.ts:7`) quotes the command that Studio shows to copy.
6. Watchdog (`createWatchdogScheduler`, `src/server/watchdog/scheduler.ts:169`) runs the tools that read, tests searches with a known item, takes another example when the saved item is gone, and counts a `warning` as `degraded`. It fires HMAC-signed webhooks via `sendDriftWebhook` (`src/server/watchdog/webhookNotifier.ts:35`) and emits live `StudioEventBus` frames on `healed`, `pending_heal`, `failure`, `auth_expired`, and `watchdog_result`; `createApp().close()` cleanly stops Watchdog, finishes a request that is being sent (`requests.idle()`; `stdioRunner.ts:132` does the same), ends a running recording, calls `eventBus.closeAll()`, and calls `closeHeadlessBrowser`.

## If you change this

- **Hits:** `src/server/app.ts`, `src/server/index.ts`, `src/cli/index.ts`, `src/cli/doctor.ts`, `src/cli/clientInstaller.ts`, `src/server/routes/apiRouter.ts`, `src/server/mcp/httpTransport.ts`, `src/server/mcp/mcpServerFactory.ts`, `src/server/mcp/codeModeSandbox.ts`, `src/server/mcp/stdioRunner.ts`, `src/server/export/portableExporter.ts`, `src/server/discovery/visualPicker.ts`, `src/server/openapi/generator.ts`, `src/server/requests/requestRouter.ts`, `src/shared/commands.ts`, `src/shared/npmPackage.ts`, `tests/api-and-openapi.test.ts`, `tests/mcp-protocol.test.ts`, `tests/security-and-openrouter.test.ts`, `tests/pillar3-ux.test.ts`, `tests/qol-and-codemode.test.ts`, `tests/code-mode-sandbox.test.ts`, `tests/npm-package.test.ts`
- **Does not hit:** `src/server/discovery/domAnalyzer.ts` or `src/server/healing/tier2Synthesizer.ts`

## Surfaces

| Surface | Role |
|---|---|
| `npm.cmd start` (`src/server/index.ts`) / `unlatch serve` / `npm.cmd run dev:all` | HTTP + MCP + Studio UI server (or unified dev server + Vite runner) |
| `unlatch mcp <url> [--code-mode]` / `unlatch serve-mcp <slug> [--code-mode]` | instant discover-and-serve or saved-slug stdio MCP server |
| `unlatch doctor` / `list` / `status` / `install <slug> --client ...` | environment diagnostics, site inventory, and safe client MCP config installation |
| `/mcp/:slug[?mode=code\|standard]` & `/api/sites/:slug/code-mode/*` | Streamable HTTP MCP (Standard or Code Mode) and REST Code Mode SDK/runner |
| `unlatch export <slug>` & `GET /api/sites/:slug/export-bundle` | standalone portable Node.js MCP package export (CLI dir or browser `.zip`) |
| `POST /api/sites/:slug/picker/snapshot` & `/preview-selector` | Visual Field Picker sanitized snapshot & selector preview |
| `/api/requests`, `check_request` | what waits for the user's answer, and what became of it |
| `GET /api/sites/:slug/openapi.json` & `/mcp-config` | machine-readable client integration contracts |

## See

- Objects: [action-request.md](../objects/runtime/action-request.md), [security-bundle.md](../objects/runtime/security-bundle.md), [blueprint-store.md](../objects/runtime/blueprint-store.md), [session-vault.md](../objects/runtime/session-vault.md), [webhook-notifier.md](../objects/runtime/webhook-notifier.md), [response-cache.md](../objects/runtime/response-cache.md), [studio-event-bus.md](../objects/runtime/studio-event-bus.md), [portable-exporter.md](../objects/runtime/portable-exporter.md), [visual-picker.md](../objects/runtime/visual-picker.md), [code-mode-sandbox.md](../objects/runtime/code-mode-sandbox.md), [drift-lab.md](../objects/runtime/drift-lab.md), [proxy-pool.md](../objects/runtime/proxy-pool.md), [header-privacy.md](../objects/runtime/header-privacy.md), [site-blueprint.md](../objects/blueprint/site-blueprint.md)
- Source: `src/server/app.ts`
