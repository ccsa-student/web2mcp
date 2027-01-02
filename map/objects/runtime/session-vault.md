---
type: object
cluster: runtime
universe: live
status: verified
verified: 2027-01-02
branch: main
entity: src/server/store/sessionVault.ts
description: AES-256-GCM encrypted local Playwright storageState vault with RFC 6265 cookie scoping
---

# SessionVault

The **Session Vault** (code: `SessionVault`, factory `createSessionVault`) stores per-site Playwright `storageState` cookies and origins encrypted at rest (`<dataDir>/sessions/<safeSiteId>.enc.json`) using AES-256-GCM and enforces strict RFC 6265 domain/path/expiry/secure scoping when building outbound `Cookie` headers.

## Why this shape

Authenticated websites require browser cookies without leaking credentials onto disk in plaintext or across origins. Deriving keys via `crypto.scryptSync` from `WEB2MCP_SESSION_SECRET` or an atomic `0o600` `<dataDir>/.session-key` file keeps secrets local, while returning metadata-only `SessionStatus` over HTTP guarantees cookie values are never exposed to the Studio UI.

## Shape

- Files under `dataDir`: `sessions/<safeSiteId>.enc.json` (AES-256-GCM envelope with AAD `web2mcp:session:v1:<safeId>`), `.session-key` (`0o600`)
- Methods: `saveSession`, `loadSession`, `getSessionStatus` (metadata-only `SessionStatus`), `deleteSession`, `buildCookieHeaderForUrl` (RFC 6265 domain/path/expiry/secure matching)

Citations: `src/shared/types.ts:460-466`, `src/server/store/sessionVault.ts:30-38`, `src/server/store/sessionVault.ts:237-481`

## Connected to

- **owns:** encrypted `PlaywrightStorageState` files per site
- **owned-by:** `createApp` (`src/server/app.ts:142`) and CLI `web2mcp login` (`src/cli/index.ts`)
- **joins:** [site-blueprint.md](../blueprint/site-blueprint.md) (by `siteId` and `requiresAuth`), `authGuard.ts` (`src/server/healing/authGuard.ts:46-138`)
- **looks-like-but-is-not:** [blueprint-store.md](blueprint-store.md) — `BlueprintStore` persists public JSON blueprints; `SessionVault` stores encrypted credentials separately.

## If you change this

- **Hits:** `src/server/healing/authGuard.ts`, `src/server/routes/apiRouter.ts:1120-1183` (`GET|PUT|DELETE /api/sites/:slug/session`), `src/cli/index.ts` (`web2mcp login`), `tests/v3-pillars.test.ts`
- **Does not hit:** `src/server/discovery/domAnalyzer.ts` or `src/server/lab/driftLabRouter.ts`

## Surfaces

| Surface | Role |
|---|---|
| `web2mcp login <url-or-slug>` (`src/cli/index.ts`) | captures visible browser login & writes encrypted session |
| `createSessionRecorder` (`src/server/discovery/sessionRecorder.ts`) | saves the login of a recording window when the user agrees |
| `GET/PUT/DELETE /api/sites/:slug/session` (`src/server/routes/apiRouter.ts:1120-1183`) | metadata inspection, upload, and clear |
| `executeTool` / `authGuard.ts` (`src/server/healing/authGuard.ts:46`) | reads cookies & detects `auth_expired` without mutating blueprints |
| `BlueprintInspector.tsx` | displays `SessionStatus` card & clear confirmation |

## See

- Source: `src/server/store/sessionVault.ts`
- Auth guard: `src/server/healing/authGuard.ts`
- Tests: `tests/v3-pillars.test.ts`
