---
type: object
cluster: runtime
universe: live
status: verified
verified: 2027-01-01
branch: main
entity: src/shared/types.ts
description: Runtime configuration for Tier 3 LLM provider, Watchdog cadence, timeouts, localhost policy, robots.txt and proxies
---

# AppSettings

**Settings** (code: `AppSettings` on disk; `PublicAppSettings` over HTTP) holds the runtime configuration for optional Tier 3 LLM healing, Watchdog scheduling, HTTP timeouts/retries, the `allowLocalhost` default, `respectRobots` and the proxy list.

## Why this shape

Separating `AppSettings` from `PublicAppSettings` guarantees that raw LLM API keys are never returned over HTTP (`maskSettings` strips `apiKey` and emits `hasApiKey`, `apiKeyMasked`, and `apiKeyFromEnv`), while environment-provided keys (`OPENROUTER_API_KEY`, etc.) remain in memory and are never persisted to `data/settings.json`.

## Shape

- LLM config (`LlmProviderConfig`): `provider` (`none` | `openrouter` | `gemini` | `openai` | `anthropic` | `ollama`), `enabled`, `apiKey?`, `model?`, `baseUrl?`, `timeoutMs?`, `reasoningEnabled?`, `providerOnly?`, `allowFallbacks?`
- Webhook config (`WebhookConfig` / `PublicWebhookConfig`): `enabled`, `url?`, `secret?` (masked as `hasSecret` + `secretMasked`), `notifyOnHeal?`, `notifyOnFailure?`, `notifyOnAuthExpired?`
- Public projection (`PublicLlmProviderConfig`): replaces `apiKey` with `hasApiKey`, `apiKeyMasked?`, `apiKeyFromEnv?`
- Runtime knobs: `watchdogIntervalSeconds` (5–86400), `watchdogEnabled`, `allowLocalhost` (default `false`), `defaultTimeoutMs` (1000–120000), `maxRetries` (0–5), `updatedAt`
- `respectRobots` (off by default), **Respect robots.txt**. When on: agents cannot explore branches that robots.txt disallows; an agent's tool call may not lead a tool to a disallowed address other than its own default one; discovery skips disallowed item pages, sitemaps and API descriptions; rules older than 24 hours are read again before an agent explores; rules that were never read are read once at the first tool call of an agent, and if that fails, agents are refused for an hour (`readRules`, `src/server/growth/siteGrower.ts:543`); and a robots.txt that is too long to read whole (over 1,000 rules or 500 KB) closes the site to agents, their tool calls included. Not affected: growth, Playground runs and REST calls by the user, health checks, and a tool whose own address is disallowed, because the user added it (`src/server/growth/robotsPolicy.ts:10-68`)
- `answerInAiApp` (off by default), **Also let me answer in my AI app**: a waiting request is also asked in the AI app, if web2mcp runs over stdio and the app supports questions ([action-request.md](action-request.md))
- `proxies` ([proxy-pool.md](proxy-pool.md)): not in `PublicAppSettings`; read and written only through `/api/proxies`

Citations: `src/shared/types.ts:440-534`, `src/shared/schemas.ts:387-470`, `src/server/store/blueprintStore.ts:181`, `src/server/watchdog/webhookNotifier.ts:35`

## Connected to

- **owns:** `LlmProviderConfig`, `WebhookConfig`, `ProxySettings`
- **owned-by:** [blueprint-store.md](blueprint-store.md) (`data/settings.json`)
- **joins:** `loadDotEnv` (`src/server/store/envLoader.ts:29`) and `resolveEffectiveLlmConfig` (`src/server/healing/tier3LlmHealer.ts:73`) for env-key fallback
- **looks-like-but-is-not:** [security-bundle.md](security-bundle.md) — CORS, Host guard, and `WEB2MCP_API_TOKEN` come from process env / `createApp` options, not `settings.json`.

## If you change this

- **Hits:** `src/shared/schemas.ts:387` (`webhookConfigSchema`, `llmProviderConfigSchema`, `appSettingsSchema`, `updateSettingsRequestSchema`), `src/server/store/blueprintStore.ts` (`updateSettings` baseUrl/secret clearing & masked-placeholder preservation), `src/server/routes/apiRouter.ts:1409-1475` (`GET|PUT /api/settings`, `POST /api/settings/webhook/test`), `src/web/components/SettingsPanel.tsx`
- **Does not hit:** `src/server/discovery/domAnalyzer.ts` or `src/server/lab/driftLabRouter.ts`

## Surfaces

| Surface | Role |
|---|---|
| `blueprintStore.ts` (`getSettings`, `getPublicSettings`, `updateSettings`) | reads / writes `data/settings.json` |
| `apiRouter.ts` (`GET|PUT /api/settings`) | exposes masked `PublicAppSettings` & refreshes Watchdog |
| `tier3LlmHealer.ts` / `jsonHealer.ts` | reads `llm` config + env keys |
| `robotsPolicy.ts`, `publishedSources.ts`, `siteGrower.ts` | read `respectRobots` |
| `mcpServerFactory.ts:393` | reads `answerInAiApp` at each changing call |
| `SettingsPanel.tsx` | edits robots.txt, answering in the AI app, provider presets (`deepseek/deepseek-v4.1-flash-1214`, `moonshotai/kimi-k3.2-flash`), reasoning, watchdog |

## See

- Source: `src/shared/types.ts`
- Env loader: `src/server/store/envLoader.ts`
