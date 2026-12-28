# web2mcp

Turn any website into a self-healing **MCP server** (Streamable HTTP & stdio), **REST API**, and **OpenAPI 3.1** specification — with a built-in **Drift Lab** and dark-mode **Studio UI**.

## Architecture

1. **Discovery Engine (`src/server/discovery/`)**
   - Fetches pages with timeout, retries, backoff, and SSRF protection (`fetcher.ts`), with an optional pluggable headless browser adapter (`playwright-core`).
   - Extracts JSON-LD (`@graph` flattening), OpenGraph, meta tags, `__NEXT_DATA__`, `__NUXT__`, and RSS/Atom feeds (`structuredExtractor.ts`).
   - Detects repeating collections (cards, lists, tables including nested layout tables), search forms, pagination links, and auto-discovers `get_<entity>_detail` tools from linked detail pages (`domAnalyzer.ts`).
   - Computes a `SemanticFingerprint` per container and field (`fingerprint.ts`) with clean, hash-stripped CSS selectors.
2. **Persistence Store (`src/server/store/blueprintStore.ts`)**
   - Pure JS/TS atomic temp-file-rename JSON store under `data/` (configurable via `--data-dir` or `WEB2MCP_DATA_DIR`), with per-key async locking.
   - Tracks immutable blueprint revisions (`v1`, `v2`, ...) with forward-version rollback, append-only heal events, and masked LLM API key settings.
3. **Multi-Tier Self-Healing Engine (`src/server/healing/`)**
   - Distinguishes transient upstream failures (`5xx`, `429`, `408`, timeouts, network errors) from structural DOM drift so transient outages never mutate blueprints.
   - Handles legitimate zero-match search queries (`ok: true`, `itemCount: 0`, `data: []`) without triggering healing.
   - **Tier 1 (`tier1Fallback.ts`)**: Tries stored `fallbackSelectors` and structured metadata fallbacks (JSON-LD, OpenGraph).
   - **Tier 2 (`tier2Synthesizer.ts`)**: Zero-API-key deterministic DOM re-synthesis scoring candidates via `SemanticFingerprint` (valueType regex, token Jaccard similarity, synonym expansion, tag/length/depth match, wrapper unwrapping, and table/card conversions).
   - **Tier 3 (`tier3LlmHealer.ts`)**: Optional LLM repair supporting Gemini, OpenAI, Anthropic, and Ollama via `fetch`. Sends a compact sanitized DOM skeleton (scripts, styles, and comments stripped) and strictly dry-run validates every proposed selector before accepting.
   - **Honest Failure**: Refuses empty/maintenance pages (e.g., Drift Lab `v4`) without hallucinating data or mutating the blueprint.
4. **Servers & Studio UI**
   - **MCP Server (`src/server/mcp/`)**: Stateless Streamable HTTP at `/mcp/:slug` and `stdio` CLI transport, registering every tool with Zod schemas and live `site://<slug>/spec`, `site://<slug>/health`, and `site://<slug>/heal-log` resources.
   - **OpenAPI 3.1 Generator (`src/server/openapi/generator.ts`)**: Emits OpenAPI 3.1 JSON for `/api/v1/:slug/:toolName` with execution and healing envelopes.
   - **Watchdog Scheduler (`src/server/watchdog/scheduler.ts`)**: Configurable periodic health checks and proactive auto-healing.
   - **Drift Lab (`src/server/lab/driftLabRouter.ts`)**: Built-in mutating demo sites (`/lab/shop`, `/lab/jobs`) supporting `v1`–`v4`.
   - **Studio UI (`src/web/`)**: React + Vite + Tailwind dark-mode workspace (Playground, Blueprint Inspector, Self-Heal Log & Revisions, Drift Lab, Settings).

## Quickstart

```bash
npm install
npm run build
npm start
```

The server binds to `http://127.0.0.1:4321` by default:

- Studio UI: `http://127.0.0.1:4321`
- Drift Lab: `http://127.0.0.1:4321/lab/shop` and `http://127.0.0.1:4321/lab/jobs`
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
node dist/cli/index.js serve-mcp books --data-dir ./data
node dist/cli/index.js check books --data-dir ./data
node dist/cli/index.js invoke books list_items '{"limit":5}' --no-heal --dry-run
```

## Key API & MCP Endpoints

- **Discovery & Sites**: `GET /api/sites`, `POST /api/sites`, `POST /api/sites/discover`, `GET|PATCH|DELETE /api/sites/:slug`
- **Tools**: `POST /api/sites/:slug/tools`, `DELETE /api/sites/:slug/tools/:toolName`
- **Execution**: `GET|POST /api/sites/:slug/tools/:toolName/invoke` (supports `params`, `autoHeal`, `skipHealing`, `dryRun`, `allowLocalhost`) and `GET|POST /api/v1/:slug/:toolName`
- **Health & Revisions**: `POST /api/sites/:slug/check`, `GET /api/sites/:slug/revisions`, `GET /api/sites/:slug/revisions/:version`, `POST /api/sites/:slug/revisions/:version/rollback`
- **Contracts & Configs**: `GET /api/sites/:slug/openapi.json`, `GET /api/sites/:slug/mcp-config` (returns absolute `stdio` CLI args with `--data-dir` for Claude Desktop plus Streamable HTTP configs for Cursor and Antigravity)
- **Observability & Control**: `GET /api/heal-events`, `GET|PUT /api/settings`, `GET|POST /api/lab/state`, `GET /api/lab/preview/:site/:version`, `GET /api/watchdog/status`, `POST /api/watchdog/run`
- **MCP Resources**: `site://<slug>/spec`, `site://<slug>/health`, `site://<slug>/heal-log`

## Built-in Drift Lab Walkthrough

1. Open the Studio UI (or call `POST /api/sites/discover` with `http://127.0.0.1:4321/lab/shop` and `allowLocalhost: true`).
2. **`v1` Baseline**: Clean semantic HTML. Invoking `list_products` succeeds with `healed: false`.
3. **`v2` Hashed Classes**: CSS-in-JS hashed class names and extra wrapper `<div>`s. Self-healing repairs selectors automatically and records a new blueprint revision and diff.
4. **`v3` Structural Rewrite**: Cards become a `<table>` (and jobs table becomes a card grid) with reordered fields and changed tags. Tier 2 deterministic synthesis recovers full extraction.
5. **`v4` Maintenance Page**: HTTP 200 maintenance page with zero items. Self-healing refuses to hallucinate data, returns `ok: false` (HTTP `502` / MCP `isError: true`), and leaves the blueprint unchanged.

## Security Notes

- **SSRF Protection**: Only `http:` and `https:` are permitted. Cloud metadata hosts (`169.254.169.254`, etc.), link-local ranges, private IPv4/IPv6 ranges, and IPv4-mapped IPv6 addresses (dotted-quad and hex forms such as `[::ffff:a9fe:a9fe]`) are blocked.
- **Redirect Safety**: HTTP fetches use `redirect: 'manual'` and validate each `Location` hop with `assertSafeUrl` (up to 5 hops) before connecting.
- **Localhost Default**: `allowLocalhost` defaults to `false` in app settings. The built-in `/lab/*` routes are exempted locally, while other localhost ports require explicit opt-in.
- **Secret Handling**: `GET /api/settings` always masks stored LLM API keys, and `PUT /api/settings` ignores masked placeholders (`***` / `•••`) so existing keys are never overwritten.
- **Local-Only Unauthenticated Default**: By design for local developer workflows, `/api/*` and `/mcp/*` have no auth middleware and the server binds to `127.0.0.1` by default. Do not expose it directly to untrusted networks without placing an authenticated reverse proxy in front.

## Known V1 Limitations

- Optional `playwright-core` is not bundled; JS-only SPA rendering uses a pluggable headless adapter interface and falls back gracefully to HTTP fetch when absent.
- Pagination links are detected in discovery, but automatic multi-page crawling is not yet implemented.
- Duplicate-class table columns (such as Hacker News using `<td class="title">` for both rank and headline) may produce imperfect field names (`title` / `field_1`) even when extraction succeeds.
- Tier 3 LLM healing was verified in tests using mocked Gemini, OpenAI, Anthropic, and Ollama HTTP responses because no live API keys or local Ollama daemon were configured in the test environment.
- Studio UI is local-only and unauthenticated by default.
