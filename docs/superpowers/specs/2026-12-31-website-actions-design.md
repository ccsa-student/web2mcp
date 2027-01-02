# Website Actions — Design

## Intent

Today unlatch's tools read. This lets an AI app also **do** things on a site when the user asks: fill in and submit a form, download a file, filter a list, and send a change to a site's API. unlatch finds these by looking at the site, so the user never has to record or demonstrate them.

**Goals:** useful actions found without recording; nothing on a site changes without the user's yes to the exact values; nothing is ever sent twice by accident; it works from Claude first.

**Non-goals:** a chat inside unlatch, controlling the user's computer, paying, getting past CAPTCHAs or bot checks, letting an AI click freely around a site.

**It has failed if** a site is changed without a yes, a form is sent twice, an agent can approve its own request through a tool, or an agent is buried in tools nobody chose.

## What Part 1 does differently

Part 1 (asking first) is built. Where it differs from the text below, the code and the README are right:

- Effects are only Reads and Changes. Downloads and their log come with Part 3.
- There is no "Refused" result. Accepted means that all steps ran and the site answered without an error code; an answer of 400 or above is Unclear. Not sent is an extra result, for a failure before anything could change.
- Checks leave Changes tools out completely; they do not open the page to look for the form.
- In Code Mode, Changes tools are also offered as normal tools.
- A question over 4,000 characters is asked only in Studio.
- `check_request` never returns the values, but the page's text may repeat them.
- The tests use a small local order site. The Drift Lab practice site is still to come.

## Approaches

**How actions are found**

| Approach | Trade-off |
|---|---|
| **Read them from the page (chosen)** | No effort for the user, and the inputs are known in advance; misses controls the page does not describe |
| Record the user doing it once | Handles odd pages; costs effort for every action |
| Let the AI click and type freely | Widest reach; the user cannot be shown what will happen, and every run costs AI use |

**Who asks for the yes**

| Approach | Trade-off |
|---|---|
| **unlatch's own window asks (chosen)** | Works the same for every AI app and can show a picture; the user leaves the chat to answer |
| **unlatch also asks through the AI app (optional, off by default)** | The user stays in the chat; no picture, not possible over HTTP as built, and unlatch cannot tell a person's yes from an app that answers by itself |
| Rely on the AI app's own permission prompt | No work; some apps skip it, and "always allow" would cover every later submission |

**How a form is sent**

| Approach | Trade-off |
|---|---|
| **Fill in the real page in a browser (chosen)** | The site's own checks and hidden tokens work, and the user can see a picture; slower |
| Send the form's request directly | Fast; breaks on tokens and on pages that build the request in script |

Decided by the user: finding actions without recording, asking from Claude first, a first version with forms, downloads, filters and data-changing APIs, and answering inside the AI app as an optional box. Everything else below is a proposal.

## What exists already

- `actionRunner.ts` opens a page signed in, then clicks, fills, selects, waits and scrolls, and repairs selectors that moved. Nothing in Studio or discovery creates such a tool.
- **An action runs as soon as it is called.** Scheduled checks also run every tool that needs no input, actions included. "Dry run" only skips saving, so it still performs the action.
- Published API files and recorded sessions already come across data-changing calls. They are counted as "not used" and dropped.
- **A successful form can look like a failed one.** Many sites answer a submission with a redirect. The browser layer stops that redirect and only follows it for pages it opened itself, not after a click (`headlessBrowser.ts:888`). The page appears not to have moved.
- Locally run (stdio) MCP servers are separate processes from Studio and share only the data folder.

## What each tool does

Every tool has an **effect**, shown as a label in Studio and sent to AI apps as MCP hints:

| Effect | Runs | Which tools |
|---|---|---|
| Reads | Straight away | All of today's tools, and filters |
| Downloads | Straight away, logged | File downloads |
| Changes | Only after a yes, logged | Forms, data-changing APIs, and any existing action tool |

If the effect is unclear, it is Changes. Only the user can relabel a tool, in Studio.

A Changes tool is never run by scheduled checks, health checks, repairs, retries, growth or a dry run. Checking one only opens its page and confirms the form is still there. API tools are not checked.

## Asking first

1. **Prepare.** The tool call checks the values and, for a form, fills in the page without sending. This creates a **request**: site, tool, values, and a picture of the filled-in form.
2. **Ask.** The question appears in Studio and the desktop app. Unless the box below is ticked, only an answer given there counts.
3. **Send.** The process that receives the yes first creates a claim file for that request, which can be created only once and never expires, then sends. The store's existing lock is not enough: two processes can both take over an old one.
4. **Report.** The tool returns what the site said.

The whole call answers within 45 seconds, including up to 30 for preparing, because AI apps commonly give up after 60. If there is no result by then, it returns `waiting` or `sending` with a request number and says to open unlatch. The agent uses one extra tool, `check_request`, to get the result. That tool can read a request, never approve it. It exists only on sites with a Changes tool switched on.

A request expires after 15 minutes. A site can have 5 waiting at once. Calling again with the same values while a request is waiting or being sent returns that request, not a second one. Within 10 minutes of a finished attempt, the question carries a warning instead. A request still being sent after 2 minutes, as when unlatch was closed midway, is reported as Unclear and never resumed.

REST callers get the same treatment: `202` with a request number, and an address to check it. Calls from Code Mode are refused with a message to use the normal tools. Exported standalone servers leave out Changes and Downloads tools, and their README says so.

**Answering in the AI app.** Settings has a box, **Also let me answer in my AI app**, off by default. Its text says that no picture is shown there and that unlatch cannot tell whether a person or the app answered. When ticked:

- The question also appears in the AI app, with the site, the action, the values and any warnings. It needs an app that supports MCP questions and a locally run server. Everywhere else, Studio alone asks, as before.
- The first yes or no counts, wherever it is given. Closing the question without answering leaves the request waiting in Studio.
- The question in the AI app closes when the call returns. After that, only Studio can answer.
- The log records where the answer was given.

**Known limit:** no unlatch tool can approve a request, but Studio's own API cannot tell the user from another program. An agent that can run commands on the computer, or send its own web requests to unlatch, could approve through it. `UNLATCH_API_TOKEN` does not prevent this, because AI apps connected over HTTP hold the same token. The README and the Requests screen say so.

## Forms

**Finding.** When a page is discovered or grown, each `<form>` becomes a suggestion with its name, fields and submit button. The same form on many pages (a newsletter box) is listed once. Search boxes stay as they are.

A form that belongs to a pattern of pages, such as "Write a review" on every `/product/{id}`, becomes one tool. The page is a required input, and the question shows its full address.

Growth never opens addresses that look like actions, and that stays so. For skipped addresses that usually only show a form (sign-up, register, submit, reply), the Map gives the user a **Look for forms** button. Agents cannot use it, and addresses such as delete, vote or log out do not get it.

**Inputs.** Each visible field becomes a tool input named after its label, or failing that its `aria-label`, placeholder or `name`. Inputs carry the type, choices (up to 50), limits and date format the page gives, so an AI app knows what to ask the user. Tool parameters gain these properties.

- A field that already holds a value, such as on "Edit profile", is optional and keeps its value. The question shows what changes from what.
- Tick boxes that give consent ("I agree to the terms") are required inputs, never ticked by default, and highlighted in the question.
- Hidden fields are left as the page sets them.

**Listed but not available, with the reason:** forms with a password, card, one-time code or CAPTCHA; forms that need a file; forms with a field nothing names.

**Filling in.** This happens twice, once to prepare and once to send, under the same rule. From the first field until the button is clicked, the page may only make GET requests that do not look like a change. Everything else, such as an autosave, is blocked, and the question says so. Service workers and WebSockets are off for these pages, because they could send unseen.

- Lookups made with GET, such as a postcode search, therefore work, and can carry a typed value to the site before the yes.
- A form that cannot be completed without a blocked request is reported as not supported, and no request is created.

**Sending.** The page is opened afresh and filled in again. If its fields, choices, existing values, address or button differ from what was approved, nothing is sent and a new request is needed. Hidden fields are not compared, because security tokens change each time. Otherwise the button is clicked once, with no second attempt through another selector, and any redirect is followed as a normal browser would. The result is one of:

| Result | When |
|---|---|
| Accepted | The page moved on, or the form was replaced by a message |
| Refused | The form is still there with an error; the error text is returned |
| Unclear | Anything else, including a timeout after the click |

All three include up to 2,000 characters of what the page then says. None is ever retried automatically, by the tool, the proxy rotation or a repair. "Unclear" tells the agent to have the user check the site first.

**Repairs.** Moved fields are found again as today, but only while preparing, so the user sees the outcome. A repaired tool is saved only after it was approved and sent.

## Downloads

A page with links to files (by ending or `download` attribute: documents, spreadsheets, archives, images, calendars) gets a suggestion. It becomes one tool, `download_<name>`. Without input it lists the files now on the page; with a file from that list it saves it. Any other address is refused.

- **Where:** `Downloads/unlatch/<site>/` in the user's home folder. The folder can be changed in Settings.
- **Limits:** 50 MB per file, changeable. Names are cleaned, and an existing file is never overwritten.
- **Safety:** programs and scripts are refused. Files are never opened, and on Windows are marked as coming from the internet. The saved login is sent only to the site itself. A web page returned instead of the file, as when a login ends, is an error.
- **Answer:** the path, size and type, not the contents.

Files that a button generates in script are not covered.

## Filters

Filters add optional inputs to an existing list tool instead of creating a new one: `list_products(size, sort)`. They come from forms that only change the address (GET), and from groups of links on the same page that differ in one address parameter.

The suggestion shows the inputs and their choices. Switching it on first tries one choice and keeps the filter only if the list can still be read. Limits: 12 filters per tool and 50 choices each. Filter links are not explored as separate pages. Filters that change the list without changing the address are not covered.

## Data-changing APIs

Published API files and recorded sessions keep the changing calls they drop today, as suggestions labelled Changes. The address, inputs and method come from the file, or from the names and types in the recorded request. Recorded values are never saved. `PUT`, `PATCH` and `DELETE` are added as methods.

- Switching one on sends nothing. The tool is marked "Not tried yet" until its first approved use.
- A call is sent once. Success is a 2xx answer; the answer is returned.
- Calls that need a token unlatch cannot supply are listed with that reason. The site's form is the way to do those.
- Calls found only in scripts stay unused, because their inputs are unknown.

## Studio

- **Map tab:** a section "Things this site can do" beside Suggested APIs, grouped by page. Each entry shows its effect and inputs, and has a switch. Everything starts off.
- **Requests:** a badge on every screen when something is waiting. Opening it shows the site, the action, old and new values, the picture, any warnings, and **Send** / **Don't send**. The desktop app also shows a system notification.
- **Log:** the last 200 downloads and requests with time, result and where they came from: the app's name for local servers, otherwise "MCP over HTTP", "REST" or "Studio", since those calls carry no name. Values and pictures are encrypted on disk like saved headers. Pictures are deleted once a request is finished. The log can be cleared.
- **Playground:** running a Changes tool opens the same question.

Agents can see in `explore_page` that a page has forms or files, by name only. They cannot switch any on, whatever the site's Agent growth setting.

## Testing

The Drift Lab gains a practice site with a form, an edit form, an autosaving form, files, filters and a small API, in versions v1 to v4. Its form answers with a redirect. It counts what it receives, so tests can prove that no change arrived before the yes and exactly one submission after it, including when two processes answer at once or one stops midway. No test submits anything to a real site.

## Order of work

Each part is useful alone and gets its own plan.

1. **Asking first:** effects, requests, the question in Studio, the optional question in the AI app, the log, and following redirects after a click. Applied to today's action tools, which closes the gaps in "What exists already". Their question shows the steps and values, without a picture. There is no preparing step yet either, so a moved field or button may be found again while sending, and the result says what was used instead.
2. **Forms.**
3. **Downloads and filters.**
4. **Data-changing APIs.**

## Later

- Forms spread over several pages. Each "Next" sends something, so each page needs its own yes.
- AI help naming unlabelled fields.
- Uploads, and handing over to a visible window for passwords, cards and CAPTCHAs.
- Buttons on list items, such as "Add to basket".
- Recording as a fallback, and a chat in unlatch.
- Answering in the AI app over HTTP, and a separate approval password that closes the known limit.

## Not yet known

- Which AI apps support MCP questions. Part 1 is tested with a test client, and the box is off by default.
- How many real sites describe their forms well enough. Part 2 starts by reading forms, without submitting, on about 20 public sites. It reports how many would work, and how many were missed because their address looks like an action.

## Left to the builder

File layout, names in code, the wording of errors, how the picture is stored, and how a page's error text is recognised.
