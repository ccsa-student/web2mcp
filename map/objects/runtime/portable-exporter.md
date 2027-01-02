---
type: object
cluster: runtime
universe: live
status: verified
verified: 2027-01-02
branch: main
entity: src/server/export/portableExporter.ts
description: Standalone portable Node.js MCP package exporter with secret header redaction and built-in Tier 1/2 self-healing
---

# PortableExporter

The **Export Standalone MCP** generator (code: `buildPortableExportBundle`, `writePortableExportToDir`, types `PortableExportBundle` / `ExportedFile`) turns any saved `SiteBlueprint` into a self-contained Node.js MCP server package (`blueprint.json`, `package.json`, `server.mjs`, optional `Dockerfile`, `.env.example`, `README.md`) that runs independently of `web2mcp` over `--stdio` or `--http`.

## Why this shape

Teams often want to deploy a single discovered site's MCP server into CI, Docker, or a teammate's Claude Desktop without running the full `web2mcp` Studio server. Turning every saved header into an origin-scoped `${WEB2MCP_HEADER_*}` placeholder, removing `capturedApis.requestHeaders` and masking saved credentials in the remaining text (`src/server/store/headerPrivacy.ts`) keeps saved header values out of exported bundles, while embedding SSRF/DNS/redirect guards and Tier 1/2 HTML & JSON self-healing inside `server.mjs` preserves resilience standalone.

## Shape

- Bundle (`PortableExportBundle`): `slug`, `siteName`, `exportedAt`, `files` (`ExportedFile[]`), `redactedHeaders`, `envVars`
- Emitted files: `blueprint.json`, `package.json`, `server.mjs` (line-1 shebang, zero non-shebang comments, `--stdio` default & `--http [--port 4321]` with `/mcp`, `/health`, timing-safe `WEB2MCP_API_TOKEN`), `Dockerfile` (omitted when `includeDocker: false`), `.env.example`, `README.md`, `NOTICE` (the credits of web2mcp, which the Apache license asks to pass on; the same words as the `NOTICE` at the root, checked by `tests/packaging-and-cli.test.ts`)
- HTTP door: like the app, `server.mjs` does not start on a non-loopback host without `WEB2MCP_API_TOKEN` or `WEB2MCP_ALLOW_UNAUTHENTICATED_REMOTE=true` (`assertSafeBind`, `src/server/export/portableExporter.ts:3463`). It refuses foreign `Origin` headers, and foreign `Host` headers while it listens on loopback; `WEB2MCP_ALLOWED_HOSTS` and `WEB2MCP_ALLOWED_ORIGINS` add to both (`createGuard`, `src/server/export/portableExporter.ts:3505`). The token guards `/mcp`; `/health` stays open; `--stdio` needs none. The rules are written out in the exporter, not shared with `security.ts`
- Contents: only live tools ([site-tree.md](../blueprint/site-tree.md)) that read. Changing tools and their captured APIs are left out, because nobody could be asked; the exported README lists them under "Left Out" (`src/server/export/portableExporter.ts:3669-3678`). A tool that would look its page up with a tool needs `url` instead of `query` (`src/server/export/portableExporter.ts:3250`). No tree, suggestions, sessions or proxies. `server.mjs` reads the `.env` file next to it, needs Node 20.12 or newer and leaves out a header whose variable is not set
- Browser ZIP packing: `src/web/utils/zipBuilder.ts` (`buildZipBytes`, `buildZipBlob`) packs `bundle.files` client-side in zero-dependency pure-TS STORE-mode ZIP (CRC-32, UTF-8 flag `0x0800`) for one-click `web2mcp-<slug>.zip` downloads in `ExportPackageModal.tsx`
- Reading pages: `server.mjs` carries its own copy of the rules in `src/server/healing/contractValidator.ts` and `src/server/discovery/structuredExtractor.ts`; a change there belongs in both, and `tests/export-parity.test.ts` compares them
- Further copies in `server.mjs`, compared by `tests/export-parity.test.ts` (helper `tests/helpers/exportedServer.ts`): page encoding (`:659`, from `decodeBody.ts`), written dates (`:842`, `writtenDates.ts`), price copy texts (`:1161`, `domTextUtils.ts`), the table grid (`:1272`, `tableGrid.ts`), price amounts (`:1629`, `src/shared/prices.ts` and `priceValues.ts`), row merging (`:1776`, `contractValidator.ts`), reading length (`:1930`, `textScripts.ts`), quiet changes that are the same text for every item, which are only named (`describeQuietChange`, `:2986`), empty searches (`:3027`, `:3178`), removed items (`:3098`) and trust (`trustOf`, `:3223`). It keeps no references, marks no tool, reads only the first page, and cannot read archived copies
- Repairs: `server.mjs` also carries its own copy of Tier 1 and Tier 2 from `src/server/healing/` (word lists and patterns are inserted from there), checked by the same test. It has no Tier 2.5 or Tier 3, and repairs only when the heal policy is `auto`
- Refused inputs: `server.mjs` refuses the same inputs as the app, with the same messages, before any request: values that look like a changing call of a JSON tool (`isWriteCall`) and addresses that perform an action (`isActionCall`, `src/server/export/portableExporter.ts:2958-2971`). It carries its own copy of these rules from `src/server/discovery/apiPatterns.ts` (word lists and patterns are inserted from there and from `src/server/growth/actionWords.ts`), checked by the same test
- Path traversal guard: `writePortableExportToDir` verifies every resolved file stays inside `outDir`

Citations: `src/shared/types.ts:586-598`, `src/shared/schemas.ts:483-495`, `src/server/export/portableExporter.ts:53-166`, `src/server/export/portableExporter.ts:3660-3751`, `src/web/utils/zipBuilder.ts:45-168`, `src/server/routes/apiRouter.ts:1276-1285`, `src/cli/index.ts:461-490`

## Connected to

- **owns:** standalone `server.mjs` runtime template and secret-redaction pipeline for exported bundles
- **owned-by:** `GET /api/sites/:slug/export-bundle` (`src/server/routes/apiRouter.ts:1276`) and `web2mcp export <slug>` (`src/cli/index.ts:461`)
- **joins:** [selector-rules.md](../healing/selector-rules.md) (carries a copy), [../blueprint/site-blueprint.md](../blueprint/site-blueprint.md), [security-bundle.md](security-bundle.md), [header-privacy.md](header-privacy.md)
- **looks-like-but-is-not:** `createSiteMcpServer` (`src/server/mcp/mcpServerFactory.ts:633`) — `createSiteMcpServer` serves live blueprints backed by `BlueprintStore` inside `web2mcp`, whereas `PortableExporter` emits a standalone Node.js package with its own embedded `server.mjs` and static `blueprint.json`.

## If you change this

- **Hits:** `src/server/export/portableExporter.ts`, `src/web/utils/zipBuilder.ts`, `src/shared/types.ts:586-598`, `src/shared/schemas.ts:483-495`, `src/server/routes/apiRouter.ts:1276-1285`, `src/cli/index.ts:461-490`, `src/web/components/ExportPackageModal.tsx`, `src/web/api/client.ts`, `tests/pillar3-ux.test.ts`, `tests/export-parity.test.ts`, `tests/qol-and-codemode.test.ts`, `tests/ui-e2e.test.ts`, `tests/export-security.test.ts`, `tests/helpers/exportedServer.ts`
- **Does not hit:** `src/server/discovery/domAnalyzer.ts` or `src/server/store/sessionVault.ts`

## Surfaces

| Surface | Role |
|---|---|
| `GET /api/sites/:slug/export-bundle` (`?docker=false`) | returns JSON `PortableExportBundle` for Studio UI |
| `web2mcp export <slug> [--out <dir>] [--no-docker]` | writes standalone package files to disk |
| `ExportPackageModal.tsx` (`BlueprintInspector.tsx`, `zipBuilder.ts`) | previews file tabs, redacted-header warnings, copy/download `.zip`, bundle JSON, and single files |

## See

- Process: [../../processes/serve-mcp-and-api.md](../../processes/serve-mcp-and-api.md)
- Source: `src/server/export/portableExporter.ts`
- Tests: `tests/pillar3-ux.test.ts`, `tests/export-parity.test.ts`, `tests/qol-and-codemode.test.ts`, `tests/ui-e2e.test.ts`, `tests/export-security.test.ts`
