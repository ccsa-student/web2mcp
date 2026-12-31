# web2mcp

**web2mcp** turns any website into a self-healing **MCP server**, **REST API**, and **OpenAPI 3.1** specification. Give it a URL and it discovers collections, promotes hidden JSON/GraphQL APIs, and generates typed tools your AI agents can call immediately. When a site renames CSS classes, restructures JSON payloads, or moves an API endpoint, web2mcp verifies a repair against canary checks before updating your blueprint.

> Contributing or exploring internals? Start at [AGENTS.md](AGENTS.md), the system map in [map/AGENTS.md](map/AGENTS.md), and change-impact routing in [map/effects/CONTEXT.md](map/effects/CONTEXT.md).

## Quickstart

### Studio UI & Server

Start the local Studio UI, REST API, and Streamable HTTP MCP server:

```bash
npm install
npm run build
npm start
```

Open `http://127.0.0.1:4321` for the Studio UI. Your tools are served at:

- **MCP (Streamable HTTP):** `http://127.0.0.1:4321/mcp/<slug>`
- **REST Tool Invocation:** `http://127.0.0.1:4321/api/v1/<slug>/<toolName>`
- **Built-in Drift Lab:** `http://127.0.0.1:4321/lab/shop`, `/lab/jobs`, and `/lab/spa`

### Install Globally (`npm` / `npx`)

Install from npm (or run without installing via `npx`) and launch the Studio UI straight into your browser:

```bash
npm install -g web2mcp
web2mcp serve --open
```

When no `--data-dir` or `WEB2MCP_DATA_DIR` is set, blueprints and encrypted sessions are stored in your OS user-data directory (`%APPDATA%\web2mcp` on Windows, `~/Library/Application Support/web2mcp` on macOS, or `~/.local/share/web2mcp` on Linux). `playwright-core` is listed as an optional dependency so headless SPA features work automatically using your installed Edge or Chrome browser.

### Desktop App (Electron)

An Electron desktop wrapper lives in `desktop/` and ships the local server and Studio UI in a native window with a system tray icon, clean browser shutdown on quit, and GitHub Releases auto-update support (Windows `.exe`, macOS `.dmg`, Linux `.AppImage`):

```bash
npm run desktop:install
npm run desktop:dev
npm run desktop:dist
```

Tagging a release `v*` triggers `.github/workflows/release-desktop.yml` to build desktop installers for Windows, macOS, and Linux. Code signing certificates should be configured before public distribution to avoid OS SmartScreen/Gatekeeper warnings.

### Instant MCP CLI

Discover a site (or pass a saved slug) and serve it immediately over stdio, or wire it into your MCP client:

```bash
web2mcp mcp https://books.toscrape.com/
web2mcp mcp books
web2mcp install books --client claude
web2mcp install books --client cursor
```

Run `npm link` once after `npm run build` to enable the `web2mcp` command globally, or use `npm run cli -- <command>` without linking.

> **Windows PowerShell note:** If script execution policy blocks `npm` or `npx`, use `npm.cmd` and `npx.cmd` instead.

## Try Self-Healing in 60 Seconds (Built-in Drift Lab)

web2mcp ships with three mutating demo sites so you can watch self-healing happen safely on localhost: `/lab/shop` (paginated product catalog), `/lab/jobs` (job board table), and `/lab/spa` (client-side JS app with REST and GraphQL APIs).

1. **Baseline (`v1`):** In Studio UI, discover `http://127.0.0.1:4321/lab/spa` (with localhost allowed), or run the same flow on `/lab/shop` or `/lab/jobs`. web2mcp detects the SPA, captures its JSON API, verifies it over plain HTTP, and creates direct API tools alongside DOM tools.
2. **Minor drift (`v2`):** Switch the lab site to `v2` to rename JSON keys, move payload paths, or scramble CSS classes. Invoke the tool again — Tier 2 deterministic healing remaps the fields and restores live data without needing an LLM key or browser relaunch.
3. **Major rewrite (`v3`):** Switch to `v3` to return `404` on the old API endpoint or rewrite the layout (such as turning the jobs table into a card grid). Tier 2.5 rediscovers the moved endpoint in the SPA and Tier 2 adapts to the new DOM layout automatically.
4. **Outage (`v4`):** Switch to `v4` to serve a maintenance page. web2mcp recognizes the outage, fails honestly with no fabricated data, and leaves your working blueprint untouched.

A fourth endpoint, `/lab/auth`, lets you test cookie-gated pages, the encrypted Session Vault, and non-mutating `auth_expired` refusals.

## Try Rotating Proxies in Two Minutes

1. In a fresh copy, run `npm install` and `npm run dev:all`, then open `http://localhost:5173`. Close the desktop app first, because it uses the same port. In a second terminal, start three small local proxies with `npm run demo:proxies`.
2. Discover `http://127.0.0.1:4321/lab/shop`, paste the three printed lines into **Settings > Proxies** and switch them on.
3. Run a tool three times: the Playground and the terminal show the three proxies taking turns.
4. Type `1`, `2` or `3` in the terminal to stop the proxy whose turn is next, and run again. The Playground shows `refused the connection →` and the proxy that took over; Settings shows the pause. Type the number again to start it: it takes part again when its pause is over, or at once if you enter the shop's address in Settings and press **Test all**.
5. Stop all three: the run says that no proxy works, and the tool keeps its version.

## Key Features

### Auto-Discovery & Direct API Promotion
- Handles static HTML (cards, lists, academic `<dl>` lists, and tables), search forms, and client-side JS SPAs via optional Playwright with Microsoft Edge or Chromium.
- Captures GET, POST, and GraphQL XHR endpoints during discovery and promotes verified JSON APIs into fast direct tools with automatic DOM fallback if an API later breaks or gates access.
- Supports HTML next-page links, JSON cursor/page/offset/`Link` header pagination, and bounded scroll pagination.

### Self-Healing You Can Trust
- Every repair candidate passes Canary verification to catch collapsed item counts, repeated constant values, or broken field coverage before anything is saved.
- Choose a per-site heal policy: **Auto-Heal**, **Propose Only** (review Before/After sample diffs and approve or reject in the UI), or **Off** (fail cleanly without mutating blueprints).
- Keeps immutable version history (`v1`, `v2`, ...) with one-click rollback whenever you want to revert a change.

### Connect Anywhere
- Serve tools over **Streamable HTTP** (`/mcp/:slug`), **stdio**, or the one-command `mcp <url>` CLI.
- Toggle optional sandboxed **MCP Code Mode** (`describe_tools` + `execute_code`) per site or with `--code-mode` so agents can chain multiple tool calls in one turn inside an isolated JS sandbox.
- Export any site as a standalone portable Node.js MCP package (with optional Dockerfile and redacted header placeholders) from the CLI or as a one-click `.zip` in Studio UI.
- Exposes every tool as a clean **REST endpoint** (`POST /api/v1/:slug/:toolName`) with an auto-generated **OpenAPI 3.1** spec.

### Authenticated & Interactive Sites
- Use the sandboxed **Visual Field Picker** to click elements on a sanitized snapshot and tune container or field selectors using **Parent**, **Child**, and **Undo** nudge controls with live match previews.
- Log in interactively with `web2mcp login <slug>` to save cookies and storage in an AES-256-GCM encrypted local **Session Vault** with strict origin scoping.
- Run **Interactive Action Macros** (`click`, `fill`, `select`, `wait`, `scroll`) for dynamic flows, complete with self-healing step selectors.

### Rotating Proxies
- Paste the proxies you already have (`http://user:password@host:port`, `host:port` or `host:port:user:password`) into **Settings > Proxies** and switch them on. web2mcp spreads its website visits over them; it does not find or sell any.
- One run keeps one proxy, the next run takes the one that has rested longest, and a site you are logged in to stays on the same one while that proxy works. A broken proxy is skipped, paused for 30 seconds (up to 10 minutes if it keeps failing) and comes back by itself. So is one that accepts visits to three different sites in a row and drops them all without an answer.
- **Never a way around a refusal:** a `403`, `429` or CAPTCHA page is the site's answer. It is reported as it is and never causes a switch. Pauses and limits count per site, however many proxies there are.
- **Never a silent direct visit:** if no proxy works, the run fails with a clear message and the tool is left unchanged. Hosts listed under **Connect directly** and addresses on your own computer (except the Drift Lab, so you can try it) are the only exceptions, and the Playground shows which proxy served each run.

### Studio UI & Developer QoL
- Navigate sites, tools, and quick actions from anywhere with the `Ctrl+K` / `Cmd+K` command palette.
- Enable per-tool **response caching** with configurable TTL and instant bypass when you need fresh upstream data.
- Stay in sync with live Studio UI updates for heals, pending proposals, and watchdog checks.
- Run periodic **Watchdog** checks with optional HMAC-signed webhook alerts for heals, failures, and expired sessions.
- Inspect your setup and manage integrations quickly with `doctor`, `list`, `status`, and `install` CLI commands.

## How Self-Healing Works

| Tier | Method | When It Runs & What It Does |
| --- | --- | --- |
| **Tier 1** | Stored Fallbacks | Tries previously saved fallback selectors, alternate JSON keys, and structured metadata (JSON-LD, OpenGraph). |
| **Tier 2** | Deterministic (no API key) | Re-scores DOM candidates and JSON object arrays using semantic fingerprints, value types, synonyms, and layout cues. |
| **Tier 2.5** | Headless Endpoint Rediscovery | On JSON API `404`/`410` responses, re-opens the page with Playwright to capture moved XHR endpoints and remap fields. |
| **Tier 3** | Optional LLM Repair | Sends a compact sanitized DOM skeleton or JSON sample to OpenRouter, Gemini, OpenAI, Anthropic, or Ollama and dry-run validates proposals before accepting. |
| **Honest Failure** | Non-Mutating Refusal | Detects outages (`5xx`/`429`/timeouts), expired logins (`401`/`403` or login walls), and maintenance pages — refuses to hallucinate data or mutate blueprints. |

## Common CLI Commands

All commands accept `--data-dir <path>` (or `--data-dir=<path>` / `WEB2MCP_DATA_DIR`). Run `web2mcp <command> --help` for options and examples, or `web2mcp --version` for the installed version.

| Command | Example | Purpose |
| --- | --- | --- |
| `serve` | `web2mcp serve --open` | Start the Studio UI, REST API, and Streamable HTTP MCP server (and optionally open the browser). |
| `mcp` | `web2mcp mcp https://books.toscrape.com/ --code-mode` | Serve a saved slug or discover a URL over stdio MCP (`--print-config` prints client JSON; `serve-mcp` alias supported). |
| `install` | `web2mcp install books --client claude --dry-run` | Add a saved site to Claude Desktop, Cursor, or Antigravity config (`--mode http`, `--code-mode`). |
| `discover` | `web2mcp discover https://books.toscrape.com/ --slug books` | Crawl a site and save its blueprint (`--allow-localhost`, `--headless` supported). |
| `list` (`ls`) | `web2mcp ls --json` | List all saved sites in the current data directory. |
| `status` | `web2mcp status books --json` | Inspect health, versions, tools, and session info for a saved site (or omit slug for summary). |
| `login` | `web2mcp login my-site` | Open a browser session and store encrypted cookies/storage locally. |
| `export` | `web2mcp export books --out ./books-mcp` | Generate a standalone portable MCP server folder with redacted header placeholders. |
| `invoke` (`run`) | `web2mcp run books list_items '{"maxPages":2}'` | Execute a tool directly and print JSON output (`--no-heal`, `--dry-run`). |
| `check` | `web2mcp check books` | Run a health check against a saved site. |
| `doctor` | `web2mcp doctor --json` | Check Node, browser/Playwright readiness, data store, and config health. |

## Configuration & Security Defaults

Copy [.env.example](.env.example) to `.env` if you want to configure ports, data directories, auth tokens, or LLM provider keys (like `OPENROUTER_API_KEY`, `GEMINI_API_KEY`, `OPENAI_API_KEY`, or `ANTHROPIC_API_KEY`). Environment variables always take precedence over `.env`, and API keys loaded from the environment are never written to disk.

- **Localhost by default:** The server binds to `127.0.0.1:4321` and refuses to bind to non-loopback hosts unless `WEB2MCP_API_TOKEN` or `WEB2MCP_ALLOW_UNAUTHENTICATED_REMOTE=true` is set.
- **Optional Bearer auth:** Setting `WEB2MCP_API_TOKEN` protects `/api/*`, `/api/v1/*`, and `/mcp/*` using timing-safe Bearer or `X-API-Key` verification while keeping the Studio unlock screen loadable.
- **SSRF, DNS-rebinding, CORS & Host guards:** Outgoing fetches and headless requests block private/link-local/metadata IPs after DNS resolution, validate redirect hops manually, and strip sensitive headers cross-origin. Loopback mode rejects foreign `Origin` and `Host` headers.
- **Proxies:** User names and passwords are encrypted on disk, shown masked in Studio, and never given to agents, REST callers, logs or exports. SOCKS is not supported. Webhooks and LLM calls always go out directly. Two things to know: a proxy looks up the host name again in its own network, so the check for private addresses is less certain than without one, and a page that uses WebRTC can contact servers without the proxy. A login or recording window opened for a host that connects directly stays direct for everything you open in it.
- **`POST`-only JSON tool invocation:** Tool invoke endpoints require `POST` with `Content-Type: application/json`, returning `405` for `GET` and `415` for non-JSON requests.
- **Encrypted local sessions:** Saved browser sessions are encrypted on disk with AES-256-GCM using `WEB2MCP_SESSION_SECRET` or a local `0600` key file, and cookies are strictly scoped to their origin.

## Development, Testing & Deep Dive

Run the full-stack dev server, typecheck, test suite, and optional live-site eval harness:

```bash
npm run dev:all
npm run typecheck
npm test
npm run eval:live -- --max-sites 6
```

You can also run the backend (`npm run dev`) and Vite frontend (`npm run dev:web`) separately.

### Good to Know
- **Optional headless browser:** `playwright-core` is an optional dependency. When installed alongside Microsoft Edge or Chromium, web2mcp enables SPA rendering, Tier 2.5 rediscovery, and action macros automatically; otherwise it falls back gracefully to static HTTP.
- **Dependency audit note:** After upgrading `zod` to `4.6.7`, `npm audit --omit=dev` reports 9 remaining transitive advisories under `cheerio@1.2.0` (`css-what`, `domutils`, `parse5`) whose suggested fix downgrades to `cheerio@0.22.0` (`--force`), which is intentionally avoided.

For architecture, full endpoint lists, test suite details, and contributor conventions, see [AGENTS.md](AGENTS.md), [map/AGENTS.md](map/AGENTS.md), and [map/effects/CONTEXT.md](map/effects/CONTEXT.md).
