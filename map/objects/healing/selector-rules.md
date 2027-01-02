---
type: object
cluster: healing
universe: live
status: verified
verified: 2027-01-02
branch: main
entity: src/server/healing/selectorUtils.ts
description: Shared rules for writing selectors that survive a redeploy, and for deciding that a repaired field is still the same one
---

# Selector rules

The rules (code: `selectorUtils.ts`, `sharedScoring.ts`) that discovery, healing and exports share for two questions: how to point at an element, and whether a new candidate is the field that was lost.

## Why this shape

Discovery writes selectors and healing rewrites them. If the two disagreed on which class names are stable, a healed tool would be read by different rules than it was found by. Exports cannot import the app, so they carry a copy that a test compares.

## Shape

- Class names: utility classes (`UTILITY_CLASS_PATTERNS`) and build hashes (`HASHED_CLASS_PATTERNS`, `stripHashedSuffix`) are never trusted as names
- `buildCleanSelector` (`src/server/healing/selectorUtils.ts:333`): the first of test id, `itemprop`, class, role and tag that points at the one element; otherwise one that reaches it first; otherwise a path by position. Up to four look-alikes in an item are told apart by position (`MAX_TOLD_APART`)
- Tables are read as a grid (`src/server/healing/tableGrid.ts`: merged cells, headings, total and section rows). A cell of an irregular table is addressed as `:column(n) inner`, which is not CSS and is read by `findPart`; such fields get no fallbacks
- `extractElementTokens` (`src/server/healing/selectorUtils.ts:154`): the words an element is known by; `withSayings: false` leaves out tooltips and long labels, which discovery uses for naming
- `hasFieldCorroboration` (`src/server/healing/sharedScoring.ts:195`): a repair needs a shared word, known sample values or a clear currency format. A matching type alone is not enough
- JSON fields are matched by the same evidence in `src/server/healing/jsonPathMapper.ts:183`

Citations: `src/server/healing/selectorUtils.ts:63-124`, `src/server/healing/sharedScoring.ts:112-218`

## Connected to

- **owns:** the class-name patterns and synonym groups
- **owned-by:** none; plain functions
- **joins:** [field-recipe.md](../blueprint/field-recipe.md) (`selector`, `fallbackSelectors`, `fingerprint`)
- **looks-like-but-is-not:** `inferValueType` and `matchesValueType` (`src/server/discovery/fingerprint.ts`), which judge a value, not where it stands

## If you change this

- **Hits:** `src/server/discovery/domFieldExtractor.ts`, `src/server/discovery/domCollectionDetector.ts`, `src/server/discovery/actionRunner.ts`, `src/server/healing/tier2Synthesizer.ts`, `src/server/healing/tier3LlmHealer.ts`, `src/server/healing/jsonPathMapper.ts`, `src/server/export/portableExporter.ts` (its copies, `buildElementSelector` and the table grid from `cellsOf` to `findPart`), `tests/export-parity.test.ts`, `tests/healing.test.ts`, `tests/list-fields.test.ts`, `tests/table-grid.test.ts`, `tests/table-columns.test.ts`
- **Does not hit:** selectors that are already saved; they stay until a heal or a refresh

## Surfaces

| Surface | Role |
|---|---|
| [find-lists.md](../../processes/find-lists.md) | writes selectors and names fields |
| [execute-and-heal.md](../../processes/execute-and-heal.md) | rewrites them after drift |

## See

- Source: `src/server/healing/selectorUtils.ts`
