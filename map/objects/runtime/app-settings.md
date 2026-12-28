---
type: object
cluster: runtime
universe: live
status: verified
verified: 2026-12-28
branch: main
entity: src/shared/types.ts
description: Runtime configuration for Tier 3 LLM provider, Watchdog cadence, timeouts, and localhost policy
---

# AppSettings

**Settings** (code: `AppSettings` on disk; `PublicAppSettings` over HTTP) holds the runtime configuration for optional Tier 3 LLM healing, Watchdog scheduling, HTTP timeouts/retries, and the `allowLocalhost` default.

## Why this shape

Separating `AppSettings` from `PublicAppSettings` guarantees that raw LLM API keys are never returned over HTTP (`maskSettings` strips `apiKey` and emits `hasApiKey`, `apiKeyMasked`, and `apiKeyFromEnv`), while environment-provided keys (`OPENROUTER_API_KEY`, etc.) remain in memory and are never persisted to `data/settings.json`.

## Shape

- LLM config (`LlmProviderConfig`): `provider` (`none` | `openrouter` | `gemini` | `openai` | `anthropic` | `ollama`), `enabled`, `apiKey?`, `model?`, `baseUrl?`, `timeoutMs?`, `reasoningEnabled?`, `providerOnly?`, `allowFallbacks?`
- Public projection (`PublicLlmProviderConfig`): replaces `apiKey` with `hasApiKey`, `apiKeyMasked?`, `apiKeyFromEnv?`
- Runtime knobs: `watchdogIntervalSeconds` (5–86400), `watchdogEnabled`, `allowLocalhost` (default `false`), `defaultTimeoutMs` (1000–120000), `maxRetries` (0–5), `updatedAt`

Citations: `src/shared/types.ts:285-315`, `src/shared/schemas.ts:247-272`, `src/server/store/blueprintStore.ts:99-139`, `src/server/healing/tier3LlmHealer.ts:43-96`

## Connected to

- **owns:** `LlmProviderConfig`
- **owned-by:** [blueprint-store.md](blueprint-store.md) (`data/settings.json`)
- **joins:** `loadDotEnv` (`src/server/store/envLoader.ts:29`) and `resolveEffectiveLlmConfig` (`src/server/healing/tier3LlmHealer.ts:73`) for env-key fallback
- **looks-like-but-is-not:** [security-bundle.md](security-bundle.md) — CORS, Host guard, and `WEB2MCP_API_TOKEN` come from process env / `createApp` options, not `settings.json`.

## If you change this

- **Hits:** `src/shared/schemas.ts:256` (`llmProviderConfigSchema`, `appSettingsSchema`, `updateSettingsRequestSchema`), `src/server/store/blueprintStore.ts:555` (`updateSettings` baseUrl clearing & key handling), `src/server/routes/apiRouter.ts:615` (`GET|PUT /api/settings` masked-placeholder guard), `src/server/healing/tier3LlmHealer.ts:73`, `src/web/components/SettingsPanel.tsx`
- **Does not hit:** `src/server/discovery/domAnalyzer.ts` or `src/server/lab/driftLabRouter.ts`

## Surfaces

| Surface | Role |
|---|---|
| `blueprintStore.ts` (`getSettings`, `getPublicSettings`, `updateSettings`) | reads / writes `data/settings.json` |
| `apiRouter.ts` (`GET|PUT /api/settings`) | exposes masked `PublicAppSettings` & refreshes Watchdog |
| `tier3LlmHealer.ts` / `jsonHealer.ts` | reads `llm` config + env keys |
| `SettingsPanel.tsx` | edits provider presets (`deepseek/deepseek-v4.1-flash-1214`, `moonshotai/kimi-k3.2-flash`), reasoning, watchdog |

## See

- Source: `src/shared/types.ts`
- Env loader: `src/server/store/envLoader.ts`
