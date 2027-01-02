# unlatch System Map — Catalog

Walkable map of `unlatch` nouns, verbs, and change impacts. Source code under `src/` is the source of truth; cards cite `path:line` and never duplicate specs.

## Product Name ↔ Code Name Collisions

| Product / UI / README term | Actual code / type / path |
|---|---|
| **Drift Lab** | `src/server/lab/driftLabRouter.ts` + `labFixtures.ts` + `labTemplates.ts` + `labSpaAndAuthTemplates.ts` (`/lab/shop`, `/lab/jobs`, `/lab/spa`, `/lab/spa/graphql`, `/lab/auth`) |
| **Studio UI** | `src/web/` (React + Vite + Tailwind app, built to `dist/web/`; starts in `main.tsx`, shared controls in `components/ui.tsx`) |
| **Direct JSON API / GraphQL / POST API** | `ToolSpec.sourceMode === 'json_api'` (`isGraphql`, `requestBodyTemplate` in `src/shared/types.ts`, `src/server/discovery/apiPromoter.ts`) |
| **Action Macro** | `ToolSpec.kind === 'action'` (`src/server/discovery/actionRunner.ts`, `src/server/healing/actionExecutor.ts`) |
| **Requests** tab, **Send** / **Don't send** | `ActionRequest` (`src/shared/types.ts:670`), `createRequestDesk` (`src/server/requests/requestDesk.ts`), `RequestsPanel.tsx`, `RequestCard.tsx` |
| **What it does**: Reads / Changes the site | `ToolSpec.effect`, `effectOf` (`src/shared/requests.ts:13`) |
| **Also let me answer in my AI app** | `AppSettings.answerInAiApp`, `askInApp` (`src/server/mcp/askInApp.ts`) |
| **Session Vault** | `createSessionVault` (`src/server/store/sessionVault.ts`, `src/server/healing/authGuard.ts`, `unlatch login`) |
| **Canary Verified / Rejected** | `verifyHealCanary` (`src/server/healing/canaryVerifier.ts`, `HealEvent.canaryPassed`) |
| **Drift Alert Webhooks** | `sendDriftWebhook` (`src/server/watchdog/webhookNotifier.ts`, `POST /api/settings/webhook/test`) |
| **Tier 2.5** (Endpoint Rediscovery) | `runTier25EndpointRediscovery` in `src/server/healing/jsonHealer.ts` |
| **Clean REST Alias** | `createV1RestRouter` (`/api/v1/:slug/:toolName`) in `src/server/routes/apiRouter.ts` |
| **Unlock Studio** modal | `UNLATCH_API_TOKEN` auth gate (`src/server/middleware/security.ts`, `src/web/App.tsx`) |
| **Using env key** pill | `PublicLlmProviderConfig.apiKeyFromEnv` (`src/server/store/blueprintStore.ts`, `src/server/store/envLoader.ts`) |
| **Hybrid Fallback** | `ToolSpec.fallbackToolName` JSON-to-DOM fallback in `src/server/healing/healingEngine.ts` |
| **Needs a look** / **This is right** | `ToolSpec.needsLook`, `ExecutionResult.warning`, invoke body `acceptChange`, `unlatch invoke --accept`, `ToolPlayground.tsx` |
| **Trust** of an answer | `ExecutionResult.trust` (`AnswerTrust`), `describeTrust` (`src/server/healing/answerTrust.ts`) |
| Archived copy, `invoke --at` | `runArchived` (`src/server/archive/archivedRun.ts`), `readArchivedCopy` (`waybackArchive.ts`) |
| **Instant MCP CLI** | `unlatch mcp <url>` (`src/cli/index.ts:381`, `McpClientConfigs.instantCommand` in `src/server/mcp/mcpServerFactory.ts:59`) |
| **Export Standalone MCP / Download .zip** | `buildPortableExportBundle` / `writePortableExportToDir` (`src/server/export/portableExporter.ts`), `buildZipBytes` (`src/web/utils/zipBuilder.ts`), `ExportPackageModal.tsx`, `unlatch export <slug>` |
| **Visual Field Picker** (with Parent/Child/Undo nudge) | `capturePickerSnapshot` / `previewPickerSelector` (`src/server/discovery/visualPicker.ts`, `VisualFieldPickerModal.tsx`) |
| **MCP Code Mode** (`describe_tools` + `execute_code`) | `executeCodeModeScript` / `generateCodeModeSdkTypes` (`src/server/mcp/codeModeSandbox.ts`, `SiteBlueprint.mcpCodeMode`, `/mcp/:slug?mode=code`, `ToolPlayground.tsx`) |
| **Command Palette** (`Ctrl+K` / `Cmd+K`) | `CommandPalette.tsx` (`src/web/components/CommandPalette.tsx`, wired in `src/web/App.tsx` & `Sidebar.tsx`) |
| **CLI Doctor & Client Installer** | `runDoctorChecks` (`src/cli/doctor.ts`), help texts (`src/cli/help.ts`), `openBrowserUrl` (`src/cli/openBrowser.ts`), `installMcpClientConfig` (`src/cli/clientInstaller.ts`), `unlatch doctor\|list\|status\|install` |
| **Heal Policy** (`Auto-Heal` / `Propose Only` / `Off`) | `SiteBlueprint.healPolicy` (`src/shared/types.ts:3`), `approvePendingHeal` / `rejectPendingHeal` (`src/server/store/blueprintStore.ts:886-1047`), `POST /api/sites/:slug/heals/:eventId/approve\|reject` |
| **Before vs. After Sample Data** | `compactHealSamples` (`src/server/healing/healOrchestrator.ts:130`), `HealEvent.beforeSamples` / `afterSamples`, `HealTimeline.tsx` |
| **Response Cache / Bypass Cache** | `ToolResponseCache` (`src/server/healing/responseCache.ts`), `ToolSpec.cacheTtlSeconds`, `skipCache`, `ExecutionResult.cached` / `cacheAgeMs` |
| **Live Studio SSE Events** | `StudioEventBus` (`src/server/routes/eventBus.ts`), `GET /api/events`, `subscribeStudioEvents` (`src/web/api/client.ts`) |
| **Map** tab, **branch**, **Grow** / **Approve** | `SiteBlueprint.tree`, `SiteBranch` (`src/shared/siteTree.ts`), `createSiteGrower` (`src/server/growth/siteGrower.ts`), `SiteMap.tsx` |
| **Agent growth** (Propose / Auto / Off), `explore_page` | `SiteBlueprint.agentGrowth`, `src/server/mcp/explorePage.ts` |
| **Suggested APIs**: Published / Recorded / Found in scripts | `CapturedApiEndpoint.source` = `published` (`publishedSources.ts`, `apiSpec.ts`), `recorded` (`sessionRecorder.ts`), `script` (`scriptApis.ts`), all in `src/server/discovery/` |
| **Respect robots.txt** | `AppSettings.respectRobots`, `src/server/growth/robotsPolicy.ts` |
| **Proxies**, `via <proxy>` | `AppSettings.proxies`, `src/server/proxy/`, `ExecutionResult.exits`, `ProxySettings.tsx` |
| `[hidden header]` | `HIDDEN` in `src/server/store/headerPrivacy.ts` |

## 2-Hop Routing

| If you need to understand… | Open |
|---|---|
| What a change will hit (and external consumers) | [effects/CONTEXT.md](effects/CONTEXT.md) |
| Blueprints, page tree, tools, field recipes, captured and suggested APIs | [objects/blueprint/_index.md](objects/blueprint/_index.md) |
| Heal events, execution envelopes, immutable revisions, what a tool returned before | [objects/healing/_index.md](objects/healing/_index.md) |
| Requests that wait for a yes, settings, JSON persistence store, security, hidden headers, proxies, Drift Lab | [objects/runtime/_index.md](objects/runtime/_index.md) |
| Discovery, growing the page tree, API suggestions, healing execution, MCP/REST serving, promotion, rollback | [processes/_index.md](processes/_index.md) |
| How to walk, universes, and rebuild/verify scripts | [CONTEXT.md](CONTEXT.md) |
| Card schema and verification rules | [_meta/schema.md](_meta/schema.md) |
