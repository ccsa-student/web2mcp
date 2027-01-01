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
