import { z } from 'zod';

export const siteStatusSchema = z.enum([
  'healthy',
  'healed',
  'degraded',
  'broken',
  'discovering',
]);

export const healPolicySchema = z.enum(['auto', 'propose', 'off']);

export const agentGrowthPolicySchema = z.enum(['off', 'propose', 'auto']);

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
  'nearby',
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
  'join_text',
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
  in: z.enum(['query', 'path', 'filter', 'url', 'body', 'variable']).optional(),
  queryParamName: z.string().optional(),
});

export const toolKindSchema = z.enum(['collection', 'detail', 'search', 'structured', 'action']);

export const toolSourceModeSchema = z.enum(['html', 'json_api']);

export const actionStepTypeSchema = z.enum(['click', 'fill', 'select', 'wait', 'scroll']);

export const actionStepSchema = z.object({
  type: actionStepTypeSchema,
  selector: z.string().optional(),
  fallbackSelectors: z.array(z.string()).optional(),
  paramName: z.string().optional(),
  value: z.string().optional(),
  timeoutMs: z.number().int().positive().optional(),
  description: z.string().optional(),
});

export const jsonPaginationModeSchema = z.enum(['page', 'cursor', 'offset', 'link_header']);

export const jsonPaginationConfigSchema = z.object({
  mode: jsonPaginationModeSchema,
  paramName: z.string().min(1),
  cursorJsonPath: z.string().optional(),
  nextUrlJsonPath: z.string().optional(),
  pageSize: z.number().int().positive().optional(),
});

export const toolSpecSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string(),
  kind: toolKindSchema,
  effect: z.enum(['reads', 'changes']).optional(),
  method: z.enum(['GET', 'POST']),
  urlTemplate: z.string().min(1),
  sourceMode: toolSourceModeSchema.optional(),
  fallbackToolName: z.string().min(1).optional(),
  sourceCollectionTool: z.string().min(1).optional(),
  itemsJsonPath: z.string().optional(),
  requestBodyTemplate: z.record(z.string(), z.unknown()).optional(),
  isGraphql: z.boolean().optional(),
  actionSteps: z.array(actionStepSchema).optional(),
  jsonPagination: jsonPaginationConfigSchema.optional(),
  containerSelector: z.string().optional(),
  containerFallbackSelectors: z.array(z.string()).optional(),
  containerFingerprint: semanticFingerprintSchema.optional(),
  paginationSelector: z.string().optional(),
  minItems: z.number().int().nonnegative().optional(),
  params: z.array(toolParamSchema),
  fields: z.array(fieldRecipeSchema),
  cacheTtlSeconds: z.number().int().min(0).max(3600).optional(),
  baselineSampleCount: z.number().int().nonnegative().optional(),
  lastVerifiedAt: z.string().optional(),
  branchId: z.string().optional(),
  useHeadless: z.boolean().optional(),
  editedByUser: z.literal(true).optional(),
});

export const branchStateSchema = z.enum([
  'unexplored',
  'pending',
  'live',
  'duplicate',
  'empty',
  'failed',
  'skipped',
  'split',
]);

export const siteBranchSchema = z.object({
  id: z.string().min(1),
  parentId: z.string().optional(),
  pattern: z.string().min(1),
  depth: z.number().int().nonnegative(),
  samples: z.array(z.string()),
  linkCount: z.number().int().nonnegative(),
  state: branchStateSchema,
  enabled: z.boolean(),
  duplicateOf: z.string().optional(),
  landedUrl: z.string().optional(),
  contentKeys: z.array(z.string()).optional(),
  proposedTools: z.array(toolSpecSchema).optional(),
  sampleItems: z.array(z.record(z.string(), z.unknown())).optional(),
  grownBy: z.enum(['user', 'agent']).optional(),
  exploredAt: z.string().optional(),
  error: z.string().optional(),
});

export const structuredDataSummarySchema = z.object({
  jsonLdTypes: z.array(z.string()),
  jsonLdCount: z.number().int().nonnegative(),
  openGraph: z.record(z.string(), z.string()),
  metaTags: z.record(z.string(), z.string()),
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
  sampleItems: z.array(z.record(z.string(), z.unknown())).optional(),
  directHttpVerified: z.boolean().optional(),
  directHttpStatus: z.number().int().optional(),
  directHttpReason: z.string().optional(),
  requestBody: z.string().optional(),
  requestHeaders: z.record(z.string(), z.string()).optional(),
  isGraphql: z.boolean().optional(),
  graphqlOperationName: z.string().optional(),
  graphqlVariables: z.record(z.string(), z.unknown()).optional(),
  source: z.enum(['published', 'recorded', 'script']).optional(),
  params: z.array(toolParamSchema).optional(),
  description: z.string().optional(),
  leftOut: z.array(z.string()).max(10).optional(),
  methodGuessed: z.literal(true).optional(),
  dismissed: z.literal(true).optional(),
});

export const publishedSourcesSchema = z.object({
  robotsReadAt: z.string(),
  rules: z.array(z.object({ allow: z.boolean(), path: z.string() })),
  rulesCut: z.boolean().optional(),
  readAt: z.string().optional(),
  sitemapPages: z.number().int().nonnegative().optional(),
  specUrl: z.string().optional(),
  unusedApis: z.number().int().nonnegative().optional(),
  apisCut: z.boolean().optional(),
});

export const scriptSearchSchema = z.object({
  searchedAt: z.string(),
  files: z.number().int().nonnegative(),
  skippedFiles: z.number().int().nonnegative(),
  unusedApis: z.number().int().nonnegative(),
  apisCut: z.boolean().optional(),
  otherHosts: z.array(z.object({ host: z.string(), files: z.number().int().positive() })).max(10),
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
  requiresAuth: z.boolean().optional(),
  mcpCodeMode: z.boolean().optional(),
  healPolicy: healPolicySchema.optional(),
  capturedApis: z.array(capturedApiEndpointSchema).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  tools: z.array(toolSpecSchema),
  removedTools: z.array(z.string()).optional(),
  tree: z.array(siteBranchSchema).optional(),
  agentGrowth: agentGrowthPolicySchema.optional(),
  published: publishedSourcesSchema.optional(),
  scripts: scriptSearchSchema.optional(),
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
  'growth',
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

export const healEventStatusSchema = z.enum([
  'healed',
  'failed',
  'transient_error',
  'rolled_back',
  'pending',
  'rejected',
]);

export const healEventSchema = z.object({
  id: z.string().min(1),
  siteId: z.string().min(1),
  toolName: z.string().min(1),
  timestamp: z.string(),
  status: healEventStatusSchema,
  winningTier: healTierSchema.optional(),
  confidence: z.number().min(0).max(1),
  fromVersion: z.number().int().positive(),
  toVersion: z.number().int().positive().optional(),
  triggerReason: z.string(),
  diffs: z.array(selectorDiffSchema),
  attempts: z.array(healAttemptSchema),
  validationSummary: validationResultSchema.optional(),
  canaryPassed: z.boolean().optional(),
  canaryNotes: z.array(z.string()).optional(),
  beforeSamples: z.array(z.record(z.string(), z.unknown())).optional(),
  afterSamples: z.array(z.record(z.string(), z.unknown())).optional(),
  proposedTool: toolSpecSchema.optional(),
  baseTool: toolSpecSchema.optional(),
  resolvedAt: z.string().optional(),
  durationMs: z.number().nonnegative(),
});

export const executionErrorKindSchema = z.enum([
  'transient_http',
  'dom_drift',
  'validation_failed',
  'invalid_input',
  'not_found',
  'auth_expired',
  'bot_blocked',
  'needs_approval',
]);

export const sessionStatusSchema = z.object({
  hasSession: z.boolean(),
  updatedAt: z.string().optional(),
  cookieCount: z.number().int().nonnegative().optional(),
  origins: z.array(z.string()).optional(),
  expiresAt: z.string().optional(),
});

export const webhookConfigSchema = z.object({
  enabled: z.boolean(),
  url: z.string().optional(),
  secret: z.string().optional(),
  notifyOnHeal: z.boolean().optional(),
  notifyOnFailure: z.boolean().optional(),
  notifyOnAuthExpired: z.boolean().optional(),
});

export const publicWebhookConfigSchema = webhookConfigSchema.omit({ secret: true }).extend({
  hasSecret: z.boolean(),
  secretMasked: z.string().optional(),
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
  webhook: webhookConfigSchema.optional(),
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
  headers: z.record(z.string(), z.string()).optional(),
  useHeadless: z.boolean().optional(),
  aiAssist: z.boolean().optional(),
});

export const executeToolRequestSchema = z.object({
  params: z.record(z.string(), z.unknown()).default({}),
  autoHeal: z.boolean().optional(),
  allowLocalhost: z.boolean().optional(),
  skipCache: z.boolean().optional(),
  dryRun: z.boolean().optional(),
  disableLlm: z.boolean().optional(),
});

export const rollbackRevisionRequestSchema = z.object({
  version: z.number().int().positive(),
  reason: z.string().max(300).optional(),
});

export const updateSettingsRequestSchema = z.object({
  llm: llmProviderConfigSchema.partial().optional(),
  webhook: webhookConfigSchema.partial().optional(),
  watchdogIntervalSeconds: z.number().int().min(5).max(86400).optional(),
  watchdogEnabled: z.boolean().optional(),
  allowLocalhost: z.boolean().optional(),
  defaultTimeoutMs: z.number().int().min(1000).max(120000).optional(),
  maxRetries: z.number().int().min(0).max(5).optional(),
  respectRobots: z.boolean().optional(),
  answerInAiApp: z.boolean().optional(),
});

export const setLabVersionRequestSchema = z.object({
  version: labVersionSchema,
});

export const updateToolRecipeRequestSchema = z.object({
  tool: toolSpecSchema,
  reason: z.string().max(300).optional(),
});

export const exportedFileSchema = z.object({
  path: z.string().min(1),
  content: z.string(),
});

export const portableExportBundleSchema = z.object({
  slug: z.string().min(1),
  siteName: z.string().min(1),
  exportedAt: z.string(),
  files: z.array(exportedFileSchema),
  redactedHeaders: z.array(z.string()),
  envVars: z.array(z.string()),
});

export const pickerSnapshotRequestSchema = z.object({
  url: z.string().url().optional(),
  useHeadless: z.boolean().optional(),
  allowLocalhost: z.boolean().optional(),
});

export const pickerSnapshotResponseSchema = z.object({
  url: z.string(),
  finalUrl: z.string(),
  title: z.string(),
  renderedWithHeadless: z.boolean(),
  sanitizedHtml: z.string(),
  capturedAt: z.string(),
});

export const pickerSelectorPreviewRequestSchema = z.object({
  url: z.string().url().optional(),
  containerSelector: z.string().optional(),
  fieldSelector: z.string().min(1),
  attribute: z.string().optional(),
  useHeadless: z.boolean().optional(),
  allowLocalhost: z.boolean().optional(),
});

export const pickerSelectorPreviewResponseSchema = z.object({
  containerSelector: z.string().optional(),
  fieldSelector: z.string(),
  attribute: z.string().optional(),
  matchCount: z.number().int().nonnegative(),
  containerCount: z.number().int().nonnegative(),
  samples: z.array(z.string()),
  inferredValueType: valueTypeSchema,
});

export const codeModeExecuteRequestSchema = z.object({
  code: z.string().min(1).max(32000),
  timeoutMs: z.number().int().min(100).max(15000).optional(),
});

export const codeModeToolCallSummarySchema = z.object({
  toolName: z.string().min(1),
  ok: z.boolean(),
  itemCount: z.number().int().nonnegative(),
  healed: z.boolean(),
  durationMs: z.number().nonnegative(),
  error: z.string().optional(),
});

export const codeModeExecuteResultSchema = z.object({
  ok: z.boolean(),
  result: z.unknown().optional(),
  logs: z.array(z.string()),
  toolCalls: z.array(codeModeToolCallSummarySchema),
  durationMs: z.number().nonnegative(),
  error: z.string().optional(),
});

export const studioEventTypeSchema = z.enum([
  'site_updated',
  'heal_event',
  'pending_heal',
  'watchdog_result',
  'auth_expired',
  'pending_growth',
]);

export const studioEventSchema = z.object({
  id: z.string().min(1),
  type: studioEventTypeSchema,
  siteSlug: z.string().optional(),
  siteId: z.string().optional(),
  toolName: z.string().optional(),
  timestamp: z.string(),
  summary: z.string(),
  data: z.record(z.string(), z.unknown()).optional(),
});
