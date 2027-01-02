# benchmark - grade the app on 70 live sites

One job: show how well web2mcp finds the right list, fields and values on 70 well-known sites.

## Inputs
- Working (this run): the 70 live pages, and the code under `../src/server/`
- Reference (every run): `expectations.json` (the list, item count, fields and fixed facts expected of each site; approved by the owner)
- Reference (only when an entry or the grading changes): `expectation-rules.md`

Do NOT load: all of `expectations.json` at once. It is long; search it for the one site.

## Process
Run from the repository root. In PowerShell, say `npm.cmd`.

1. Leave the machine otherwise idle. A site that takes longer than 120 seconds counts as not reached.
2. One site or category, while working on it: `npm run benchmark -- --only "company blogs"`
3. All sites, about 10 minutes: `npm run benchmark -- --json-out data/benchmark.json`
4. For a site that fell, run step 2 before changing code. Pages change, and some show other items on each visit.

How it works: `../scripts/benchmark.ts` runs discovery and every list tool, `../scripts/benchmark-page.ts` reads the live page in a browser, and `../scripts/benchmark-grade.ts` gives a level from 0 to 4.

## Outputs
- One line per site, then a summary: on screen
- `data/benchmark.json`: the same results, when asked for. It is not committed.

## Check
A person reads the summary. It passes when at least 63 of the 70 sites reach true values, and every site below the right list has a reason that lies with its page, such as too few items that day.

Never pass by loosening: an entry in `expectations.json` or a rule of the grading changes only with the owner's OK, and with a test in `../tests/benchmark-grade.test.ts`.

The captures and `validate.mjs` that the rules name were used once to draft the expectations and are not kept here. A new entry is checked by hand against the same codes.

## The repair benchmark
This one asks another question: when a page changes, does the app notice, and is its repair right? It needs no browser and no network and takes a few seconds.

1. All page pairs: `npm run benchmark:repair`
2. One kind of page or change: `npm run benchmark:repair -- --only "old price"`
3. After a change to discovery or healing, record the new numbers: `npm run benchmark:repair -- --record`. This rewrites `repair-results.txt`, and `git diff` shows which cases moved.

For each pair, the app makes a tool from the old version of a page, runs it there once, and then runs it on the new version, with repairs on and without an AI model. The answer is compared, item by item, with what the new page shows. Only the fields that the truth of a pair lists are graded. What the old tool reads on the new page without a repair decides whether a repair was needed.

| Result | Meaning |
|---|---|
| fine | The old tool still reads everything, and nothing was said or changed |
| false alarm | The old tool still reads everything, but the run failed, warned or repaired it |
| missed | The data is wrong or incomplete, and the run said nothing |
| warned | The data is wrong or incomplete, and the run was ok but named a problem |
| failed honestly | The data could not be read, and the run said so |
| repaired rightly | The repaired tool returns every item with every field |
| repaired in part | The repaired tool returns no wrong value, but items or fields are missing |
| repaired wrongly | The repaired tool returns wrong values |
| not measured | The tool did not read the old page rightly, so the pair says nothing about repairs |

`../scripts/benchmark-repair-pages.ts` makes the pairs: a shop, a jobs table, a news list, an events list and a product page, each with ordinary updates, new layouts and quiet changes. Another source of pairs only has to return `PagePair` objects, described in `../scripts/benchmark-repair-grade.ts`, and be added to the list in `../scripts/benchmark-repair.ts`.

Pairs can also come from the Internet Archive: `npm run benchmark:repair -- --archive pairs.json`. The file holds a list of `{ "page", "url", "before", "after", "truthBefore", "truthAfter" }`, where `before` and `after` are dates like `2025-03-01` and each truth lists every item that copy shows, written by hand, with full links to the original site. This needs the network, so these pairs are never recorded in `repair-results.txt`. The live archive has not been tried: it was tested only against a local stand-in (`WEB2MCP_ARCHIVE_URL` points the app at one).

`repair-results.txt` is a record, not a target: it holds the numbers as they are. Never improve them by changing a pair, its truth or the grading. Those change only with the owner's OK, and with a test in `../tests/benchmark-repair.test.ts`.
