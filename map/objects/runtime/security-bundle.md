---
type: object
cluster: runtime
universe: live
status: verified
verified: 2027-01-02
branch: main
entity: src/server/middleware/security.ts
description: Loopback CORS, DNS-rebinding Host guard, timing-safe Bearer/API-key auth, and non-loopback bind safety
---

# SecurityBundle

The **Security Layer** (code: `SecurityBundle`, factory `createSecurityBundle`, bind check `assertSafeBindConfig`) enforces loopback CORS, DNS-rebinding `Host` validation, optional static token authentication (`WEB2MCP_API_TOKEN`), and non-loopback bind safety.

## Why this shape

`web2mcp` runs locally by default with powerful outbound fetch and Playwright capabilities. Checking `Host` on loopback, rejecting foreign `Origin` headers with `403`, mounting `authMiddleware` directly on `/api`, `/api/v1`, and `/mcp` (case-insensitively), and failing fast on non-loopback binds without auth prevents browser DNS-rebinding and CSRF attacks while keeping `/health`, `/lab/*`, and static `dist/web` assets accessible for the Studio UI's **Unlock Studio** modal.

## Shape

- Status (`SecurityStatus`): `authRequired: boolean`, `corsPolicy: 'loopback' | 'custom'`, `hostGuardEnabled: boolean`
- Middleware pair:
  - `middleware`: global `Host` guard (`403`), loopback/custom `Origin` CORS (`403` on foreign preflight or protected paths), and case-insensitive token check on `/api*` and `/mcp*`
  - `authMiddleware`: router-mounted SHA-256 + `crypto.timingSafeEqual` check on `Authorization: Bearer <token>` or `X-API-Key: <token>` (`401 { error: 'Unauthorized', authRequired: true }`)
- Startup guard: `assertSafeBindConfig(host, env)` throws if `!isLoopbackHost(host)` without `WEB2MCP_API_TOKEN` or `WEB2MCP_ALLOW_UNAUTHENTICATED_REMOTE=true`
- **Limit:** the token says who may reach web2mcp, not who is asking. AI apps connected over HTTP hold the same token as Studio, so any of them, or any program on the computer, could answer a [request](action-request.md)

Citations: `src/server/middleware/security.ts:6-25`, `src/server/middleware/security.ts:115-221`, `src/server/app.ts:210-273`, `src/server/index.ts:14`

## Connected to

- **owns:** `SecurityStatus`
- **owned-by:** `createApp` (`src/server/app.ts:217`)
- **joins:** `buildMcpClientConfigs` (`src/server/mcp/mcpServerFactory.ts:118` — emits redacted `Bearer <YOUR_WEB2MCP_API_TOKEN>` header when `authEnabled`)
- **looks-like-but-is-not:** the guard inside an exported `server.mjs`, which is its own copy of these rules for `/mcp` ([portable-exporter.md](portable-exporter.md)); outbound SSRF protection (`assertSafeUrl` / `assertSafeResolvedUrl` in `src/server/discovery/fetcher.ts:311-374`) — `SecurityBundle` protects inbound HTTP requests to `web2mcp`; `fetcher.ts` protects outbound fetches from `web2mcp`.

## If you change this

- **Hits:** `src/server/app.ts:217-273`, `src/server/index.ts:14`, `src/cli/index.ts:270`, `src/server/routes/apiRouter.ts:1204` (`/mcp-config`), `src/server/routes/apiRouter.ts:1563` (`/runtime/status`), `src/web/api/client.ts`, `src/web/App.tsx` (**Unlock Studio** modal)
- **Does not hit:** `src/server/healing/*` or `src/server/discovery/*`

## Surfaces

| Surface | Role |
|---|---|
| `src/server/app.ts:221` | mounts `security.middleware` globally & `security.authMiddleware` on `/api/v1`, `/api/requests`, `/api`, `/mcp` |
| `GET /health` & `GET /api/runtime/status` | reports `SecurityStatus` (`authRequired`, `corsPolicy`, `hostGuardEnabled`) |
| `src/web/App.tsx` & `SettingsPanel.tsx` | prompts for token on `401` and displays **Security & Access** status |

## See

- Source: `src/server/middleware/security.ts`
- Tests: `tests/security-and-openrouter.test.ts`, `tests/review-remediation.test.ts`
