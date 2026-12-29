# web2mcp System Map — Catalog

Walkable map of `web2mcp` nouns, verbs, and change impacts. Source code under `src/` is the source of truth; cards cite `path:line` and never duplicate specs.

## Product Name ↔ Code Name Collisions

| Product / UI / README term | Actual code / type / path |
|---|---|
| **Drift Lab** | `src/server/lab/driftLabRouter.ts` + `labFixtures.ts` + `labTemplates.ts` + `labSpaAndAuthTemplates.ts` (`/lab/shop`, `/lab/jobs`, `/lab/spa`, `/lab/spa/graphql`, `/lab/auth`) |
| **Studio UI** | `src/web/` (React + Vite + Tailwind app, built to `dist/web/`) |
| **Direct JSON API / GraphQL / POST API** | `ToolSpec.sourceMode === 'json_api'` (`isGraphql`, `requestBodyTemplate` in `src/shared/types.ts`, `src/server/discovery/apiPromoter.ts`) |
| **Action Macro** | `ToolSpec.kind === 'action'` (`src/server/discovery/actionRunner.ts`, `src/server/healing/actionExecutor.ts`) |
| **Session Vault** | `createSessionVault` (`src/server/store/sessionVault.ts`, `src/server/healing/authGuard.ts`, `web2mcp login`) |
| **Canary Verified / Rejected** | `verifyHealCanary` (`src/server/healing/canaryVerifier.ts`, `HealEvent.canaryPassed`) |
| **Drift Alert Webhooks** | `sendDriftWebhook` (`src/server/watchdog/webhookNotifier.ts`, `POST /api/settings/webhook/test`) |
| **Tier 2.5** (Endpoint Rediscovery) | `runTier25EndpointRediscovery` in `src/server/healing/jsonHealer.ts` |
| **Clean REST Alias** | `createV1RestRouter` (`/api/v1/:slug/:toolName`) in `src/server/routes/apiRouter.ts` |
| **Unlock Studio** modal | `WEB2MCP_API_TOKEN` auth gate (`src/server/middleware/security.ts`, `src/web/App.tsx`) |
| **Using env key** pill | `PublicLlmProviderConfig.apiKeyFromEnv` (`src/server/store/blueprintStore.ts`, `src/server/store/envLoader.ts`) |
| **Hybrid Fallback** | `ToolSpec.fallbackToolName` JSON-to-DOM fallback in `src/server/healing/healingEngine.ts` |
| **Instant MCP CLI** | `web2mcp mcp <url>` (`src/cli/index.ts:271`, `McpClientConfigs.instantCommand` in `src/server/mcp/mcpServerFactory.ts:27`) |
| **Export Standalone MCP / Download .zip** | `buildPortableExportBundle` / `writePortableExportToDir` (`src/server/export/portableExporter.ts`), `buildZipBytes` (`src/web/utils/zipBuilder.ts`), `ExportPackageModal.tsx`, `web2mcp export <slug>` |
| **Visual Field Picker** (with Parent/Child/Undo nudge) | `capturePickerSnapshot` / `previewPickerSelector` (`src/server/discovery/visualPicker.ts`, `VisualFieldPickerModal.tsx`) |
| **MCP Code Mode** (`describe_tools` + `execute_code`) | `executeCodeModeScript` / `generateCodeModeSdkTypes` (`src/server/mcp/codeModeSandbox.ts`, `SiteBlueprint.mcpCodeMode`, `/mcp/:slug?mode=code`, `ToolPlayground.tsx`) |
| **Command Palette** (`Ctrl+K` / `Cmd+K`) | `CommandPalette.tsx` (`src/web/components/CommandPalette.tsx`, wired in `src/web/App.tsx` & `Sidebar.tsx`) |
| **CLI Doctor & Client Installer** | `runDoctorChecks` (`src/cli/doctor.ts`), `installMcpClientConfig` (`src/cli/clientInstaller.ts`), `web2mcp doctor\|list\|status\|install` |
| **Heal Policy** (`Auto-Heal` / `Propose Only` / `Off`) | `SiteBlueprint.healPolicy` (`src/shared/types.ts:3`), `approvePendingHeal` / `rejectPendingHeal` (`src/server/store/blueprintStore.ts:627-745`), `POST /api/sites/:slug/heals/:eventId/approve\|reject` |
| **Before vs. After Sample Data** | `compactHealSamples` (`src/server/healing/healOrchestrator.ts:116`), `HealEvent.beforeSamples` / `afterSamples`, `HealTimeline.tsx` |
| **Response Cache / Bypass Cache** | `ToolResponseCache` (`src/server/healing/responseCache.ts`), `ToolSpec.cacheTtlSeconds`, `skipCache`, `ExecutionResult.cached` / `cacheAgeMs` |
| **Live Studio SSE Events** | `StudioEventBus` (`src/server/routes/eventBus.ts`), `GET /api/events`, `subscribeStudioEvents` (`src/web/api/client.ts`) |

## 2-Hop Routing

| If you need to understand… | Open |
|---|---|
| What a change will hit (and external consumers) | [effects/CONTEXT.md](effects/CONTEXT.md) |
| Blueprints, tools, field recipes, captured XHR APIs | [objects/blueprint/_index.md](objects/blueprint/_index.md) |
| Heal events, execution envelopes, immutable revisions | [objects/healing/_index.md](objects/healing/_index.md) |
| Settings, JSON persistence store, security, Drift Lab | [objects/runtime/_index.md](objects/runtime/_index.md) |
| Discovery, healing execution, MCP/REST serving, promotion, rollback | [processes/_index.md](processes/_index.md) |
| How to walk, universes, and rebuild/verify scripts | [CONTEXT.md](CONTEXT.md) |
| Card schema and verification rules | [_meta/schema.md](_meta/schema.md) |
