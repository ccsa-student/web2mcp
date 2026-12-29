---
type: object
cluster: runtime
universe: live
status: verified
verified: 2026-12-29
branch: main
entity: src/server/routes/eventBus.ts
description: In-memory Server-Sent Events hub broadcasting live StudioEvent frames over GET /api/events
---

# StudioEventBus

A **Live Studio Event Bus** (code: `StudioEventBus`, factory `createStudioEventBus`, payload `StudioEvent`) fans out real-time `site_updated`, `heal_event`, `pending_heal`, `watchdog_result`, and `auth_expired` events over Server-Sent Events (`GET /api/events`).

## Why this shape

Pushing live events over a lightweight SSE endpoint eliminates blind polling in Studio UI so background Watchdog heals, pending approval proposals, and `auth_expired` alerts surface immediately as toasts and refresh `HealTimeline` and the site list, while sharing a single `.unref()` heartbeat timer that stops automatically when zero clients are connected.

## Shape

- Event contract: `StudioEvent` (`id`, `type: 'site_updated' | 'heal_event' | 'pending_heal' | 'watchdog_result' | 'auth_expired'`, `siteSlug?`, `siteId?`, `toolName?`, `timestamp`, `summary`, `data?`)
- Bus methods: `emit(event)` (writes `id:` + JSON `data:` SSE frames), `attachSseHandler(req, res)` (sets SSE headers, writes `: connected\n\n`, registers idempotent `close`/`error` cleanup), `getClientCount()`, `closeAll()` (called by `createApp().close()`)
- Heartbeat: single shared 25s interval (`options.heartbeatMs`), `.unref()`'d and cleared whenever `clients.size === 0`

Citations: `src/server/routes/eventBus.ts:4-112`, `src/shared/types.ts:461-478`, `src/server/routes/apiRouter.ts:340`, `src/server/app.ts:103`

## Connected to

- **owns:** active SSE `Response` client set and shared heartbeat timer
- **owned-by:** `Web2McpApp` (`src/server/app.ts:103`)
- **joins:** [security-bundle.md](security-bundle.md) (`GET /api/events` inherits `/api` Bearer auth, CORS, and `Host` guard), [heal-event.md](../healing/heal-event.md) (`heal_event` & `pending_heal` notifications)
- **looks-like-but-is-not:** `McpNotificationHub` (`src/server/mcp/mcpServerFactory.ts:274`) — `McpNotificationHub` pushes JSON-RPC `notifications/resources/updated` to MCP clients; `StudioEventBus` pushes `StudioEvent` SSE frames to Studio UI and HTTP subscribers.

## If you change this

- **Hits:** `src/server/routes/eventBus.ts`, `src/server/routes/apiRouter.ts:340` (`GET /api/events` and `emit` calls on discover/invoke/approve/reject/rollback), `src/server/watchdog/scheduler.ts`, `src/server/app.ts` (`eventBus` export + `closeAll()` in `close()`), `src/web/api/client.ts` (`subscribeStudioEvents`), `src/web/App.tsx`, `tests/healing-trust.test.ts`
- **Does not hit:** `src/server/healing/healingEngine.ts` or `src/server/store/blueprintStore.ts` (events are emitted at router and watchdog boundaries)

## Surfaces

| Surface | Role |
|---|---|
| `GET /api/events` (`src/server/routes/apiRouter.ts:340`) | attaches SSE clients behind `/api` auth & CORS middleware |
| `apiRouter.ts` & `scheduler.ts` | emits `site_updated`, `heal_event`, `pending_heal`, `watchdog_result`, `auth_expired` |
| `subscribeStudioEvents` (`src/web/api/client.ts`) & `App.tsx` | parses SSE stream with Bearer auth & bounded reconnect, refreshes views & shows toasts |
| `createApp().close()` (`src/server/app.ts:242`) | calls `eventBus.closeAll()` for clean shutdown |

## See

- Source: `src/server/routes/eventBus.ts`
- Process: [serve-mcp-and-api.md](../../processes/serve-mcp-and-api.md)
