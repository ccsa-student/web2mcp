---
type: object
cluster: runtime
universe: live
status: verified
verified: 2027-01-02
branch: main
entity: src/server/requests/requestDesk.ts
description: A changing tool call that waits for the user's yes and is then sent once
---

# ActionRequest

A **Request** (code: `ActionRequest`, kept by `createRequestDesk`) is one call of a tool that changes a website, with its exact values, waiting for the user's answer.

## Why this shape

A yes must cover what is really sent, and must send it once even though Studio, stdio servers and the command line are separate processes that share only the data folder. So each request is a folder, and the answer is a file that can be created only once (`claim.json`, flag `wx`). The process that creates it does the sending. Nothing is taken over or sent again: a send that left no result within 2 minutes reads as Unclear.

## Shape

- `RequestState`: `waiting`, `sending`, `accepted`, `unclear`, `not_sent`, `declined`, `expired`. Only the outcome of a send is stored (`result.json`); every other state is read from the files and the clock (`stateOf`, `src/server/requests/requestFiles.ts:97`)
- `unclear` or `not_sent`: a failure before `approval.onAct()` is `not_sent`, one after it is `unclear` (`src/server/requests/requestDesk.ts:192`). `accepted` means only that all steps ran and the site answered
- Files: `<dataDir>/requests/<6 digits>/request.json` and `result.json` (encrypted), `claim.json` (answer, place and time, not encrypted)
- `recipe`: what the tool and its site looked like when the question was asked. If they differ at the yes, nothing is sent (`src/server/requests/requestDesk.ts:63`)
- Never leaves the desk: `params` and `recipe` (`shown`, `src/server/requests/requestDesk.ts:54`). Agents also never get `values` and `steps` (`requestAnswer`, `src/server/mcp/mcpServerFactory.ts:332`), but the page's own text may repeat a value
- `REQUEST_LIMITS` (`src/shared/requests.ts:3`): answer a call within 45 s, expire after 15 min, 5 waiting per site, warn about the same values for 10 min, `sending` for at most 2 min, keep 200

Citations: `src/shared/types.ts:79-83`, `src/shared/types.ts:659-692`, `src/shared/requests.ts:3-32`, `src/server/requests/requestDesk.ts:127-291`, `src/server/requests/requestFiles.ts:64-207`

## Connected to

- **owns:** `<dataDir>/requests/`
- **owned-by:** `createApp` (`src/server/app.ts:189`), `runStdioMcp` (`src/server/mcp/stdioRunner.ts:89`) and `web2mcp invoke` (`src/cli/index.ts:770`), each with its own desk on the same folder
- **joins:** [tool-spec.md](../blueprint/tool-spec.md) (`effect`), [action-runner.md](action-runner.md) (`approval`), [app-settings.md](app-settings.md) (`answerInAiApp`), [studio-event-bus.md](studio-event-bus.md)
- **looks-like-but-is-not:** [heal-event.md](../healing/heal-event.md) with `status: 'pending'`, which asks whether to save a repair. Approving one sends nothing to the site.

## If you change this

- **Hits:** `src/server/healing/healingEngine.ts:231` (`refuseWithoutYes`), `src/server/mcp/mcpServerFactory.ts:367`, `src/server/mcp/askInApp.ts`, `src/server/routes/apiRouter.ts:386`, `src/server/openapi/generator.ts:326`, `src/cli/index.ts:769`, `src/web/App.tsx`, `src/web/components/RequestCard.tsx`, `src/web/components/RequestsPanel.tsx`, `desktop/src/main.ts:177`, `tests/request-files.test.ts`, `tests/request-desk.test.ts`, `tests/request-mcp.test.ts`, `tests/request-api.test.ts`, `tests/request-in-app.test.ts`, `tests/action-requests.test.ts`
- **Does not hit:** `src/server/discovery/domAnalyzer.ts` or `src/server/growth/siteGrower.ts`

## Surfaces

| Surface | Role |
|---|---|
| `RequestsPanel.tsx`, Playground dialog | shows the question and answers it |
| `/api/requests` (`src/server/requests/requestRouter.ts`) | list, show, `send`, `decline`, clear finished |
| MCP question (`src/server/mcp/askInApp.ts`) | answers in the AI app; stdio only, off by default, up to 4,000 characters |
| MCP tool call, `/invoke`, `/api/v1`, `web2mcp invoke` | create a request; none of them can answer it |
| `check_request` (`src/server/mcp/mcpServerFactory.ts:348`) | reads the outcome of a request of the same site |
| Desktop notification (`desktop/src/main.ts:177`) | says that a request waits |

## See

- Source: `src/server/requests/`
- Process: [execute-and-heal.md](../../processes/execute-and-heal.md)
- Limits for users: "Asking First" in `README.md`
