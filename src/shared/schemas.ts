import { z } from 'zod';

export const siteStatusSchema = z.enum([
  'healthy',
  'healed',
  'degraded',
  'broken',
  'discovering',
]);

export const valueTypeSchema = z.enum([
  'text',
  'price',
  'currency',
  'url',
  'email',
  'date',
  'number',
  'boolean',
  'image',
]);

export const extractionStrategySchema = z.enum([
  'css',
  'jsonld',
  'opengraph',
  'hydration',
  'attribute',
  'regex',
  'json_api',
]);

export const fieldTransformSchema = z.enum([
  'trim',
  'number',
  'price',
  'url',
  'date',
  'lowercase',
  'uppercase',
]);

export const semanticFingerprintSchema = z.object({
  valueType: valueTypeSchema,
  regexHint: z.string().optional(),
  lengthMin: z.number().nonnegative(),
  lengthMax: z.number().nonnegative(),
  lengthAvg: z.number().nonnegative(),
  semanticTokens: z.array(z.string()),
  preferredTags: z.array(z.string()),
  attributeHints: z.array(z.string()),
  structuralDepth: z.number().int().nonnegative(),
  domSignature: z.string().optional(),
  sampleValues: z.array(z.string()),
});

export const fieldRecipeSchema = z.object({
  name: z.string().min(1),
  description: z.string(),
  strategy: extractionStrategySchema,
  selector: z.string(),
  attribute: z.string().optional(),
  fallbackSelectors: z.array(z.string()),
  jsonPath: z.string().optional(),
  valueType: valueTypeSchema,
  required: z.boolean(),
  multiple: z.boolean().optional(),
  transform: fieldTransformSchema.optional(),
  fingerprint: semanticFingerprintSchema,
});

export const toolParamSchema = z.object({
  name: z.string().min(1),
  type: z.enum(['string', 'number', 'boolean']),
  description: z.string(),
  required: z.boolean(),
  defaultValue: z.union([z.string(), z.number(), z.boolean()]).optional(),
  in: z.enum(['query', 'path', 'filter', 'url']).optional(),
  queryParamName: z.string().optional(),
});

export const toolKindSchema = z.enum(['collection', 'detail', 'search', 'structured']);

export const toolSourceModeSchema = z.enum(['html', 'json_api']);

export const toolSpecSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string(),
  kind: toolKindSchema,
  method: z.enum(['GET', 'POST']),
  urlTemplate: z.string().min(1),
  sourceMode: toolSourceModeSchema.optional(),
  fallbackToolName: z.string().min(1).optional(),
  itemsJsonPath: z.string().optional(),
  containerSelector: z.string().optional(),
  containerFallbackSelectors: z.array(z.string()).optional(),
  containerFingerprint: semanticFingerprintSchema.optional(),
  paginationSelector: z.string().optional(),
  minItems: z.number().int().nonnegative().optional(),
  params: z.array(toolParamSchema),
  fields: z.array(fieldRecipeSchema),
  baselineSampleCount: z.number().int().nonnegative().optional(),
  lastVerifiedAt: z.string().optional(),
});

export const structuredDataSummarySchema = z.object({
  jsonLdTypes: z.array(z.string()),
  jsonLdCount: z.number().int().nonnegative(),
  openGraph: z.record(z.string()),
  metaTags: z.record(z.string()),
  hasNextData: z.boolean(),
  hasNuxtData: z.boolean(),
  feeds: z.array(
    z.object({
      title: z.string().optional(),
      type: z.string(),
      href: z.string(),
    }),
  ),
});

export const capturedApiEndpointSchema = z.object({
  url: z.string().min(1),
  method: z.string().min(1),
  statusCode: z.number().int(),
  contentType: z.string(),
  itemCountHint: z.number().int().nonnegative().optional(),
  sampleKeys: z.array(z.string()).optional(),
  itemsJsonPath: z.string().optional(),
  queryParams: z.array(z.string()).optional(),
  sampleItems: z.array(z.record(z.unknown())).optional(),
  directHttpVerified: z.boolean().optional(),
  directHttpStatus: z.number().int().optional(),
  directHttpReason: z.string().optional(),
});

export const headlessEnvironmentStatusSchema = z.object({
  playwrightAvailable: z.boolean(),
  playwrightVersion: z.string().optional(),
  browserAvailable: z.boolean(),
  browserPath: z.string().optional(),
  browserName: z.string().optional(),
  ready: z.boolean(),
});

export const siteBlueprintSchema = z.object({
  id: z.string().min(1),
  slug: z.string().min(1),
  name: z.string().min(1),
  url: z.string().url(),
  origin: z.string().min(1),
  description: z.string(),
  status: siteStatusSchema,
  version: z.number().int().positive(),
  allowLocalhost: z.boolean().optional(),
  useHeadless: z.boolean().optional(),
  renderedWithHeadless: z.boolean().optional(),
  capturedApis: z.array(capturedApiEndpointSchema).optional(),
  headers: z.record(z.string()).optional(),
  tools: z.array(toolSpecSchema),
  structuredData: structuredDataSummarySchema.optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  lastCheckedAt: z.string().optional(),
  lastHealedAt: z.string().optional(),
  lastError: z.string().optional(),
});

export const revisionSourceSchema = z.enum([
  'discovery',
  'heal_tier1',
  'heal_tier2',
  'heal_tier3',
  'manual',
  'rollback',
]);

export const blueprintRevisionSchema = z.object({
  id: z.string().min(1),
  siteId: z.string().min(1),
  version: z.number().int().positive(),
  reason: z.string(),
  source: revisionSourceSchema,
  blueprint: siteBlueprintSchema,
  createdAt: z.string(),
  healEventId: z.string().optional(),
});

export const selectorDiffSchema = z.object({
  toolName: z.string(),
  fieldName: z.string().optional(),
  target: z.enum(['container', 'field', 'endpoint']),
  before: z.string(),
  after: z.string(),
  beforeStrategy: extractionStrategySchema.optional(),
  afterStrategy: extractionStrategySchema.optional(),
});

export const validationResultSchema = z.object({
  valid: z.boolean(),
  failureKind: z.enum([
    'none',
    'transient_http',
    'empty_page',
    'empty_collection',
    'missing_required_fields',
    'type_mismatch',
  ]),
  itemCount: z.number().int().nonnegative(),
  requiredCoverage: z.number().min(0).max(1),
  typeAccuracy: z.number().min(0).max(1),
  issues: z.array(z.string()),
});

export const healTierSchema = z.union([z.literal(1), z.literal(2), z.literal(3)]);

export const healAttemptSchema = z.object({
  tier: healTierSchema,
  strategyName: z.string(),
  succeeded: z.boolean(),
  confidence: z.number().min(0).max(1),
  durationMs: z.number().nonnegative(),
  reason: z.string(),
  diffs: z.array(selectorDiffSchema).optional(),
  validationSummary: validationResultSchema.optional(),
});

export const healEventSchema = z.object({
  id: z.string().min(1),
  siteId: z.string().min(1),
  toolName: z.string().min(1),
  timestamp: z.string(),
  status: z.enum(['healed', 'failed', 'transient_error']),
  winningTier: healTierSchema.optional(),
  confidence: z.number().min(0).max(1),
  fromVersion: z.number().int().positive(),
  toVersion: z.number().int().positive().optional(),
  triggerReason: z.string(),
  diffs: z.array(selectorDiffSchema),
  attempts: z.array(healAttemptSchema),
  validationSummary: validationResultSchema.optional(),
  durationMs: z.number().nonnegative(),
});

export const llmProviderNameSchema = z.enum([
  'none',
  'gemini',
  'openai',
  'anthropic',
  'ollama',
  'openrouter',
]);

export const llmProviderConfigSchema = z.object({
  provider: llmProviderNameSchema,
  enabled: z.boolean(),
  apiKey: z.string().optional(),
  model: z.string().optional(),
  baseUrl: z.string().optional(),
  timeoutMs: z.number().int().positive().optional(),
  reasoningEnabled: z.boolean().optional(),
  providerOnly: z.array(z.string()).optional(),
  allowFallbacks: z.boolean().optional(),
});

export const appSettingsSchema = z.object({
  llm: llmProviderConfigSchema,
  watchdogIntervalSeconds: z.number().int().min(5).max(86400),
  watchdogEnabled: z.boolean(),
  allowLocalhost: z.boolean(),
  defaultTimeoutMs: z.number().int().min(1000).max(120000),
  maxRetries: z.number().int().min(0).max(5),
  updatedAt: z.string(),
});

export const labSiteSchema = z.enum(['shop', 'jobs', 'spa']);

export const labVersionSchema = z.enum(['v1', 'v2', 'v3', 'v4']);

export const discoverSiteRequestSchema = z.object({
  url: z.string().url(),
  name: z.string().min(1).max(120).optional(),
  allowLocalhost: z.boolean().optional(),
  headers: z.record(z.string()).optional(),
  useHeadless: z.boolean().optional(),
});

export const executeToolRequestSchema = z.object({
  params: z.record(z.unknown()).default({}),
  autoHeal: z.boolean().optional(),
  allowLocalhost: z.boolean().optional(),
});

export const rollbackRevisionRequestSchema = z.object({
  version: z.number().int().positive(),
  reason: z.string().max(300).optional(),
});

export const updateSettingsRequestSchema = z.object({
  llm: llmProviderConfigSchema.partial().optional(),
  watchdogIntervalSeconds: z.number().int().min(5).max(86400).optional(),
  watchdogEnabled: z.boolean().optional(),
  allowLocalhost: z.boolean().optional(),
  defaultTimeoutMs: z.number().int().min(1000).max(120000).optional(),
  maxRetries: z.number().int().min(0).max(5).optional(),
});

export const setLabVersionRequestSchema = z.object({
  version: labVersionSchema,
});

export const updateToolRecipeRequestSchema = z.object({
  tool: toolSpecSchema,
  reason: z.string().max(300).optional(),
});
