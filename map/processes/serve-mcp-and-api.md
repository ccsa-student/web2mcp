---
type: process
universe: live
status: verified
verified: 2026-12-29
branch: main
description: Boot Express + security + Watchdog + Drift Lab and expose REST, OpenAPI 3.1, Streamable HTTP MCP, and stdio MCP
consumes: [../objects/blueprint/site-blueprint.md, ../objects/runtime/blueprint-store.md, ../objects/runtime/security-bundle.md, ../objects/runtime/drift-lab.md, ../objects/runtime/app-settings.md]
produces: [../objects/healing/execution-result.md]
---

# serve-mcp-and-api

Boots the `web2mcp` server (or stdio MCP runner), enforces inbound security and non-loopback bind rules, and serves every saved `SiteBlueprint` as REST endpoints, an OpenAPI 3.1 document, Streamable HTTP MCP (`/mcp/:slug`), stdio MCP (`web2mcp serve-mcp <slug>`), and the built Studio UI.

## Input → Movement → Output

Input: process environment (`.env` loaded via `loadDotEnv`, `HOST`, `PORT`, `WEB2MCP_DATA_DIR`, `WEB2MCP_API_TOKEN`) and persisted blueprints in `BlueprintStore`.
Movement: `assertSafeBindConfig` validates the bind host, `createApp` wires `SecurityBundle`, `/health`, `/lab`, `/api/v1`, `/api`, `/mcp`, and static `dist/web`, and per-request MCP/REST handlers dynamically load the latest `SiteBlueprint` from `BlueprintStore` so healed versions take effect immediately without restarting.
Output: live HTTP/MCP/OpenAPI responses, client config snippets (`claudeDesktop`, `cursor`, `antigravity`), and clean graceful shutdown of Watchdog + pooled Playwright browser.

## Why this shape

Running MCP Streamable HTTP statelessly (`sessionIdGenerator: undefined`) and re-reading the latest blueprint from `BlueprintStore` on each invocation means self-healed selectors and promoted tools are immediately active for every connected agent without session invalidation. Mounting `security.authMiddleware` directly on `/api`, `/api/v1`, and `/mcp` closes mixed-case path bypasses while keeping `/health`, `/lab/*`, and static UI assets reachable.

## Steps

1. Load `<cwd>/.env` without overwriting existing env vars (`loadDotEnv`, `src/server/store/envLoader.ts:29`) and validate bind safety (`assertSafeBindConfig`, `src/server/middleware/security.ts:110`) in `src/server/index.ts:7-14` or `src/cli/index.ts:44-61`.
2. Instantiate `createBlueprintStore` (`src/server/store/blueprintStore.ts:219`), `createSessionVault` (`src/server/store/sessionVault.ts:236`), `createMcpNotificationHub` (`src/server/mcp/mcpServerFactory.ts:262`), and `createApp` (`src/server/app.ts:96`), mounting `security.middleware` globally and `security.authMiddleware` on `/api/v1`, `/api`, and `/mcp`.
3. Serve clean `POST`-only JSON tool invocation at `/api/v1/:slug/:toolName` (`createV1RestRouter`, `src/server/routes/apiRouter.ts:884`), management + session vault (`/api/sites/:slug/session`) + webhook test (`/api/settings/webhook/test`) + OpenAPI 3.1 (`generateOpenApiSpec`) + client configs (`buildMcpClientConfigs`, `src/server/mcp/mcpServerFactory.ts:82`) on `/api/*`.
4. Serve Streamable HTTP MCP at `/mcp/:slug` (`createMcpHttpRouter`, `src/server/mcp/httpTransport.ts`), registering each `ToolSpec` with Zod v4 schemas (`buildZodInputShape`, `src/server/mcp/mcpServerFactory.ts:50`), live resources `site://<slug>/spec`, `site://<slug>/health`, and `site://<slug>/heal-log` (`createSiteMcpServer`, `src/server/mcp/mcpServerFactory.ts:323`), and pushing `notifications/resources/updated` via `McpNotificationHub.notifySiteUpdated(slug)` on blueprint/heal changes.
5. For Claude Desktop stdio mode, `web2mcp serve-mcp <slug>` runs `runStdioMcp` (`src/server/mcp/stdioRunner.ts`) over `StdioServerTransport`, and `web2mcp login <url-or-slug>` captures encrypted browser sessions into `SessionVault`.
6. Watchdog (`createWatchdogScheduler`, `src/server/watchdog/scheduler.ts:68`) fires HMAC-signed webhooks via `sendDriftWebhook` (`src/server/watchdog/webhookNotifier.ts:35`) on `healed`, `failure`, and `auth_expired`, and `createApp().close()` cleanly stops Watchdog and `closeHeadlessBrowser`.

## If you change this

- **Hits:** `src/server/app.ts`, `src/server/index.ts`, `src/cli/index.ts`, `src/server/routes/apiRouter.ts`, `src/server/mcp/httpTransport.ts`, `src/server/mcp/mcpServerFactory.ts`, `src/server/mcp/stdioRunner.ts`, `src/server/openapi/generator.ts`, `tests/api-and-openapi.test.ts`, `tests/mcp-protocol.test.ts`, `tests/security-and-openrouter.test.ts`
- **Does not hit:** `src/server/discovery/domAnalyzer.ts` or `src/server/healing/tier2Synthesizer.ts`

## Surfaces

| Surface | Role |
|---|---|
| `npm.cmd start` (`src/server/index.ts`) / `web2mcp serve` | HTTP + MCP + Studio UI server |
| `web2mcp serve-mcp <slug>` (`src/server/mcp/stdioRunner.ts`) | stdio MCP server for Claude Desktop |
| `GET /api/sites/:slug/openapi.json` & `/mcp-config` | machine-readable client integration contracts |

## See

- Objects: [security-bundle.md](../objects/runtime/security-bundle.md), [blueprint-store.md](../objects/runtime/blueprint-store.md), [session-vault.md](../objects/runtime/session-vault.md), [webhook-notifier.md](../objects/runtime/webhook-notifier.md), [drift-lab.md](../objects/runtime/drift-lab.md), [site-blueprint.md](../objects/blueprint/site-blueprint.md)
- Source: `src/server/app.ts`
