---
type: object
cluster: blueprint
universe: live
status: verified
verified: 2026-12-28
branch: main
entity: src/shared/types.ts
description: Extraction recipe and SemanticFingerprint for a single field in HTML or JSON responses
---

# FieldRecipe

A **Field** (code: `FieldRecipe`) pairs a primary selector or JSON path with its `SemanticFingerprint` so Tier 1, Tier 2, and Tier 3 healers can re-identify the field after DOM or JSON schema drift.

## Why this shape

Selectors and JSON keys break when sites redeploy, hash CSS classes, or rename API keys; embedding `SemanticFingerprint` (`valueType`, `regexHint`, length bounds, `semanticTokens`, `sampleValues`) on every field gives deterministic Tier 2 healers enough signal to re-synthesize selectors/paths without an LLM and refuse false-positive remaps.

## Shape

- Extraction: `name`, `description`, `strategy` (`css` | `jsonld` | `opengraph` | `hydration` | `attribute` | `regex` | `json_api`), `selector`, `attribute`, `fallbackSelectors`, `jsonPath`
- Typing & validation: `valueType` (`ValueType`), `required`, `multiple`, `transform` (`FieldTransform`)
- Healing anchor: `fingerprint: SemanticFingerprint` (`valueType`, `regexHint`, `lengthMin/Max/Avg`, `semanticTokens`, `preferredTags`, `attributeHints`, `structuralDepth`, `sampleValues`)

Citations: `src/shared/types.ts:34-61`, `src/shared/schemas.ts:37-64`, `src/server/discovery/fingerprint.ts:125`

## Connected to

- **owns:** `SemanticFingerprint` (inline value object)
- **owned-by:** [tool-spec.md](tool-spec.md)
- **joins:** [heal-event.md](../healing/heal-event.md) (via `SelectorDiff.fieldName`)
- **looks-like-but-is-not:** `ToolParam` (`src/shared/types.ts:63`) — params are tool inputs; `FieldRecipe` defines extracted outputs.

## If you change this

- **Hits:** `src/server/discovery/fingerprint.ts:125`, `src/server/healing/contractValidator.ts:332` (`extractFieldFromScope`), `src/server/healing/tier2Synthesizer.ts:675`, `src/server/healing/jsonHealer.ts:465`, `src/server/openapi/generator.ts:39`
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
