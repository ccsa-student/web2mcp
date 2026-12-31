---
type: object
cluster: runtime
universe: live
status: verified
verified: 2026-12-31
branch: main
entity: src/server/watchdog/webhookNotifier.ts
description: SSRF-guarded HMAC-SHA256 drift alert webhook dispatcher for Watchdog and Settings test pings
---

# WebhookNotifier

The **Drift Alert Webhook** dispatcher (code: `sendDriftWebhook`, payload `DriftWebhookPayload`) sends signed JSON alerts (`healed`, `failure`, `auth_expired`, `test`) from the Watchdog scheduler and Settings test endpoint with DNS-resolved SSRF protection and `X-Web2MCP-Signature: sha256=<hmac>`.

## Why this shape

User-configured webhook URLs are a classic SSRF vector. Validating every target via `assertSafeResolvedUrl` (blocking private/metadata ranges unless `allowLocalhost` is explicitly opted in for tests), rejecting HTTP `3xx` redirects (`redirect: 'manual'`), enforcing a 5s timeout, and catching all transport errors ensures alert delivery can never crash Watchdog or probe internal networks.

## Shape

- Event types (`DriftWebhookEventType`): `'healed' | 'failure' | 'auth_expired' | 'test'`
- Config (`WebhookConfig` / `PublicWebhookConfig`): `enabled`, `url?`, `secret?` (masked as `hasSecret` + `secretMasked`), `notifyOnHeal`, `notifyOnFailure`, `notifyOnAuthExpired`
- Delivery: `POST` JSON, `X-Web2MCP-Signature: sha256=<hex>` when `secret` is set, 5s timeout, manual redirect rejection

Citations: `src/shared/types.ts:454-466`, `src/server/watchdog/webhookNotifier.ts:5-120`, `src/server/watchdog/scheduler.ts:474-525`

## Connected to

- **owns:** outbound HMAC-signed webhook HTTP requests
- **owned-by:** `createWatchdogScheduler` (`src/server/watchdog/scheduler.ts:147`) and `POST /api/settings/webhook/test` (`src/server/routes/apiRouter.ts:1405`)
- **joins:** [app-settings.md](app-settings.md) (`settings.webhook`)
- **looks-like-but-is-not:** `McpNotificationHub` (`src/server/mcp/mcpServerFactory.ts:362`) — MCP notifications push `notifications/resources/updated` over connected MCP transports; webhooks push HTTP POSTs to external alerting endpoints.

## If you change this

- **Hits:** `src/server/watchdog/scheduler.ts:474-525`, `src/server/routes/apiRouter.ts:1405-1437`, `src/server/store/blueprintStore.ts:169` (`maskSettings`), `src/web/components/SettingsPanel.tsx`, `tests/v3-pillars.test.ts`
- **Does not hit:** `src/server/healing/healingEngine.ts` or `src/server/discovery/discoverSite.ts`

## Surfaces

| Surface | Role |
|---|---|
| `scheduler.ts:474-525` | fires on `healed`, `failure`, and `auth_expired` |
| `POST /api/settings/webhook/test` (`src/server/routes/apiRouter.ts:1405`) | sends `test` ping using saved or override config |
| `SettingsPanel.tsx` | configures URL, masked secret, toggles, and Send Test Ping |

## See

- Source: `src/server/watchdog/webhookNotifier.ts`
- Tests: `tests/v3-pillars.test.ts`
