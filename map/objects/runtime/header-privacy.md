---
type: object
cluster: runtime
universe: live
status: verified
verified: 2027-01-02
branch: main
entity: src/server/store/headerPrivacy.ts
description: Replaces saved request header values with [hidden header] in answers for agents, REST callers and OpenAPI readers, and in exports
---

# HeaderPrivacy

**`[hidden header]`** (code: `HIDDEN`, applied by `hideHeaders`) stands wherever a saved credential would have appeared in an answer.

## Why this shape

Saved headers are sent with requests, so a page or an error message can echo them: an address with the key in it, a "signed in as" line, an invalid-header error. Leaving `headers` out of an answer is not enough. The written forms of each value (plain, JSON, percent-encoded, cut off at the end) are searched for in the whole answer.

## Shape

- Searched for: values of headers with a sensitive name (`src/shared/headerNames.ts:4`) and cookies that look like credentials; in error texts, the values of all saved headers
- Not hidden, because hiding would damage ordinary data: values shorter than 6 characters (8 for `Authorization`, tokens and cookies), cookies that are ordinary words, dates or addresses, and any value that is part of the site's address or of a tool, input or field name
- `hideInResult` also drops `exits`, suggestions and the headers of captured calls; `hideInError` treats the text as an error; `hidingHeaders` wraps an executor

Citations: `src/server/store/headerPrivacy.ts:8-36`, `src/server/store/headerPrivacy.ts:38-67`, `src/server/store/headerPrivacy.ts:84-132`

## Connected to

- **owns:** none
- **owned-by:** its callers, listed below
- **joins:** [site-blueprint.md](../blueprint/site-blueprint.md) (`headers`), [portable-exporter.md](portable-exporter.md)
- **looks-like-but-is-not:** `getSameOriginHeaders` (`src/server/discovery/fetcher.ts:269`), which decides where a saved header may be *sent* (only to the site's own origin). This card is about what is *shown*.

## If you change this

- **Hits:** `src/server/mcp/mcpServerFactory.ts:323` (agents), `src/server/mcp/mcpServerFactory.ts:333` (answers about requests), `src/server/requests/requestDesk.ts:137` (results of approved runs), `src/server/routes/apiRouter.ts:471-476` (REST), `src/server/routes/apiRouter.ts:1201` (OpenAPI), `src/server/routes/apiRouter.ts:1264` (Code Mode over REST), `src/server/export/portableExporter.ts:3671`, `tests/mcp-protocol.test.ts`
- **Does not hit:** `GET /api/sites/:slug` (`src/server/routes/apiRouter.ts:592`). The management routes behind Studio return the headers as saved, so set `WEB2MCP_API_TOKEN` when others can reach the server

## Surfaces

| Surface | Role |
|---|---|
| MCP tools and resources, `/api/v1`, `/invoke`, OpenAPI, Code Mode | values replaced |
| Export | every saved header becomes a `${WEB2MCP_HEADER_*}` placeholder. A tool whose address, body or default held a value is listed under "Tools to Complete" in the exported README and refuses to run until it is filled in |

## See

- Source: `src/server/store/headerPrivacy.ts`
