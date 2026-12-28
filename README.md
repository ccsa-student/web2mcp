# web2mcp

Turn any website into a self-healing **MCP server** (Streamable HTTP & stdio), **REST API**, and **OpenAPI 3.1** specification — with automatic headless SPA rendering, XHR/JSON API capture, multi-page pagination, a built-in **Drift Lab**, and a dark-mode **Studio UI**.

## Architecture

1. **Discovery Engine (`src/server/discovery/`)**
   - Fetches pages with timeout, retries, backoff, and SSRF protection (`fetcher.ts`).
   - **Pooled Headless SPA Engine (`headlessBrowser.ts`)**: Dynamically detects optional `playwright-core` (local or parent `node_modules`) and Microsoft Edge / Chromium. Runs a single pooled headless browser with a 60s idle auto-close timer, isolated `BrowserContext` per fetch, `context.route('**/*')` SSRF enforcement via `assertSafeUrl` before connecting, and clean teardown via `closeHeadlessBrowser()` on `SIGINT`/`SIGTERM` and `createApp().close()`.
   - **Auto-SPA Detection & XHR/JSON API Capture (`discoverSite.ts`, `headlessBrowser.ts`)**: Detects empty JS SPA shells automatically and re-fetches via Playwright + Edge when ready (setting `useHeadless: true` and `renderedWithHeadless: true`), while capturing up to 15 XHR/JSON API endpoints (`capturedApis` with `method`, `statusCode`, `contentType`, `itemCountHint`, and `sampleKeys`) surfaced in Blueprint Inspector and execution results.
   - Extracts JSON-LD (`@graph` flattening), OpenGraph, meta tags, `__NEXT_DATA__`, `__NUXT__`, and RSS/Atom feeds (`structuredExtractor.ts`).
   - Detects repeating collections (cards, lists, tables including nested layout tables), search forms, pagination links, and auto-discovers `get_<entity>_detail` tools from linked detail pages (`domAnalyzer.ts`).
   - Disambiguates duplicate-class table columns (for example Hacker News using `<td class="title">` for both rank and headline) by detecting rank series (`rank`) and selecting the primary descriptive link/text as `title`.
   - Computes a `SemanticFingerprint` per container and field (`fingerprint.ts`) with clean, hash-stripped CSS selectors.
2. **Persistence Store (`src/server/store/blueprintStore.ts`)**
   - Pure JS/TS atomic temp-file-rename JSON store under `data/` (configurable via `--data-dir` or `WEB2MCP_DATA_DIR`), with per-key async locking.
   - Tracks immutable blueprint revisions (`v1`, `v2`, ...) with forward-version rollback, append-only heal events, and masked LLM API key settings.
3. **Multi-Tier Self-Healing & Pagination Engine (`src/server/healing/`)**
   - Distinguishes transient upstream failures (`5xx`, `429`, `408`, timeouts, network errors) from structural DOM drift so transient outages never mutate blueprints.
   - Handles legitimate zero-match search queries (`ok: true`, `itemCount: 0`, `data: []`) without triggering healing.
   - **Multi-Page Pagination (`healingEngine.ts`, `domAnalyzer.ts`)**: List and search tools with a detected `paginationSelector` expose `maxPages` (`1`–`5`, default `1`). Execution resolves relative next-page links, validates every hop with `assertSafeUrl`, guards against URL cycles, preserves headless mode and pagination across self-heals, and reports `pagesFetched` in REST, OpenAPI, MCP, and Studio UI responses.
   - **Tier 1 (`tier1Fallback.ts`)**: Tries stored `fallbackSelectors` and structured metadata fallbacks (JSON-LD, OpenGraph).
   - **Tier 2 (`tier2Synthesizer.ts`)**: Zero-API-key deterministic DOM re-synthesis scoring candidates via `SemanticFingerprint` (valueType regex, token Jaccard similarity, synonym expansion, tag/length/depth match, wrapper unwrapping, and table/card conversions).
   - **Tier 3 (`tier3LlmHealer.ts`)**: Optional LLM repair supporting Gemini, OpenAI, Anthropic, and Ollama via `fetch`. Sends a compact sanitized DOM skeleton (scripts, styles, and comments stripped) and strictly dry-run validates every proposed selector before accepting.
   - **Honest Failure**: Refuses empty/maintenance pages (e.g., Drift Lab `v4`) without hallucinating data or mutating the blueprint.
4. **Servers & Studio UI**
   - **MCP Server (`src/server/mcp/`)**: Stateless Streamable HTTP at `/mcp/:slug` and `stdio` CLI transport, registering every tool with Zod schemas, forwarding `pagesFetched` and `capturedApis`, and serving live `site://<slug>/spec`, `site://<slug>/health`, and `site://<slug>/heal-log` resources.
   - **OpenAPI 3.1 Generator (`src/server/openapi/generator.ts`)**: Emits OpenAPI 3.1 JSON for `/api/v1/:slug/:toolName` with `ExecutionEnvelope` fields including `pagesFetched` and `capturedApis`.
   - **Watchdog Scheduler (`src/server/watchdog/scheduler.ts`)**: Configurable periodic health checks and proactive auto-healing.
   - **Drift Lab (`src/server/lab/driftLabRouter.ts`)**: Three built-in mutating demo sites supporting `v1`–`v4`:
     - `/lab/shop`: Northstar Gear Store with 16 products paginated across page 1 (10 items) and page 2 (6 items), rendering `<nav class="pagination">` links across `v1`, `v2`, and `v3`.
     - `/lab/jobs`: Beacon Tech Jobs board (`table` -> hashed `table` -> card grid -> maintenance).
     - `/lab/spa`: Pulse Tech Hub client-side JS SPA serving a minimal SSR shell (`<div id="spa-root">`, zero item HTML in the raw response) hydrated via `/lab/spa/api/catalog` across `v1`–`v4`, plus `/lab/spa/search` and `/lab/spa/item/:id`.
   - **Studio UI (`src/web/`)**: React + Vite + Tailwind dark-mode workspace (Playground, Blueprint Inspector with `Headless JS` badge & Captured XHR/JSON APIs section, Self-Heal Log & Revisions, 3-site Drift Lab, Settings with live Headless Browser Engine status card) verified across desktop `1440×900` and mobile `390×844` viewports.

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
node dist/cli/index.js serve-mcp books --data-dir ./data
node dist/cli/index.js check books --data-dir ./data
node dist/cli/index.js invoke books list_items '{"maxPages":2}' --no-heal --dry-run
```

## Key API & MCP Endpoints

- **Discovery & Sites**: `GET /api/sites`, `POST /api/sites`, `POST /api/sites/discover`, `GET|PATCH|DELETE /api/sites/:slug`
- **Tools**: `POST /api/sites/:slug/tools`, `DELETE /api/sites/:slug/tools/:toolName`
- **Execution**: `GET|POST /api/sites/:slug/tools/:toolName/invoke` (supports `params` including `maxPages`, `autoHeal`, `skipHealing`, `dryRun`, `allowLocalhost`) and `GET|POST /api/v1/:slug/:toolName`
- **Health & Revisions**: `POST /api/sites/:slug/check`, `GET /api/sites/:slug/revisions`, `GET /api/sites/:slug/revisions/:version`, `POST /api/sites/:slug/revisions/:version/rollback`
- **Contracts & Configs**: `GET /api/sites/:slug/openapi.json`, `GET /api/sites/:slug/mcp-config` (returns absolute `stdio` CLI args with `--data-dir` for Claude Desktop plus Streamable HTTP configs for Cursor and Antigravity)
- **Runtime & Observability**: `GET /health` (includes `headless` status), `GET /api/runtime/status` (`playwrightAvailable`, `playwrightVersion`, `browserAvailable`, `browserName`, `browserPath`, `ready`), `GET /api/heal-events`, `GET|PUT /api/settings`, `GET|POST /api/lab/state` (`shop`, `jobs`, `spa`), `GET /api/lab/preview/:site/:version`, `GET /api/watchdog/status`, `POST /api/watchdog/run`
- **MCP Resources**: `site://<slug>/spec`, `site://<slug>/health`, `site://<slug>/heal-log`

## Built-in Drift Lab Walkthrough

1. Open the Studio UI (or call `POST /api/sites/discover` with `http://127.0.0.1:4321/lab/shop` or `http://127.0.0.1:4321/lab/spa` and `allowLocalhost: true`).
2. **`v1` Baseline**: Clean semantic HTML (or client-rendered `.gadget-card`s on `/lab/spa`). Invoking `list_products` succeeds with `healed: false`; setting `maxPages: 2` on `/lab/shop` returns all 16 items with `pagesFetched: 2`.
3. **`v2` Hashed Classes**: CSS-in-JS hashed class names and extra wrapper `<div>`s. Self-healing repairs selectors automatically (including over live Playwright + Edge on `/lab/spa`) and records a new blueprint revision and diff.
4. **`v3` Structural Rewrite**: Cards become a `<table>` (and jobs table becomes a card grid) with reordered fields and changed tags. Tier 2 deterministic synthesis recovers full extraction and preserves pagination.
5. **`v4` Maintenance Page**: Maintenance view with zero items (client-rendered on `/lab/spa`). Self-healing refuses to hallucinate data, returns `ok: false` (HTTP `502` / MCP `isError: true`), and leaves the blueprint unchanged.

## Verification & Test Suite

The Vitest suite runs **9 test files / 44 tests** (`npm test`), including:

- **Live Headless SPA & SSRF Suite (`tests/headless-spa.test.ts`)**: Verifies static HTTP sees 0 items on `/lab/spa`, auto-SPA discovery switches to Playwright + Edge and captures `/lab/spa/api/catalog`, live self-healing works across `v1`–`v3` with honest non-mutating failure on `v4`, real `@modelcontextprotocol/sdk` Streamable HTTP MCP calls survive mutations, and Chromium `context.route` blocks both 302 redirects and in-page `fetch()`/`<script>` requests to `169.254.169.254`.
- **Full Interactive UI E2E Suite (`tests/ui-e2e.test.ts`)**: Drives real Playwright + Edge against built `dist/web` served by `createApp()` across Discover Modal, Tool Playground (`maxPages: 2`), OpenAPI/MCP tabs, 3-site Drift Lab, Self-Heal Log & rollback modal, Blueprint Inspector (`Headless JS` + Captured XHR/JSON APIs + custom tool creation), Settings (`Playwright + Microsoft Edge Ready`), and mobile `390×844` overflow checks across every tab with zero console/page errors.
- **Discovery, Healing, Drift Lab & API Suites**: Covers pagination (`maxPages: 2` across `v1`–`v3`), duplicate-class Hacker News table naming (`rank`, `title`, `url`), `/api/runtime/status`, `/health` `headless`, `/lab/spa` preview, and clean `createApp().close()` teardown with zero orphan browser processes.
- **Zero-Comments Policy (`tests/no-comments.test.ts`)**: Enforces zero code comments across `src/**`, `tests/**`, and root config files.

## Security Notes

- **SSRF Protection**: Only `http:` and `https:` are permitted. Cloud metadata hosts (`169.254.169.254`, etc.), link-local ranges, private IPv4/IPv6 ranges, and IPv4-mapped IPv6 addresses (dotted-quad and hex forms such as `[::ffff:a9fe:a9fe]`) are blocked.
- **Redirect & Headless Route Safety**: HTTP fetches use `redirect: 'manual'` and validate each `Location` hop with `assertSafeUrl` (up to 5 hops). Headless Chromium contexts attach `context.route('**/*')` calling `assertSafeUrl` on every request (allowing only inline `data:`, `blob:`, and `about:` schemes) before connecting.
- **Localhost Default**: `allowLocalhost` defaults to `false` in app settings. The built-in `/lab/*` routes are exempted locally, while other localhost ports require explicit opt-in.
- **Secret Handling**: `GET /api/settings` always masks stored LLM API keys, and `PUT /api/settings` ignores masked placeholders (`***` / `•••`) so existing keys are never overwritten.
- **Local-Only Unauthenticated Default**: By design for local developer workflows, `/api/*` and `/mcp/*` have no auth middleware and the server binds to `127.0.0.1` by default. Do not expose it directly to untrusted networks without placing an authenticated reverse proxy in front.

## Known Limitations

- Optional `playwright-core` is not bundled in `package.json` dependencies; it is detected dynamically when installed locally or in a parent `node_modules` directory alongside Microsoft Edge / Chromium, falling back gracefully to static HTTP fetch when unavailable.
- Tier 3 LLM healing was verified in tests using mocked Gemini, OpenAI, Anthropic, and Ollama HTTP responses because no live cloud LLM API keys or local Ollama daemon were configured in the test environment.
- Studio UI is local-only and unauthenticated by default.
