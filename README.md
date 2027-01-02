# web2mcp

**web2mcp** turns any website into a self-healing **MCP server**, **REST API**, and **OpenAPI 3.1** specification. Give it a URL and it discovers collections, promotes hidden JSON/GraphQL APIs, and generates typed tools your AI agents can call immediately. The rest of the site follows page by page, when you or an agent ask for it. When a site renames CSS classes, restructures JSON payloads, or moves an API endpoint, web2mcp verifies a repair against canary checks before updating your blueprint.

> Contributing or exploring internals? Start at [AGENTS.md](AGENTS.md), the system map in [map/AGENTS.md](map/AGENTS.md), and change-impact routing in [map/effects/CONTEXT.md](map/effects/CONTEXT.md).

## Quickstart

web2mcp needs Node.js 20.18.1 or newer (`node --version`).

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

### Install from Source

web2mcp is not on npm yet. The npm package named `web2mcp` belongs to someone else and is not this project, so do not install or run it. Get web2mcp from its source repository instead, then open the Studio UI straight in your browser:

```bash
git clone https://github.com/ccsa-student/web2mcp.git
cd web2mcp
npm install
npm run build
npm link
web2mcp serve --open
```

`npm link` makes the `web2mcp` command work in every folder.

If you installed or linked `web2mcp` before, run `npm uninstall -g web2mcp` first; otherwise `npm link` stops with "file already exists".

When no `--data-dir` or `WEB2MCP_DATA_DIR` is set, blueprints and encrypted sessions are stored in your OS user-data directory (`%APPDATA%\web2mcp` on Windows, `~/Library/Application Support/web2mcp` on macOS, or `~/.local/share/web2mcp` on Linux). `playwright-core` is listed as an optional dependency so headless SPA features work automatically using your installed Edge or Chrome browser.

### Desktop App (Electron)

An Electron desktop wrapper lives in `desktop/` and ships the local server and Studio UI in a native window with a system tray icon, clean browser shutdown on quit, and GitHub Releases auto-update support (Windows `.exe`, macOS `.dmg`, Linux `.AppImage`). It also notifies you when a tool [waits for your yes](#asking-first):

```bash
npm run desktop:install
npm run desktop:dev
npm run desktop:dist
```

Tagging a release `v*` triggers `.github/workflows/release-desktop.yml` to build desktop installers for Windows, macOS, and Linux, once the type check and tests in `.github/workflows/test.yml` pass. Code signing certificates should be configured before public distribution to avoid OS SmartScreen/Gatekeeper warnings.

### Instant MCP CLI

Discover a site (or pass a saved slug) and serve it immediately over stdio, or wire it into your MCP client:

```bash
web2mcp mcp https://books.toscrape.com/
web2mcp mcp books
web2mcp install books --client claude
web2mcp install books --client cursor
```

The `web2mcp` command comes from `npm link` (see [Install from Source](#install-from-source)). Without it, use `npm run cli -- <command>` inside the repository.

> **Windows PowerShell note:** If script execution policy blocks `npm` or `npx`, use `npm.cmd` and `npx.cmd` instead.

## Try Self-Healing in 60 Seconds (Built-in Drift Lab)

web2mcp ships with three mutating demo sites so you can watch self-healing happen safely on localhost: `/lab/shop` (paginated product catalog), `/lab/jobs` (job board table), and `/lab/spa` (client-side JS app with REST and GraphQL APIs).

1. **Baseline (`v1`):** In Studio UI, discover `http://127.0.0.1:4321/lab/spa` (with localhost allowed), or run the same flow on `/lab/shop` or `/lab/jobs`. web2mcp detects the SPA, captures its JSON API, verifies it over plain HTTP, and creates direct API tools alongside DOM tools.
2. **Minor drift (`v2`):** Switch the lab site to `v2` to rename JSON keys, move payload paths, or scramble CSS classes. Invoke the tool again — Tier 2 deterministic healing remaps the fields and restores live data without needing an LLM key or browser relaunch.
3. **Major rewrite (`v3`):** Switch to `v3` to return `404` on the old API endpoint or rewrite the layout (such as turning the jobs table into a card grid). Tier 2.5 rediscovers the moved endpoint in the SPA and Tier 2 adapts to the new DOM layout automatically.
4. **Outage (`v4`):** Switch to `v4` to serve a maintenance page. web2mcp recognizes the outage, fails honestly with no fabricated data, and leaves your working blueprint untouched.

A fourth endpoint, `/lab/auth`, lets you test cookie-gated pages, the encrypted Session Vault, and non-mutating `auth_expired` refusals.

## Grow a Site's Map

Discovery turns one page into tools. The **Map** tab shows the rest of the site as a tree: pages with the same kind of address, such as all products, form one branch, and you add tools branch by branch.

1. Discover `http://127.0.0.1:4321/lab/shop` and open **Map**. Below Home there is a branch `/lab/shop/item/{slug}` with 10 pages.
2. Press **Grow**. web2mcp opens a few of these pages, builds a tool that works on them and shows its fields and sample items.
3. Press **Approve**. Agents, the REST API and OpenAPI now have `get_item`, with the page as an input (for example `prod-102`). **Discard** or **Remove** takes it back, and a switch hides a branch from agents.

**Agents can ask for more themselves.** Every connected site offers the MCP tool `explore_page`: without input it lists the branches, with a branch it explores it. By default the result waits for your approval. **Agent growth** on the Map tab changes this to **Auto** (live at once, but never for a site with a saved login) or **Off**.

Limits: 3 levels, 60 branches and 25 explored branches per site, 10 per hour by agents. Addresses whose path or query names an action, such as `/buy/3`, `/order/3/cancel`, `/account/close`, `/logoff` or `/abmelden`, are never explored. web2mcp knows such words in English, German, French, Spanish, Italian, Portuguese and Dutch. Pages that only have one in a longer name, such as `/buying-guide`, can be explored, unless the name starts or ends with such a verb and an id follows it, such as `/buy-ticket/3` or `/reise-stornieren/5`, or it is two words long and comes right after an id, such as `/bookings/5/cancel-trip`. To be safe, almost every name that starts with a word like `logout`, `delete` or `remove` is skipped, such as `/delete-old-files`. A page tool refuses an input that leads to an action, such as `logout` for `/account/{slug}` or `?action=delete`. For such inputs only whole words count: `delete-account` is let through. Tools whose own address contains the word, and action macros that you set up, still work. Health checks leave out tools whose own address would buy, change, cancel or log out. Older sites show **Map this site** first. Pages that need JavaScript or a login have been tested less than plain ones.

## Find More APIs

Three buttons on the Map tab look for JSON APIs. The results appear under **Suggested APIs**. web2mcp offers only calls that read data, and calls none of them before you press **Add as tool**.

- **Check published files** reads `robots.txt`, the sitemap and an OpenAPI or Swagger description, if the site has them. Discovery already does this once. Sitemap pages become branches. The Drift Lab publishes none of these files, so try it on your own site.
- **Search scripts** reads the site's JavaScript files as text and lists the addresses in them. Try it on `/lab/spa`: it finds `/lab/spa/api/item/{id}`. Enter `gad-301` as the example, add it, and you have `get_item_api`. It misses addresses that a script puts together in several steps.
- **Record** opens a browser window. Use the site as usual, press **Stop**, and the reading calls that the site made are listed. A recording lasts at most 30 minutes, needs Edge or Chrome and can be started only on the computer that runs web2mcp. If you log in there, you are asked whether to keep the login. The site must be discovered first, so one that refuses web2mcp cannot be recorded yet.

Published and script suggestions are stored with the site. Recorded ones stay in memory until web2mcp stops, with field names but without the answers' values. Whether a call only reads is judged by its method and words, so some harmless calls are left out, and you should still look at an address before you add it.

## Asking First

Some tools change a website: they send a form, place an order or save a setting. web2mcp shows you the exact values of every such call first. One yes sends once. Without a yes, nothing is sent.

**Which tools ask.** On the Blueprint tab, **What it does** says **Reads** or **Changes the site** for every tool. A tool set to **Reads** runs without asking, also in scheduled checks, so if one of your tools sends something, set it to **Changes the site**. Action macros (saved clicks and inputs) start that way, all other tools as Reads. For now, macros can only be added through the API (`POST /api/sites/:slug/tools` with `actionSteps`).

Every tool needs its own name. Adding a tool under a name that is already taken is refused and nothing changes. Through the API (`POST /api/sites/:slug/tools`) the answer is status 409; to change a tool you already have, send it with its `id`.

**Where you answer.** Studio (`web2mcp serve --open`) or the desktop app must be running on the same data folder; your AI app does not start it. Open **Requests** there, read the values, then press **Send** or **Don't send**. The desktop app notifies you, unless its window is in front or the request came from Studio; a click opens **Requests**.

**In your AI app.** If your AI app runs web2mcp itself (`web2mcp install <slug> --client claude`) and supports such questions, you can tick **Settings > Also let me answer in my AI app** and press **Save Settings**. The question then appears in both places, or only in Studio if it is over 4,000 characters, and the first answer counts.

**How long it waits.** A request expires after 15 minutes, and a site can have 5 waiting. The agent's call returns after at most 45 seconds; later, the agent can look up the result with `check_request`.

**What the result means:**

| Result | Meaning |
| --- | --- |
| **Accepted** | All steps ran and the site answered. This does not prove that it worked, so read what the site said. |
| **Unclear** | It may or may not have worked. Check the website before you send it again. |
| **Not sent**, **Declined**, **Expired** | Nothing was sent. |

web2mcp never sends a request again by itself, but a website's own page can repeat a form. Asking for the same thing within 10 minutes of an Accepted or Unclear result shows a warning. **Requests** keeps the last 200, with their values encrypted on disk.

**What you should know:**

- **Other programs can answer too.** Any program that can reach web2mcp, such as an AI agent that can run commands on this computer, could press Send and read all requests with their values. `WEB2MCP_API_TOKEN` does not prevent this, because AI apps connected over HTTP hold the same token. An AI app that shows the question could also answer it itself.
- **Accepted can be wrong.** Opening another page, or data that the page sends to its own address, counts as an answer if no error code comes back. The site may have refused your values, or the order may never have gone out.
- **Unclear can mean that it worked.** For example, the answer opened in a new window, the last step sent nothing (such as closing a box), the page sent in the background to another address (`api.example.com` from `app.example.com`), or web2mcp or the computer stopped midway.
- **"Are you sure?" boxes do not work yet.** web2mcp always answers no, so the result is Unclear.
- **A wrong button can be pressed.** If a button or field is gone, web2mcp uses the one that fits its description best. The result says which it used.
- **Results are shared per site.** Any AI app connected to the same site can read a result with `check_request`. The values you sent are left out, but the page's text may repeat them.

## How Fresh and How Certain

Every answer of a tool that reads has a `trust` field, over MCP, REST, the command line and in Studio:

- `readAt`: when the data was read from the site.
- `fromCache`: whether it was kept from an earlier run.
- `certainty`: `high` (nothing looked odd), `medium` (usable, but read the reasons) or `low` (the run failed or values may be wrong).
- `reasons`: why, in plain words, such as a repair made during the run, a repair waiting for your approval, a warning, a page that could not be read, or missing values.

A list tool that can read several pages (`maxPages`, at most 5 in one run) gives each item once and also says how far it got:

- `pagesFetched`: how many pages it read.
- `hasMorePages`: whether the site has more, as far as its links and answers show. It is missing when they do not show it.
- `stoppedEarly`: why it stopped before the end or before the number of pages you asked for: `limit` (one run reads no more than 5 pages), `failed` (a page could not be found or read), `login` or `maintenance` (the site showed that in place of a page) or `repeated` (a page held only items already read).

After an early stop you still get what was read, with `medium` certainty.

`high` means that the checks web2mcp has found nothing odd. It does not prove that every value is right. Exported servers give the same field, as far as they know it.

## Rotate Proxies

Paste proxies that you already have into **Settings > Proxies** (`http://user:password@host:port`, `host:port` or `host:port:user:password`) and switch them on. web2mcp then spreads its website visits over them. It does not find or sell any, and SOCKS is not supported.

To try it with three small local proxies:

1. In a fresh copy, run `npm install` and `npm run dev:all`, then open `http://localhost:5173`. Close the desktop app first, because it uses the same port. In a second terminal, start three small local proxies with `npm run demo:proxies`.
2. Discover `http://127.0.0.1:4321/lab/shop`, paste the three printed lines into **Settings > Proxies** and switch them on.
3. Run a tool three times: the Playground and the terminal show the three proxies taking turns.
4. Type `1`, `2` or `3` in the terminal to stop the proxy whose turn is next, and run again. The Playground shows `refused the connection →` and the proxy that took over; Settings shows the pause. Type the number again to start it: it takes part again when its pause is over, or at once if you enter the shop's address in Settings and press **Test all**.
5. Stop all three: the run says that no proxy works, and the tool keeps its version.

How it chooses:

- One run keeps one proxy, and the next run takes the one that has rested longest. A site you are logged in to stays on the same one while that proxy works.
- A proxy that is broken is paused for 30 seconds, or up to 10 minutes if it keeps failing. So is one that drops visits to three different sites in a row without any answer. If it drops three visits in a row to the same site, only that site uses the other proxies first for 30 seconds. Drops are not counted for pages opened in the headless browser.
- **Never a way around a refusal:** any answer of the site, also a `403`, `429` or CAPTCHA page, is reported and never causes a switch.
- **Never a silent direct visit:** if no proxy works, the run fails and the tool stays unchanged. Only hosts under **Connect directly** and addresses on your own computer are visited without a proxy (the Drift Lab does use them, so you can try it).

Webhooks, AI calls and exported servers always connect directly. A proxy looks up host names in its own network, so the check for private addresses is less certain than without one, and a page that uses WebRTC can contact servers without the proxy. A login or recording window opened for a host that connects directly stays direct for everything you open in it.

## Key Features

### Auto-Discovery & Direct API Promotion
- Handles static HTML (cards, lists, academic `<dl>` lists, and tables), search forms, and client-side JS SPAs via optional Playwright with Microsoft Edge or Chromium.
- Captures GET, POST, and GraphQL XHR endpoints during discovery and promotes verified JSON APIs into fast direct tools with automatic DOM fallback if an API later breaks or gates access.
- Supports HTML next-page links, JSON cursor/page/offset/`Link` header pagination, and bounded scroll pagination. Items that appear again on a later page are returned once, by the same rule as within a page.
- Puts every table value under its own heading, also when rows start with a heading, when the headings fill two rows, or when a cell spans several rows or columns (its value is then given for each of them). A row that is one wide cell, such as a note below an item, is read under the first heading only. Headings of two rows are joined, such as `population_2010`. Rows that only name a section or add up a total are left out. In a table with cells that span, a field's selector can read `:column(2)`: the second column as you see it on the page. A table tool saved earlier keeps its old selectors until you refresh the site (`web2mcp discover <address> --slug <slug>`).
- Returns an item that a page shows twice, such as in a desktop and a mobile version or as a picture link and a text link, only once. Rows with the same link are merged only when they say the same: every value is equal (capitals and spacing do not count), or one row has nothing that the other lacks. Variants with another price, size or date are all returned. A different picture, rank or section heading alone does not keep two rows apart, but a different date in the heading does.
- Reads names and texts in any alphabet, such as Japanese, Chinese, Russian, Arabic and Hindi. Tool and field names stay in plain letters (a-z). A site named only in another alphabet gets its short name from its web address.
- Names each field after what the page says about its value: a column heading, a label, a tooltip or a name in the page's code. Class names come last, and names that only describe styling are never used. No two fields found on a page share a name; a second `size` becomes `size_2`. A field is called `field_1` only when the page says nothing about it, and AI-Assisted Discovery can then name it. In a list with a sale, `price` is what you pay for each item, and the crossed-out price is called `old_price`. An item that is not on sale has no `old_price`. A tool saved earlier keeps its field names until you refresh the site.
- Leaves tooltips, notes for screen readers and buttons that only offer an action, such as "Copy" or "Show more", out of a value that also has text of its own. A note for screen readers is kept only when it gives a figure that the visible text lacks, such as a rating. A note without a figure, such as a status that only screen readers are told, is left out of a value that has visible text. Any other button keeps its text.

### Self-Healing You Can Trust
- Every repair candidate passes Canary verification to catch collapsed item counts, repeated constant values, or broken field coverage before anything is saved.
- Notices quiet changes too. Every run with the usual inputs is compared with what the tool gave when it last worked well: how many items, which values, and whether they still differ. If the page still shows the earlier values in another place, the tool is repaired. A price that is struck through or marked as old is never taken for a repair. If that is not certain, as with a price that may now be the crossed-out one, you get the data with a warning, and the site counts as **degraded** until the page is right again or you press **This is right** in Studio. Sales, sold-out items, new items and shorter lists raise no warning. For this, the values of up to 60 items per tool are kept in your data folder. They never go into an export.
- Tells an empty search from a broken one. If a search finds nothing, web2mcp searches once for a word of an item in the site's own list and remembers the outcome for 10 minutes. If that gives items, your empty answer is real. If the tool cannot read them, it is repaired, or the call fails and says why. If the test gives nothing either, `trust` says that your empty answer is not certain. Health checks search for such a word anew each time, and a site where it gives nothing counts as **degraded**. Exported servers test searches too.
- Says when an item is gone. If the site sends an item's address on to its home page, a category or a search, or answers with a page such as "Product not found", the tool fails with `not_found`, and no repair is made from that page. If web2mcp is not sure that the page shows your item, you get the data with a warning and low certainty. A health check whose example item is gone moves to another one. Exported servers check this too.
- Choose a per-site heal policy: **Auto-Heal**, **Propose Only** (review Before/After sample diffs and approve or reject in the UI), or **Off** (fail cleanly without mutating blueprints).
- A repair changes only what it repaired. What you edit while it runs, or while a proposal waits for your answer, stays. If you changed the same part, yours wins, and a proposal that no longer fits is refused with the reason.
- Keeps immutable version history (`v1`, `v2`, ...) with one-click rollback whenever you want to revert a change.

### Connect Anywhere
- Serve tools over **Streamable HTTP** (`/mcp/:slug`), **stdio**, or the one-command `mcp <url>` CLI.
- Toggle optional sandboxed **MCP Code Mode** (`describe_tools` + `execute_code`) per site or with `--code-mode` so agents can chain multiple tool calls in one turn inside an isolated JS sandbox. Each script runs in its own process, so one that never ends or uses more than 512 MB of memory is stopped while the app keeps running. Tools that change the site are offered as normal tools beside it, because code cannot call them.
- Export any site as a standalone portable Node.js MCP package (with optional Dockerfile) from the CLI or as a one-click `.zip` in Studio UI. It contains the live tools, with placeholders for saved headers that you fill in through a `.env` file (Node 20.12 or newer), but no map, proxies or sessions. It repairs no quiet changes and warns about only one of them: the same text for every item. Tools that change the site are left out, because nobody could be asked; the exported README lists them. Over HTTP it follows the same token, `Host` and `Origin` rules as web2mcp (see [Configuration & Security Defaults](#configuration--security-defaults)), so its Docker image needs `WEB2MCP_API_TOKEN` to start.
- Exposes every tool as a clean **REST endpoint** (`POST /api/v1/:slug/:toolName`) with an auto-generated **OpenAPI 3.1** spec. A tool that changes the site answers `202` with a request and a `statusUrl` to check it.

### Authenticated & Interactive Sites
- Use the sandboxed **Visual Field Picker** to click elements on a sanitized snapshot and tune container or field selectors using **Parent**, **Child**, and **Undo** nudge controls with live match previews.
- Log in interactively with `web2mcp login <slug>` to save cookies and storage in an AES-256-GCM encrypted local **Session Vault** with strict origin scoping.
- Run **Interactive Action Macros** (`click`, `fill`, `select`, `wait`, `scroll`) for dynamic flows, complete with self-healing step selectors. They [ask you first](#asking-first).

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
| `mcp` | `web2mcp mcp https://books.toscrape.com/ --code-mode` | Serve a saved slug or discover a URL over stdio MCP (`--print-config` prints client JSON; `serve-mcp` alias supported). `--refresh` reads a saved site again: tools found again are replaced, but tools you edited or added in Studio are left alone and ones you renamed or deleted do not return. Your settings, other tools and branches stay, and you can roll back. It says what it changed, and stops without changing anything if the page now leads to a login or another host. |
| `install` | `web2mcp install books --client claude --dry-run` | Add a saved site to Claude Desktop, Cursor, or Antigravity config (`--mode http`, `--code-mode`). |
| `discover` | `web2mcp discover https://books.toscrape.com/ --slug books` | Crawl a site and save its blueprint (`--allow-localhost`, `--headless` supported). With the slug of a saved site at the same address, it refreshes that site. |
| `list` (`ls`) | `web2mcp ls --json` | List all saved sites in the current data directory. |
| `status` | `web2mcp status books --json` | Inspect health, versions, tools, and session info for a saved site (or omit slug for summary). |
| `login` | `web2mcp login my-site` | Open a browser session and store encrypted cookies/storage locally. |
| `export` | `web2mcp export books --out ./books-mcp` | Generate a standalone portable MCP server folder with redacted header placeholders. |
| `invoke` (`run`) | `web2mcp run books list_items '{"maxPages":2}'` | Execute a tool directly and print JSON output (`--no-heal`, `--dry-run`). `--accept` takes what the tool returns now as right, so that a warning about it stops. A tool that changes the site waits up to 45 seconds for your answer in Studio. With `--at 2025-03-01` it reads an [archived copy](#run-a-tool-on-an-old-copy-of-a-page) instead. |
| `check` | `web2mcp check books` | Run a health check against a saved site. |
| `doctor` | `web2mcp doctor --json` | Check Node, browser/Playwright readiness, data store, and config health. |

### Run a tool on an old copy of a page

`web2mcp invoke books list_items --at 2025-03-01` runs the tool on the Internet Archive's copy of the page nearest to that date, which may be long before or after it. The answer names the date of the copy and its address under `archived`, and links in the items point to the original site. Nothing is saved, repaired or cached, and only the first page is read.

This works for tools that read a page as plain HTML. Tools that change the site, read a JSON API, need a login or need a browser are refused. The archive is sent the page's address, including anything after the `?` and the values you pass, but never the site's saved headers, login or cookies.

## Configuration & Security Defaults

Copy [.env.example](.env.example) to `.env` if you want to configure ports, data directories, auth tokens, or LLM provider keys (like `OPENROUTER_API_KEY`, `GEMINI_API_KEY`, `OPENAI_API_KEY`, or `ANTHROPIC_API_KEY`). Environment variables always take precedence over `.env`, and API keys loaded from the environment are never written to disk.

- **Localhost by default:** The server binds to `127.0.0.1:4321` and refuses to bind to non-loopback hosts unless `WEB2MCP_API_TOKEN` or `WEB2MCP_ALLOW_UNAUTHENTICATED_REMOTE=true` is set.
- **Optional Bearer auth:** Setting `WEB2MCP_API_TOKEN` protects `/api/*`, `/api/v1/*`, and `/mcp/*` using timing-safe Bearer or `X-API-Key` verification while keeping the Studio unlock screen loadable. It does not separate you from your AI apps: see [Asking First](#asking-first).
- **SSRF, DNS-rebinding, CORS & Host guards:** Outgoing fetches and headless requests block private/link-local/metadata IPs after DNS resolution, validate redirect hops manually, and strip sensitive headers cross-origin. Loopback mode rejects foreign `Origin` and `Host` headers.
- **Saved request headers stay hidden:** Headers saved with a site, such as an API key, are encrypted on disk. If a page or an error repeats a saved credential, agents, REST callers and OpenAPI readers see `[hidden header]` instead. Very short values are not covered, and the management API behind Studio does return them, so set a token before others can reach it.
- **robots.txt is your choice:** **Settings > Respect robots.txt** is off by default. When on, agents cannot explore pages that the site asks robots to avoid, and their tool calls cannot lead there. Tools that you added for such a page yourself, your own runs, REST calls and health checks still work. If the file was never read, the first agent call reads it; if that fails, agents are refused for an hour. If it is too long to read fully (over 1,000 rules or 500 KB), agents stay off the whole site.
- **Proxy logins:** User names and passwords are encrypted on disk, shown masked in Studio, and never given to agents, REST callers, logs or exports.
- **`POST`-only JSON tool invocation:** Tool invoke endpoints require `POST` with `Content-Type: application/json`, returning `405` for `GET` and `415` for non-JSON requests.
- **Encrypted local sessions:** Saved browser sessions are encrypted on disk with AES-256-GCM using `WEB2MCP_SESSION_SECRET` or a local `0600` key file, and cookies are strictly scoped to their origin.

## Development, Testing & Deep Dive

Run the full-stack dev server, typecheck, test suite, and optional live-site eval harness:

```bash
npm run dev:all
npm run typecheck
npm test
npm run eval:live -- --max-sites 6
npm run benchmark:repair
```

You can also run the backend (`npm run dev`) and Vite frontend (`npm run dev:web`) separately.

`npm run benchmark:repair` shows how well self-healing works. It runs tools made from an old page on a changed version of the same page and counts the changes that were missed, repaired rightly or repaired wrongly. It runs offline in a few seconds. The latest numbers are in [benchmark/repair-results.txt](benchmark/repair-results.txt), and [benchmark/CONTEXT.md](benchmark/CONTEXT.md) explains them.

### Good to Know
- **Optional headless browser:** `playwright-core` is an optional dependency. When installed alongside Microsoft Edge or Chromium, web2mcp enables SPA rendering, Tier 2.5 rediscovery, and action macros automatically; otherwise it falls back gracefully to static HTTP.
- **Page encodings:** Pages, feeds and scripts are read in the encoding they state (byte order mark, `Content-Type` header, then the page's own meta tag, then its XML declaration), and as UTF-8 if they state none. Exported servers do the same.
- **Dates:** When web2mcp turns a date into the form `2025-04-08`, it works out whether the day or the month comes first from all dates of the column, across all pages read: a number above 12 decides, then the language the page states. If neither tells, you get the date as the page writes it, not a guess. Dates with dots are read day first, and month names are read in English, German, French, Spanish, Italian, Portuguese and Dutch. Exported servers do the same.
- **Prices:** Prices are recognised in the usual writings of 18 currencies, such as `$12.99`, `12,99 €`, `CHF 12.50`, `99 kr` and `1200円`. The text of the page stays. Beside it, a field `price` gets `price_amount` (`12.99`, a number) and `price_currency` (`EUR`). What is not certain is left out: there is no amount if the text holds a second number or a word such as `million`, or if the cents are set apart (`€12⁹⁹`). `1.299 €` gets one only if another price in the list shows whether the point marks thousands. A bare `$`, `kr` or `¥` gets its currency from what the page states, or else from the language it is marked with, such as `en-CA`. `en-US` does not count, as many shops outside the US use it too. Tools you saved earlier and newly exported servers do the same.
- **Dependency audit note:** After upgrading `zod` to `4.6.7`, `npm audit --omit=dev` reports 9 remaining transitive advisories under `cheerio@1.2.0` (`css-what`, `domutils`, `parse5`) whose suggested fix downgrades to `cheerio@0.22.0` (`--force`), which is intentionally avoided.

For architecture, full endpoint lists, test suite details, and contributor conventions, see [AGENTS.md](AGENTS.md), [map/AGENTS.md](map/AGENTS.md), and [map/effects/CONTEXT.md](map/effects/CONTEXT.md).

## License

[Apache License 2.0](LICENSE). If you pass web2mcp on, changed or not, keep the credits in [NOTICE](NOTICE).
