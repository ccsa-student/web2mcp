# web2mcp

Turn any website into a self-healing **MCP server** (one-command `npx web2mcp mcp <url>`, Streamable HTTP & stdio with live resource notifications, or standalone portable `web2mcp export <slug>` packages), **REST API**, and **OpenAPI 3.1** specification — with automatic headless SPA rendering, direct **GET / POST / GraphQL XHR-to-JSON-API** promotion, **Interactive Action Macros**, an **AES-256-GCM Encrypted Session Vault** (`web2mcp login`), **Canary-verified** multi-tier JSON & DOM self-healing (including Tier 2.5 endpoint rediscovery), **HTML + JSON cursor/page/offset/`Link` + infinite-scroll pagination**, **SSRF-guarded HMAC Drift Alert Webhooks**, localhost security & optional Bearer auth, a sandboxed **Visual Field Picker**, a built-in **Drift Lab**, and a dark-mode **Studio UI**.

> **Agent & Maintainer Map**: Start at [AGENTS.md](AGENTS.md) and the ICM System Map in [map/AGENTS.md](map/AGENTS.md) (with change-impact routing in [map/effects/CONTEXT.md](map/effects/CONTEXT.md)) before editing code.

## Architecture

1. **Discovery & Direct API Promotion Engine (`src/server/discovery/`)**
   - Fetches pages with streaming body timeouts, `maxResponseBytes` size caps (default 10 MB), retries, backoff, DNS-rebinding SSRF protection (`assertSafeResolvedUrl`), and automatic cross-origin header stripping (`fetcher.ts`).
   - **Pooled Headless SPA Engine (`headlessBrowser.ts`)**: Dynamically detects optional `playwright-core` (local or parent `node_modules`) and Microsoft Edge / Chromium. Runs a single pooled headless browser without `--no-sandbox` by default (opt-in via `WEB2MCP_HEADLESS_NO_SANDBOX=true` for container environments), with a 60s idle auto-close timer, isolated `BrowserContext` per fetch, a bounded single post-hydration scroll (`<=1200px`, ~250ms settle) to trigger lazy XHR/content, `context.route('**/*')` DNS-resolved SSRF enforcement and manual redirect-hop validation (`maxRedirects: 0`) for both navigation and subresource requests, same-origin-scoped site headers (stripping `Authorization`, `Cookie`, and custom headers cross-origin), and clean teardown via `closeHeadlessBrowser()` on `SIGINT`/`SIGTERM` and `createApp().close()`.
   - **Auto-SPA Detection & Enhanced XHR/JSON Capture (`discoverSite.ts`, `headlessBrowser.ts`)**: Detects empty JS SPA shells or weak static collections (`<=2` items) automatically, re-fetches via Playwright + Edge when ready (keeping whichever pass scores higher and setting `useHeadless: true` and `renderedWithHeadless: true`), while capturing up to 15 XHR/JSON API endpoints (`capturedApis` with `method`, `statusCode`, `contentType`, `itemCountHint`, `sampleKeys`, `itemsJsonPath`, `queryParams`, and up to 3 compact `sampleItems`).
   - **Direct GET / POST / GraphQL XHR-to-JSON-API Promotion & Hybrid Fallback (`apiPromoter.ts`, `discoverSite.ts`)**: Captures GET, POST JSON, and GraphQL XHR endpoints (sanitized 16KB body cap, GraphQL `operationName`/`variables` detection, allowlisted structural headers), probes them over plain HTTP (`useHeadless: false`, `Accept: application/json`, `assertSafeResolvedUrl`), detects JSON pagination (`cursor`/`page`/`offset`/`Link`), and auto-promotes the best verified primary endpoint into a fast direct tool (`sourceMode: 'json_api'`, `in: 'body' | 'variable'`) linked via `fallbackToolName` to the primary DOM collection tool. Users can also promote any captured endpoint on demand via `POST /api/sites/:slug/tools/from-api`, which returns an honest HTTP `422` when an endpoint is auth-gated (`401`/`403`) or does not return valid JSON array data.
   - **Interactive Action Macros (`actionRunner.ts`, `actionExecutor.ts`)**: Executes `tool.kind === 'action'` step sequences (`click`, `fill`, `select`, `wait`, `scroll`) inside the pooled SSRF-safe Playwright + Edge context with parameter substitution (`params[step.paramName]`), self-healing broken selectors via `fallbackSelectors` and deterministic semantic recovery, and persisting `updatedSteps` atomically via `updateSiteToolAtomic`.
   - Extracts JSON-LD (`@graph` flattening), OpenGraph, meta tags, `__NEXT_DATA__`, `__NUXT__`, and RSS/Atom feeds (`structuredExtractor.ts`).
   - Modularized DOM analyzer (`domAnalyzer.ts`, `domCollectionDetector.ts`, `domFieldExtractor.ts`, `domTextUtils.ts`, each `< 600` LOC) detects repeating collections across cards, lists, `<dl> > dd` academic preprint lists, and tables (including nested layout tables and mixed-class `<tbody>` rows grouped by non-empty `<td>` count while preserving semantic classes such as HN `tr.athing`), excludes pagination/chrome containers (`.paging`, `.pagination`, navbars, sidebars), prunes constant short UI filler fields (`"|"`, `"authored by"`, `"Star"`) while keeping domain status tokens (`"In stock"`), pluralizes entity names (`story` -> `stories`), detects search forms and pagination links, and auto-discovers `get_<entity>_detail` tools from linked detail pages.
   - Disambiguates duplicate-class table columns (for example Hacker News using `<td class="title">` for both rank and headline) by detecting rank series (`rank`) and selecting the primary descriptive link/text as `title`.
   - Computes a `SemanticFingerprint` per container and field (`fingerprint.ts`) with clean, hash-stripped CSS selectors.
2. **Persistence Store & Encrypted Session Vault (`src/server/store/`)**
   - Pure JS/TS atomic temp-file-rename JSON store (`blueprintStore.ts`) under `data/` (configurable via `--data-dir` or `WEB2MCP_DATA_DIR`, respected by `npm start` and all CLI commands), with per-key async + cross-process advisory file locking (`<dataDir>/.locks/`) and atomic per-tool mutations (`updateSiteToolAtomic`) so concurrent heals on different tools never overwrite each other.
   - **AES-256-GCM Session Vault (`sessionVault.ts`)**: Encrypts Playwright `storageState` cookies and localStorage at `<dataDir>/sessions/<safeSiteId>.enc.json` using `crypto.scryptSync` keys derived from `WEB2MCP_SESSION_SECRET` or an atomic `0o600` `<dataDir>/.session-key` file. Enforces strict RFC 6265 domain, path, expiry, and `Secure` cookie scoping so cookies never leak cross-origin, and exposes metadata-only `SessionStatus` over HTTP (`GET|PUT|DELETE /api/sites/:slug/session`).
   - Tracks immutable blueprint revisions (`v1`, `v2`, ...) with forward-version rollback, a bounded heal-event log (`heal-events.json`, capped at the 500 most recent events via `MAX_HEAL_EVENTS`), and masked LLM API key + webhook signing secret settings including `apiKeyFromEnv` reporting (environment-provided keys are never written to disk) and explicit `baseUrl` clearing on provider switch or empty value.
3. **Canary-Verified Multi-Tier DOM & JSON Self-Healing Engine (`src/server/healing/`)**
   - Modularized across focused `< 650`-LOC modules (`healingEngine.ts`, `healOrchestrator.ts`, `jsonApiExecutor.ts`, `actionExecutor.ts`, `paginationRunner.ts`, `canaryVerifier.ts`, `authGuard.ts`, `toolUrlBuilder.ts`, `jsonHealer.ts`, `jsonPathMapper.ts`, `jsonLlmHealer.ts`).
   - Distinguishes transient upstream failures (`5xx`, `429`, `408`, timeouts, network errors) and expired sessions (`errorKind: 'auth_expired'` on `401`/`403`, `/login` redirects, or `<input type="password">` login walls) from structural drift so neither outages nor expired cookies trigger healing or mutate blueprints.
   - **Canary Verification Gate (`canaryVerifier.ts`)**: Gates every HTML and JSON heal candidate before commit, rejecting catastrophic item-count collapse, constant-value collapse across rows (`>= 4` identical values for a varying field), and sub-70% required-field coverage or type accuracy (`canaryPassed: false`, blueprint unchanged) while recording `canaryPassed: true` and `canaryNotes` on healthy heals.
   - Handles legitimate zero-match search/filter queries (both HTML search tools and `json_api` filtered responses returning empty `[]` at `itemsJsonPath`) with `ok: true, itemCount: 0, data: []` without triggering healing.
   - Heals caller-overridden `url` parameters ephemerally without overwriting the shared blueprint in the store, and scopes site headers and session cookies strictly to the blueprint's origin across redirects, pagination hops, and caller URL overrides.
   - **Multi-Page HTML, JSON & Headless Scroll Pagination (`paginationRunner.ts`)**: Supports HTML `<a rel="next">` pagination, JSON `cursor` (including GraphQL `pageInfo.hasNextPage`/`endCursor`), `page`, `offset`, and RFC 5988 `Link` header pagination, plus bounded headless `scrollPasses` (`maxPages` clamped `1`–`5`) with `assertSafeResolvedUrl` validation, cycle guards, and `pagesFetched` reporting.
   - **DOM Healing**:
     - **Tier 1 (`tier1Fallback.ts`)**: Tries stored `fallbackSelectors` and structured metadata fallbacks (JSON-LD, OpenGraph).
     - **Tier 2 (`tier2Synthesizer.ts`)**: Zero-API-key deterministic DOM re-synthesis scoring candidates via `SemanticFingerprint` (valueType regex, token Jaccard similarity, synonym expansion, tag/length/depth match, wrapper unwrapping, and table/card conversions).
     - **Tier 3 (`tier3LlmHealer.ts`)**: Optional LLM repair sending a compact sanitized DOM skeleton (scripts, styles, and comments stripped) and strictly dry-run validating every proposed selector before accepting.
   - **Direct JSON API Execution & Multi-Tier JSON Healing (`contractValidator.ts`, `jsonHealer.ts`)**:
     - Tools with `sourceMode: 'json_api'` execute directly over plain HTTP (`useHeadless: false`, `Accept: application/json`), extract items via `itemsJsonPath` and `FieldRecipe.jsonPath`, apply filters (`query`, `limit`, `offset`), and validate with `validateExtraction`.
     - **Tier 1 JSON Alias Fallbacks**: Tries stored `fallbackSelectors` as alternate `jsonPath` keys and common collection paths.
     - **Tier 2 Deterministic JSON Remapping**: Recursively discovers candidate object arrays (`findAllJsonObjectArrays`), scores leaf keys against `FieldRecipe.fingerprint` (value type, regex, token Jaccard, semantic synonyms such as `title`/`headline`/`name`, `price`/`unit_price`/`cost`, `category`/`group`/`sector`, `rating`/`stars`/`score`, `url`/`link`/`href`), and dry-run validates before accepting.
     - **Tier 2.5 Playwright Endpoint Rediscovery**: When a `json_api` tool receives HTTP `404`/`410` and headless Playwright + Edge is ready, re-opens `blueprint.url`, captures fresh XHR JSON endpoints, runs Tier 2 JSON remapping on each candidate, updates `tool.urlTemplate`, `tool.itemsJsonPath`, and `tool.fields` (recording an `endpoint` diff), and persists a new revision.
     - **Tier 3 JSON LLM Repair**: Sends a compact JSON sample and broken field recipes to the configured LLM and dry-run validates `{ itemsJsonPath, fields }` before accepting.
     - **Hybrid JSON-to-DOM Fallback (`healingEngine.ts`)**: When a `json_api` tool with `fallbackToolName` receives HTTP `401`/`403`, invalid non-maintenance JSON, or unhealable `404`/schema drift, execution seamlessly falls back to its paired DOM collection tool (`ok: true`, `sourceMode: 'html'`, `fallbackUsed: true`, `fallbackFromTool`), while still refusing fallback and failing honestly on explicit maintenance responses.
   - **Honest Failure**: Refuses empty/maintenance HTML pages and maintenance JSON responses (e.g., `{ maintenance: true, items: [] }` on Drift Lab `v4`) without hallucinating data or mutating the blueprint.
4. **LLM Providers & OpenRouter (`src/server/healing/tier3LlmHealer.ts`, `src/server/store/envLoader.ts`)**
   - Supports `openrouter`, `gemini`, `openai`, `anthropic`, and `ollama` via native `fetch`.
   - **First-Class OpenRouter Preset & DeepSeek-Only Routing**: Defaults `baseUrl` to `https://openrouter.ai/api/v1` and `model` to `deepseek/deepseek-v4.1-flash-1214`, with `moonshotai/kimi-k3.2-flash` as a built-in preset (`OPENROUTER_PRESET_MODELS`). When `model` starts with `deepseek/` and `providerOnly` is omitted, requests default to `provider: { only: ["together/spot"], allow_fallbacks: false }`. Non-DeepSeek models (including `moonshotai/kimi-k3.2-flash`) omit `provider` by default unless `providerOnly` is explicitly configured (`providerOnly: []` explicitly omits `provider`). Sends `HTTP-Referer` and `X-Title` headers and automatically retries ONCE without `response_format: { type: 'json_object' }` if OpenRouter or a custom OpenAI-compatible endpoint returns HTTP `400`.
   - **Reasoning Mode & Multi-Turn `reasoning_details` Refinement**: Sends `reasoning: { enabled: true }` by default on OpenRouter (`reasoningEnabled !== false`). If Turn 1 of either DOM Tier 3 (`runTier3LlmHealer`) or JSON Tier 3 (`runTier3JsonLlmHealer`) fails JSON parsing or dry-run `validateExtraction` (on non-empty, non-maintenance targets), web2mcp runs 1 refinement turn appending the exact assistant `content` and unmodified `reasoning_details` alongside the validation failure details, strictly dry-run validating Turn 2 before accepting.
   - **Zero-Dependency `.env` Loading & Env Key Fallback**: `loadDotEnv()` (`src/server/store/envLoader.ts`) loads `<cwd>/.env` at server and CLI startup (stripping quotes, handling `export`, skipping blank/`#` lines) without overwriting already-set `process.env` variables. Resolves `OPENROUTER_API_KEY`, `GEMINI_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or `WEB2MCP_LLM_API_KEY` automatically without persisting env secrets to `settings.json` (surfaced via `hasApiKey: true` and `apiKeyFromEnv: true`). `.env` and `.env.*` are gitignored.
5. **Localhost Security & Optional Auth (`src/server/middleware/security.ts`)**
   - **Strict Loopback CORS**: Allows `http://localhost:*`, `http://127.0.0.1:*`, `http://[::1]:*`, requests with no `Origin` header, plus optional comma-separated `WEB2MCP_ALLOWED_ORIGINS`. Omits `Access-Control-Allow-Origin` and returns HTTP `403` on rejected preflight/cross-origin browser requests to `/api/*` and `/mcp/*`.
   - **DNS-Rebinding `Host` Guard**: Enabled automatically when bound in loopback mode (`localhost`, `127.0.0.1`, `::1`, plus optional `WEB2MCP_ALLOWED_HOSTS`), rejecting foreign `Host` headers with HTTP `403 { "error": "Forbidden Host header" }`.
   - **Optional Static Bearer Auth (`WEB2MCP_API_TOKEN`)**: Off by default on loopback. When set, protects `/api/*`, `/api/v1/*`, and `/mcp/*` case-insensitively (mounted directly on all three routers) via `Authorization: Bearer <token>` or `X-API-Key: <token>` using SHA-256 + `crypto.timingSafeEqual`, returning `401 { "error": "Unauthorized", "authRequired": true }`. `/health`, `/lab/*`, and static `dist/web` assets remain accessible so the Studio UI loads and displays the **Unlock Studio** modal.
   - **`POST`-Only JSON Tool Invocation**: Both `/api/sites/:slug/tools/:toolName/invoke` and `/api/v1/:slug/:toolName` require `POST` with `Content-Type: application/json`, returning HTTP `405` (`Allow: POST`) for `GET` requests and HTTP `415` for non-JSON payloads to prevent CSRF/query-string leakage.
   - **Non-Loopback Bind Safety**: Refuses to start on non-loopback `HOST` unless `WEB2MCP_API_TOKEN` or `WEB2MCP_ALLOW_UNAUTHENTICATED_REMOTE=true` is explicitly set (fails fast with exit code `1`).
   - **Redacted MCP Config Headers**: When auth is enabled, `GET /api/sites/:slug/mcp-config` emits `headers: { Authorization: "Bearer <YOUR_WEB2MCP_API_TOKEN>" }` on Streamable HTTP snippets without ever leaking the raw token.
6. **Servers & Studio UI**
   - **MCP Server & Live Resource Notifications (`src/server/mcp/`)**: Streamable HTTP at `/mcp/:slug`, instant discover-and-serve stdio (`web2mcp mcp <url>`, with `--print-config`), and saved-slug `stdio` CLI transport using **Zod v4** (`zod@4.6.7`), registering every tool with Zod schemas, serving `site://<slug>/spec`, `site://<slug>/health`, and `site://<slug>/heal-log` resources, and broadcasting `notifications/resources/updated` via `McpNotificationHub` whenever a site is updated, rolled back, or auto-healed.
   - **Standalone Portable MCP Export (`src/server/export/portableExporter.ts`)**: `web2mcp export <slug>` and `GET /api/sites/:slug/export-bundle` (`?docker=false`) emit a self-contained Node.js MCP package (`blueprint.json`, `package.json`, zero-comment `server.mjs` supporting `--stdio` and `--http` with `/mcp`, `/health`, timing-safe `WEB2MCP_API_TOKEN`, SSRF/DNS/redirect protection, and embedded Tier 1/2 HTML & JSON self-healing, optional `Dockerfile`, `.env.example`, and `README.md`) while redacting sensitive headers (`Authorization`, `Cookie`, `X-Api-Key`, etc.) into origin-scoped `${WEB2MCP_HEADER_*}` placeholders with zero raw secrets in any emitted file.
   - **Sandboxed Visual Field Picker (`src/server/discovery/visualPicker.ts`, `src/web/components/VisualFieldPickerModal.tsx`)**: `POST /api/sites/:slug/picker/snapshot` fetches target pages with DNS-resolved SSRF protection and optional `SessionVault` cookies, strips `<script>`, `<iframe>`, `<object>`, `on*` handlers, dangerous protocols, and CSP/refresh `<meta>` tags, resolves relative URLs, and injects a click-to-select overlay rendered inside `<iframe sandbox="allow-scripts">` (never `allow-same-origin`). `POST /api/sites/:slug/picker/preview-selector` evaluates container and field selectors with live sample previews and inferred value types before saving directly to the blueprint.
   - **OpenAPI 3.1 Generator (`src/server/openapi/generator.ts`)**: Emits OpenAPI 3.1 JSON for `/api/v1/:slug/:toolName` including `sourceMode`, `isGraphql`, `body`/`variable` param metadata (`x-web2mcp-in`), `auth_expired`, `fallbackUsed`/`fallbackFromTool`, and `canaryPassed`/`canaryNotes`.
   - **Watchdog Scheduler & SSRF-Guarded HMAC Webhooks (`src/server/watchdog/scheduler.ts`, `webhookNotifier.ts`)**: Periodic health checks and proactive auto-healing with transient-outage tolerance, dispatching HMAC-SHA256 signed (`X-Web2MCP-Signature: sha256=<hex>`) webhook alerts on `healed`, `failure`, and `auth_expired` events with DNS-resolved SSRF protection, 5s timeout, manual redirect rejection, and `POST /api/settings/webhook/test`.
   - **Modularized Drift Lab (`src/server/lab/`: `driftLabRouter.ts`, `labFixtures.ts`, `labTemplates.ts`, `labSpaAndAuthTemplates.ts`)**: Mutating demo sites across `v1`–`v4` plus `/lab/auth`:
     - `/lab/shop`: Northstar Gear Store with 16 products paginated across page 1 (10 items) and page 2 (6 items), rendering `<nav class="pagination">` links across `v1`, `v2`, and `v3`.
     - `/lab/jobs`: Beacon Tech Jobs board (`table` -> hashed `table` -> card grid -> maintenance).
     - `/lab/spa`: Pulse Tech Hub client-side JS SPA serving a minimal SSR shell (`<div id="spa-root">`) with interactive `button[data-action="load-featured"]`, REST APIs (`/lab/spa/api/catalog`, `/lab/spa/api/v2/items`, `/lab/spa/api/protected?auth=required`), and `POST /lab/spa/graphql` (`v1` `data.gadgets.edges`, `v2` `data.catalog.nodes`, `v3` 2-page cursor pagination across 10 unique items, `v4` maintenance `{ data: null, errors, maintenance: true }`).
     - `/lab/auth`, `/lab/auth/login`, `/lab/auth/api/items`: Cookie-gated (`lab_session=valid-token`) HTML and JSON endpoints for testing Session Vault authentication and `auth_expired` non-mutating refusal.
   - **Studio UI (`src/web/`)**: React + Vite + Tailwind dark-mode workspace featuring **Visual Field Picker** (sandboxed iframe click-to-pick container/field editor with live sample preview), **Export Standalone MCP** modal (file tabs, redacted-header warning banner, copy/download & CLI snippet), **Instant CLI** (`npx web2mcp mcp <url>`) snippet in Playground, **Session Vault** status cards (`No Saved Session` + copyable `web2mcp login <slug>` or `Authenticated Session` + Clear), **Direct JSON API** / **GraphQL** / **POST API** / **Action Macro** tool badges, **Canary Verified** / **Canary Rejected** badges & verification notes in Playground and Heal Timeline, `auth_expired` re-auth banners, **Drift Alert Webhooks** settings with masked secret handling & **Send Test Ping**, **OpenRouter** presets, **Security & Access** status card, and **Unlock Studio** modal — verified across desktop `1440×900` and mobile `390×844` viewports.

## Quickstart

```bash
npm install
npm run build
npm start
```

The server binds to `http://127.0.0.1:4321` by default:

- Studio UI: `http://127.0.0.1:4321`
- Drift Lab: `http://127.0.0.1:4321/lab/shop`, `http://127.0.0.1:4321/lab/jobs`, and `http://127.0.0.1:4321/lab/spa`
- Runtime Status: `http://127.0.0.1:4321/api/runtime/status` and `http://127.0.0.1:4321/health`
- REST API: `http://127.0.0.1:4321/api/sites`
- Clean Tool Alias: `http://127.0.0.1:4321/api/v1/:slug/:toolName`
- MCP Streamable HTTP: `http://127.0.0.1:4321/mcp/:slug`

Optional environment variables:

```bash
WEB2MCP_DATA_DIR=./data
WEB2MCP_API_TOKEN=<secret>
WEB2MCP_SESSION_SECRET=<secret>
WEB2MCP_ALLOWED_ORIGINS=https://studio.example.com
WEB2MCP_ALLOWED_HOSTS=studio.example.com
WEB2MCP_ALLOW_UNAUTHENTICATED_REMOTE=true
WEB2MCP_HEADLESS_NO_SANDBOX=true
OPENROUTER_API_KEY=<key>
```

Development mode:

```bash
npm run dev
npm run dev:web
```

Verification:

```bash
npm run typecheck
npm test
```

## CLI Commands

All commands support `--data-dir <path>` and `WEB2MCP_DATA_DIR`:

```bash
node dist/cli/index.js serve --port 4321 --host 127.0.0.1
node dist/cli/index.js discover https://books.toscrape.com/ --slug books
node dist/cli/index.js discover http://127.0.0.1:4321/lab/spa --slug spa --allow-localhost --headless
node dist/cli/index.js mcp https://books.toscrape.com/ --data-dir ./data
node dist/cli/index.js mcp https://books.toscrape.com/ --print-config --data-dir ./data
node dist/cli/index.js export books --out ./books-mcp --data-dir ./data
node dist/cli/index.js login lab-auth --data-dir ./data
node dist/cli/index.js serve-mcp books --data-dir ./data
node dist/cli/index.js check books --data-dir ./data
node dist/cli/index.js invoke books list_items '{"maxPages":2}' --no-heal --dry-run
npm.cmd run eval:live -- --max-sites 6
```

## Key API & MCP Endpoints

- **Discovery & Sites**: `GET /api/sites`, `POST /api/sites`, `POST /api/sites/discover`, `GET|PATCH|DELETE /api/sites/:slug`
- **Tools**: `POST /api/sites/:slug/tools`, `POST /api/sites/:slug/tools/from-api`, `DELETE /api/sites/:slug/tools/:toolName`
- **Execution**: `POST /api/sites/:slug/tools/:toolName/invoke` (supports `params` including `maxPages`, `autoHeal`, `skipHealing`, `dryRun`, `allowLocalhost`) and `POST /api/v1/:slug/:toolName` (`Content-Type: application/json` required; `GET` returns `405` with `Allow: POST`, non-JSON returns `415`)
- **Session Vault**: `GET /api/sites/:slug/session` (metadata only), `PUT /api/sites/:slug/session` (save encrypted Playwright `storageState`), `DELETE /api/sites/:slug/session`
- **Health & Revisions**: `POST /api/sites/:slug/check`, `GET /api/sites/:slug/revisions`, `GET /api/sites/:slug/revisions/:version`, `POST /api/sites/:slug/revisions/:version/rollback`
- **Contracts, Export & Configs**: `GET /api/sites/:slug/openapi.json`, `GET /api/sites/:slug/mcp-config` (returns absolute `stdio` CLI args with `--data-dir` for Claude Desktop, Streamable HTTP configs for Cursor and Antigravity with redacted Bearer placeholder headers when auth is enabled, plus `instantCommand` for `npx web2mcp mcp <url>`), `GET /api/sites/:slug/export-bundle` (`?docker=false`)
- **Visual Field Picker**: `POST /api/sites/:slug/picker/snapshot` (SSRF-guarded HTML sanitizer + overlay injection), `POST /api/sites/:slug/picker/preview-selector` (container/field match counts, samples, inferred value type)
- **Runtime & Observability**: `GET /health` (includes `headless`, `authRequired`, and `security`), `GET /api/runtime/status` (`HeadlessEnvironmentStatus` plus `security`), `GET /api/heal-events`, `GET|PUT /api/settings`, `POST /api/settings/webhook/test`, `GET|POST /api/lab/state` (`shop`, `jobs`, `spa`), `GET /api/lab/preview/:site/:version`, `GET /api/watchdog/status`, `POST /api/watchdog/run`
- **MCP Resources**: `site://<slug>/spec`, `site://<slug>/health`, `site://<slug>/heal-log`

## Built-in Drift Lab Walkthrough

1. Open the Studio UI (or call `POST /api/sites/discover` with `http://127.0.0.1:4321/lab/spa` and `allowLocalhost: true`).
2. **`v1` Baseline**: Auto-SPA discovery switches to Playwright + Edge, captures `/lab/spa/api/catalog`, probes it over plain HTTP (`Direct HTTP Verified`), and auto-promotes `fetch_catalog_api` (`sourceMode: 'json_api'`) alongside DOM tools.
3. **`v2` Renamed JSON & Hashed Classes**: `/lab/spa/api/catalog` moves items to `payload.records` and renames keys (`headline`, `unit_price`, `group`, `stars`, `link`). Tier 2 deterministic JSON healing remaps paths automatically without opening a browser!
4. **`v3` Moved API Endpoint & Structural Rewrite**: `/lab/spa/api/catalog` returns HTTP `404` while the SPA switches to `/lab/spa/api/v2/items` (`catalog.entries`). Tier 2.5 Playwright Endpoint Rediscovery re-opens the SPA, discovers the new endpoint, remaps keys, records an `endpoint` diff, and restores live data!
5. **`v4` Maintenance Page**: Both HTML and JSON APIs report scheduled maintenance. Self-healing refuses to hallucinate data, returns `ok: false` (HTTP `502` / MCP `isError: true`), and leaves the blueprint unchanged.

## Verification & Test Suite

The Vitest suite runs **15 test files / 83 tests** (`npm test`), plus a tracked live public-site evaluation harness (`npm.cmd run eval:live -- --max-sites 6`, supporting `--spas-only` and `--json-out <path>`):

- **Pillar 3 UX End-to-End Suite (`tests/pillar3-ux.test.ts`)**: Verifies one-command `web2mcp mcp <url>` stdio MCP discovery + tool execution and `--print-config` JSON output (`npx` + local `dist/cli/index.js`); standalone portable export via `GET /api/sites/:slug/export-bundle` (`?docker=false`) and `web2mcp export <slug>` emitting all 6 files with zero raw secrets across all files (`${WEB2MCP_HEADER_*}` redaction), zero non-shebang comments in `server.mjs`, and independent `node server.mjs --stdio` self-healing across Drift Lab `shop` `v1 -> v2`; and Visual Field Picker sanitization (stripping `<script>`, `<iframe>`, `<object>`, `on*`, `javascript:`, CSP/refresh `<meta>`), relative URL resolution, SSRF `403` blocking (`169.254.169.254`), and accurate container-scoped selector previews.

- **V3 Pillars End-to-End Suite (`tests/v3-pillars.test.ts`)**: Verifies GraphQL & POST XHR promotion, GraphQL variable filtering (`in: 'variable'`), v2 schema healing (`data.catalog.nodes`), v3 2-page cursor pagination (`pagesFetched: 2`, 10 unique items), and v4 maintenance non-mutation; live Playwright + Edge interactive Action Macros (`button[data-action="load-featured"]`) with broken-selector self-healing and atomic step persistence; AES-256-GCM encrypted Session Vault on-disk ciphertext, RFC 6265 cookie scoping, `/lab/auth` execution, and non-mutating `auth_expired` refusal; Canary Verification rejecting item-count and constant-value collapse in HTML and JSON heals while marking healthy heals `canaryPassed: true`; SSRF-guarded HMAC-SHA256 webhooks (`X-Web2MCP-Signature`), masked secret preservation, `/api/settings/webhook/test`, and Watchdog firing on `healed`/`failure`/`auth_expired`; and `McpNotificationHub.notifySiteUpdated` across healthy and closed transports.

- **Hybrid JSON-to-DOM Fallback & Real-World DOM Discovery (`tests/hybrid-and-discovery.test.ts`)**: Verifies seamless fallback from `json_api` tools with `fallbackToolName` to paired DOM tools on HTTP `401`, `403`, and unhealable `404` (`ok: true`, `fallbackUsed: true`, `fallbackFromTool`, `sourceMode: 'html'`) while failing honestly on `v4` maintenance JSON, mixed-class `<tbody>` `td`-count row grouping (`tr.muted` + unclassed `tr` merged while HN `tr.athing` stays isolated), `<dl> > dd` academic list discovery, `.paging` container exclusion, constant filler field pruning (`"|"`, `"authored by"`, `"Star"` dropped while `"In stock"` kept), and `story` -> `stories` pluralization.

- **Code Review Security & Reliability Regressions (`tests/review-remediation.test.ts`)**: Verifies mixed-case auth bypass protection (`/API/settings`, `/Api/sites`, `/MCP/shop`, `/McP/shop` -> `401`), `POST`-only JSON invocation (`405` + `Allow: POST` on `GET`, `415` on non-JSON `POST`), DNS-rebinding SSRF blocking via `assertSafeResolvedUrl` while permitting public domains starting with `fc`/`fd`/`fe80` (`fda.gov`, `fcc.gov`), headless Chromium security (no `--no-sandbox` default, direct `302 -> 169.254.169.254` abort, cross-origin `Authorization` stripping on subresources and redirects), streaming body timeout & `maxResponseBytes` caps, cross-origin header stripping across redirects/pagination/caller URLs, LLM `baseUrl` clearing on provider switch, false-positive healing refusal for both Tier 2 DOM and Tier 2 JSON when `price` is removed and unrelated numeric fields (`weight_grams`/`stock_count`) are added, ephemeral healing for caller-overridden `url` params, empty JSON API filtered responses (`ok: true, itemCount: 0`), concurrent multi-tool heals with cross-instance file locks, async route error handling (`500` without crashing Node), transient watchdog tolerance, bounded 500-event `heal-events.json`, and `WEB2MCP_DATA_DIR` startup binding.

- **Direct JSON API Promotion & Self-Healing (`tests/json-api-promotion.test.ts`)**: Verifies auto-promoted and manual `POST /api/sites/:slug/tools/from-api` tools across `v1 -> v2 (Tier 2 JSON) -> v3 (Tier 2.5 Playwright Endpoint Rediscovery) -> v4 (honest non-mutating failure)`, honest `422` rejection on `/lab/spa/api/protected?auth=required`, OpenAPI `x-web2mcp-source-mode`, and real `@modelcontextprotocol/sdk` Streamable HTTP invocations forwarding `sourceMode: 'json_api'`.
- **Security & OpenRouter (`tests/security-and-openrouter.test.ts`)**: Verifies strict loopback CORS, DNS-rebinding `Host` guard (`403`), non-loopback bind fail-fast (`assertSafeBindConfig`), optional `WEB2MCP_API_TOKEN` enforcement (`401` / Bearer / `X-API-Key` / redacted `/mcp-config`), `OPENROUTER_API_KEY` env fallback never written to disk, `HTTP-Referer`/`X-Title` headers, single HTTP `400` retry without `response_format`, DeepSeek-only default `provider: { only: ['together/spot'], allow_fallbacks: false }` routing vs Kimi omitting `provider` by default, `reasoning: { enabled: true }` with unmodified multi-turn `reasoning_details` preservation in both DOM Tier 3 (`runTier3LlmHealer`) and JSON Tier 3 (`runTier3JsonLlmHealer`), and `loadDotEnv()` quote stripping / non-overwriting behavior.
- **Live Headless SPA & SSRF Suite (`tests/headless-spa.test.ts`)**: Verifies static HTTP sees 0 items on `/lab/spa`, auto-SPA discovery switches to Playwright + Edge and captures `/lab/spa/api/catalog`, live self-healing across `v1`–`v3` with honest failure on `v4`, real MCP Streamable HTTP calls, and Chromium `context.route` SSRF blocking for `169.254.169.254`.
- **Full Interactive UI E2E Suite (`tests/ui-e2e.test.ts`)**: Drives real Playwright + Edge against built `dist/web` across Blueprint Inspector (`Direct HTTP Verified`, `Direct JSON API`, delete & re-promote, **Visual Field Picker** `<iframe sandbox="allow-scripts">` clicking + live preview + saving field to blueprint, **Export Standalone MCP** modal file tabs), Tool Playground (`maxPages: 2`, `fetch_catalog_api`, and `Instant CLI: npx web2mcp mcp` snippet), OpenAPI/MCP tabs, 3-site Drift Lab, Self-Heal Log & rollback, Settings (`OpenRouter` quick-pick chips toggling `together/spot` / `Allow Fallbacks`, `Reasoning Mode`, `Security & Access`, `Playwright + Microsoft Edge Ready`), **Unlock Studio** modal wrong-token/valid-unlock/lock flow, and mobile `390×844` zero-overflow checks (including `ExportPackageModal`, `VisualFieldPickerModal`, and expanded OpenRouter controls) with zero console/page errors.
- **Zero-Comments Policy (`tests/no-comments.test.ts`)**: Enforces zero code comments across `src/**`, `tests/**`, `scripts/**`, and root config files.

## Security Notes

- **SSRF & DNS-Rebinding Protection**: Only `http:` and `https:` are permitted. Cloud metadata hosts (`169.254.169.254`, etc.), link-local ranges, private IPv4/IPv6 ranges, and IPv4-mapped IPv6 addresses (dotted-quad and hex forms such as `[::ffff:a9fe:a9fe]`) are blocked both statically (`assertSafeUrl`) and after DNS resolution (`assertSafeResolvedUrl`). IPv6 checks verify `net.isIP(host) === 6` first so real domains starting with `fc`/`fd`/`fe80` (such as `fda.gov` and `fcc.gov`) are allowed.
- **Redirect, Size-Cap & Headless Route Safety**: HTTP fetches use `redirect: 'manual'`, validate each `Location` hop with `assertSafeResolvedUrl` (up to 5 hops), enforce streaming body timeouts and `maxResponseBytes` (10 MB default), and strip custom/sensitive headers (`Authorization`, `Proxy-Authorization`, `Cookie`, `X-Api-Key`) on cross-origin hops. Headless Chromium launches without `--no-sandbox` by default (opt-in via `WEB2MCP_HEADLESS_NO_SANDBOX=true`), validates navigation and subresource requests + redirect hops via `assertSafeResolvedUrl` before connecting, and scopes site headers strictly to the initial origin.
- **Localhost CORS & DNS-Rebinding Guard**: Foreign `Origin` headers are denied on `/api/*` and `/mcp/*` (`403`, no `Access-Control-Allow-Origin`). In loopback mode, non-loopback `Host` headers are rejected (`403`).
- **Optional Auth, `POST`-Only Invoke & Bind Safety**: `WEB2MCP_API_TOKEN` protects `/api/*`, `/api/v1/*`, and `/mcp/*` case-insensitively with timing-safe SHA-256 comparison (`Authorization: Bearer` or `X-API-Key`). Tool invocation routes accept `POST` with `application/json` only (`405` on `GET`, `415` on non-JSON). Binding to non-loopback hosts without `WEB2MCP_API_TOKEN` or `WEB2MCP_ALLOW_UNAUTHENTICATED_REMOTE=true` fails fast before listening.
- **Localhost Target Default**: `allowLocalhost` defaults to `false` in app settings. The built-in `/lab/*` routes are exempted locally, while other localhost ports require explicit opt-in.
- **Secret Handling**: `GET /api/settings` always masks stored LLM API keys, flags environment-backed keys with `apiKeyFromEnv: true` without persisting them, and `PUT /api/settings` ignores masked placeholders (`***` / `•••`).

## Known Limitations

- Optional `playwright-core` is not bundled in `package.json` dependencies; it is detected dynamically when installed locally or in a parent `node_modules` directory alongside Microsoft Edge / Chromium, falling back gracefully to static HTTP fetch when unavailable.
- Production dependency audit (`npm audit --omit=dev`) reports **9 upstream advisories (1 moderate, 8 high)** after upgrading `zod` to **`zod@4.6.7`** (eliminating high vulnerability `GHSA-mrhx-c7xc-m3w5`). The remaining 9 advisories are all transitive dependencies of `cheerio@1.2.0` (`css-what`, `domutils`, `parse5`) whose upstream fix requires downgrading to `cheerio@0.22.0` (`--force`), which is intentionally avoided.
- OpenRouter live Tier 3 probes passed end-to-end against `deepseek/deepseek-v4.1-flash-1214` (`provider: { only: ["together/spot"], allow_fallbacks: false }`, `reasoning: { enabled: true }`, returning `reasoning_details`) for DOM healing (2.7s), JSON healing (2.9s), and honest maintenance refusal (1ms), plus `moonshotai/kimi-k3.2-flash` (no `providerOnly`) for DOM healing (2.8s). Direct Gemini, OpenAI, Anthropic, and Ollama providers remain unit-tested via mocked HTTP responses.
