---
type: object
cluster: blueprint
universe: live
status: verified
verified: 2027-01-02
branch: main
entity: src/shared/types.ts
description: Extraction recipe and SemanticFingerprint for a single field in HTML or JSON responses
---

# FieldRecipe

A **Field** (code: `FieldRecipe`) pairs a primary selector or JSON path with its `SemanticFingerprint` so Tier 1, Tier 2, and Tier 3 healers can re-identify the field after DOM or JSON schema drift.

## Why this shape

Selectors and JSON keys break when sites redeploy, hash CSS classes, or rename API keys; embedding `SemanticFingerprint` (`valueType`, `regexHint`, length bounds, `semanticTokens`, `sampleValues`) on every field gives deterministic Tier 2 healers enough signal to re-synthesize selectors/paths without an LLM and refuse false-positive remaps.

## Shape

- Extraction: `name`, `description`, `strategy` (`css` | `jsonld` | `opengraph` | `hydration` | `attribute` | `regex` | `nearby` | `json_api`), `selector`, `attribute`, `fallbackSelectors`, `jsonPath`
- A `selector` may be `:column(n) inner` for a cell of an irregular table ([selector-rules.md](../healing/selector-rules.md))
- `nearby` reads a value the item does not hold itself but the page shows beside it: going up from the item, the nearest box that matches `selector`, or the last match before the item, or the first match after it when no other item shares that level. Parts of other items never count (`nearbyReader`, `src/server/healing/nearby.ts`). Examples are the heading above a group of rows and the day on the box around an event. An item that holds only such values is not returned. Tier 2 leaves these fields alone; Tier 1 tries their `fallbackSelectors`.
- Typing & validation: `valueType` (`ValueType`), `required`, `multiple`, `transform` (`FieldTransform`; `date` returns the date within a text as `YYYY-MM-DD`, so "Founded on 3 May 2016" gives `2016-05-03`; a date without a year stays as written). Written dates are read in seven languages, and day against month is decided per column; when it cannot be decided, the text is kept (`src/server/discovery/writtenDates.ts`, `tests/written-dates.test.ts`)
- Names: taken from the markup or from what the page shows (`src/server/discovery/fieldNames.ts`), always `a`-`z` (`asciiName`). Saving a tool with new duplicate names is refused
- A `price` field also gives `<name>_amount` and `<name>_currency` in results, unless it is `multiple`, has the `number` transform or the name is taken (`addedPrices`, `src/shared/prices.ts`)
- Healing anchor: `fingerprint: SemanticFingerprint` (`valueType`, `regexHint`, `lengthMin/Max/Avg`, `semanticTokens`, `preferredTags`, `attributeHints`, `structuralDepth`, `sampleValues`)

Citations: `src/shared/types.ts:38-65`, `src/shared/schemas.ts:49-76`, `src/server/discovery/fingerprint.ts:149`

## Connected to

- **owns:** `SemanticFingerprint` (inline value object)
- **owned-by:** [tool-spec.md](tool-spec.md)
- **joins:** [heal-event.md](../healing/heal-event.md) (via `SelectorDiff.fieldName`)
- **looks-like-but-is-not:** `ToolParam` (`src/shared/types.ts:67`) — params are tool inputs; `FieldRecipe` defines extracted outputs.

## If you change this

- **Hits:** `src/server/discovery/fingerprint.ts:149`, `src/server/healing/contractValidator.ts:532` (`extractFieldFromScope`), `src/server/healing/tier2Synthesizer.ts:682`, `src/server/healing/jsonHealer.ts:186`, `src/server/openapi/generator.ts:41`, `server.mjs` in `src/server/export/portableExporter.ts` (copies of dates at `:842` and prices at `:1629`)
- **Does not hit:** `src/server/store/blueprintStore.ts` (persists `FieldRecipe` opaquely inside `SiteBlueprint`)

## Surfaces

| Surface | Role |
|---|---|
| `domAnalyzer.ts` / `apiPromoter.ts` | writes initial recipes + fingerprints |
| `contractValidator.ts` | reads to extract and validate values |
| `tier1Fallback.ts` / `tier2Synthesizer.ts` / `tier3LlmHealer.ts` / `jsonHealer.ts` | reads `fingerprint` & writes repaired `selector`/`jsonPath` |

## See

- Source: `src/shared/types.ts`
- Fingerprint builder: `src/server/discovery/fingerprint.ts`
