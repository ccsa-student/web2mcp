export type SiteStatus = 'healthy' | 'healed' | 'degraded' | 'broken' | 'discovering';

export type HealPolicy = 'auto' | 'propose' | 'off';

export type AgentGrowthPolicy = 'off' | 'propose' | 'auto';

export type ValueType =
  | 'text'
  | 'price'
  | 'currency'
  | 'url'
  | 'email'
  | 'date'
  | 'number'
  | 'boolean'
  | 'image';

export type ExtractionStrategy =
  | 'css'
  | 'jsonld'
  | 'opengraph'
  | 'hydration'
  | 'attribute'
  | 'regex'
  | 'nearby'
  | 'json_api';

export type FieldTransform =
  | 'trim'
  | 'number'
  | 'price'
  | 'url'
  | 'date'
  | 'lowercase'
  | 'uppercase'
  | 'join_text';

export interface SemanticFingerprint {
  valueType: ValueType;
  regexHint?: string;
  lengthMin: number;
  lengthMax: number;
  lengthAvg: number;
  semanticTokens: string[];
  preferredTags: string[];
  attributeHints: string[];
  structuralDepth: number;
  domSignature?: string;
  sampleValues: string[];
}

export interface FieldRecipe {
  name: string;
  description: string;
  strategy: ExtractionStrategy;
  selector: string;
  attribute?: string;
  fallbackSelectors: string[];
  jsonPath?: string;
  valueType: ValueType;
  required: boolean;
  multiple?: boolean;
  transform?: FieldTransform;
  fingerprint: SemanticFingerprint;
}

export interface ToolParam {
  name: string;
  type: 'string' | 'number' | 'boolean';
  description: string;
  required: boolean;
  defaultValue?: string | number | boolean;
  in?: 'query' | 'path' | 'filter' | 'url' | 'body' | 'variable';
  queryParamName?: string;
}

export type ToolKind = 'collection' | 'detail' | 'search' | 'structured' | 'action';

export type ToolEffect = 'reads' | 'changes';

export interface Approval {
  onAct(): void;
}

export type ToolSourceMode = 'html' | 'json_api';

export interface ActionStep {
  type: 'click' | 'fill' | 'select' | 'wait' | 'scroll';
  selector?: string;
  fallbackSelectors?: string[];
  paramName?: string;
  value?: string;
  timeoutMs?: number;
  description?: string;
}

export interface JsonPaginationConfig {
  mode: 'page' | 'cursor' | 'offset' | 'link_header';
  paramName: string;
  cursorJsonPath?: string;
  nextUrlJsonPath?: string;
  pageSize?: number;
}

export interface ToolSpec {
  id: string;
  name: string;
  description: string;
  kind: ToolKind;
  effect?: ToolEffect;
  method: 'GET' | 'POST';
  urlTemplate: string;
  sourceMode?: ToolSourceMode;
  fallbackToolName?: string;
  sourceCollectionTool?: string;
  itemsJsonPath?: string;
  requestBodyTemplate?: Record<string, unknown>;
  isGraphql?: boolean;
  actionSteps?: ActionStep[];
  jsonPagination?: JsonPaginationConfig;
  containerSelector?: string;
  containerFallbackSelectors?: string[];
  containerFingerprint?: SemanticFingerprint;
  paginationSelector?: string;
  minItems?: number;
  params: ToolParam[];
  fields: FieldRecipe[];
  cacheTtlSeconds?: number;
  baselineSampleCount?: number;
  lastVerifiedAt?: string;
  branchId?: string;
  useHeadless?: boolean;
  editedByUser?: true;
  needsLook?: string;
}

export interface ToolReference {
  recipe: string;
  learnedAt: string;
  count: number;
  leftOut?: number;
  places?: string[];
  rows: Record<string, string>[];
  accepted?: string[];
}

export type BranchState =
  | 'unexplored'
  | 'pending'
  | 'live'
  | 'duplicate'
  | 'empty'
  | 'failed'
  | 'skipped'
  | 'split';

export interface SiteBranch {
  id: string;
  parentId?: string;
  pattern: string;
  depth: number;
  samples: string[];
  linkCount: number;
  state: BranchState;
  enabled: boolean;
  duplicateOf?: string;
  landedUrl?: string;
  contentKeys?: string[];
  proposedTools?: ToolSpec[];
  sampleItems?: Record<string, unknown>[];
  grownBy?: 'user' | 'agent';
  exploredAt?: string;
  error?: string;
}

export interface StructuredFeedLink {
  title?: string;
  type: string;
  href: string;
}

export interface StructuredDataSummary {
  jsonLdTypes: string[];
  jsonLdCount: number;
  openGraph: Record<string, string>;
  metaTags: Record<string, string>;
  hasNextData: boolean;
  hasNuxtData: boolean;
  feeds: StructuredFeedLink[];
}

export type ApiSource = 'published' | 'recorded' | 'script';

export interface CapturedApiEndpoint {
  url: string;
  method: string;
  statusCode: number;
  contentType: string;
  itemCountHint?: number;
  sampleKeys?: string[];
  itemsJsonPath?: string;
  pagePaths?: string[];
  queryParams?: string[];
  sampleItems?: Record<string, unknown>[];
  directHttpVerified?: boolean;
  directHttpStatus?: number;
  directHttpReason?: string;
  requestBody?: string;
  requestHeaders?: Record<string, string>;
  isGraphql?: boolean;
  graphqlOperationName?: string;
  graphqlVariables?: Record<string, unknown>;
  source?: ApiSource;
  params?: ToolParam[];
  description?: string;
  leftOut?: string[];
  methodGuessed?: true;
  dismissed?: true;
}

export interface RecordingStatus {
  state: 'recording' | 'finished';
  startedAt: string;
  endsAt: string;
  endedBy?: 'studio' | 'window' | 'time' | 'crash' | 'shutdown';
  calls: number;
  apis: number;
  added: number;
  alreadyKnown: number;
  notKept: number;
  unused: { method: string; path: string; reason: string }[];
  otherHosts: { host: string; calls: number }[];
  askAboutLogin: boolean;
}

export interface RobotsRule {
  allow: boolean;
  path: string;
}

export interface PublishedSources {
  robotsReadAt: string;
  rules: RobotsRule[];
  rulesCut?: boolean;
  readAt?: string;
  sitemapPages?: number;
  specUrl?: string;
  unusedApis?: number;
  apisCut?: boolean;
}

export interface ScriptSearch {
  searchedAt: string;
  files: number;
  skippedFiles: number;
  unusedApis: number;
  apisCut?: boolean;
  otherHosts: { host: string; files: number }[];
}

export interface HeadlessEnvironmentStatus {
  playwrightAvailable: boolean;
  playwrightVersion?: string;
  browserAvailable: boolean;
  browserPath?: string;
  browserName?: string;
  ready: boolean;
}

export interface SiteBlueprint {
  id: string;
  slug: string;
  name: string;
  url: string;
  origin: string;
  description: string;
  status: SiteStatus;
  version: number;
  allowLocalhost?: boolean;
  useHeadless?: boolean;
  renderedWithHeadless?: boolean;
  requiresAuth?: boolean;
  mcpCodeMode?: boolean;
  healPolicy?: HealPolicy;
  capturedApis?: CapturedApiEndpoint[];
  headers?: Record<string, string>;
  tools: ToolSpec[];
  removedTools?: string[];
  tree?: SiteBranch[];
  agentGrowth?: AgentGrowthPolicy;
  published?: PublishedSources;
  scripts?: ScriptSearch;
  structuredData?: StructuredDataSummary;
  createdAt: string;
  updatedAt: string;
  lastCheckedAt?: string;
  lastHealedAt?: string;
  lastError?: string;
}

export type RevisionSource =
  | 'discovery'
  | 'heal_tier1'
  | 'heal_tier2'
  | 'heal_tier3'
  | 'manual'
  | 'rollback'
  | 'growth';

export interface BlueprintRevision {
  id: string;
  siteId: string;
  version: number;
  reason: string;
  source: RevisionSource;
  blueprint: SiteBlueprint;
  createdAt: string;
  healEventId?: string;
}

export type HealTier = 1 | 2 | 3;

export interface SelectorDiff {
  toolName: string;
  fieldName?: string;
  target: 'container' | 'field' | 'endpoint';
  before: string;
  after: string;
  beforeStrategy?: ExtractionStrategy;
  afterStrategy?: ExtractionStrategy;
}

export type ValidationFailureKind =
  | 'none'
  | 'transient_http'
  | 'empty_page'
  | 'empty_collection'
  | 'missing_required_fields'
  | 'type_mismatch';

export interface ValidationResult {
  valid: boolean;
  failureKind: ValidationFailureKind;
  itemCount: number;
  requiredCoverage: number;
  typeAccuracy: number;
  issues: string[];
}

export interface HealAttempt {
  tier: HealTier;
  strategyName: string;
  succeeded: boolean;
  confidence: number;
  durationMs: number;
  reason: string;
  diffs?: SelectorDiff[];
  validationSummary?: ValidationResult;
}

export type HealEventStatus =
  | 'healed'
  | 'failed'
  | 'transient_error'
  | 'rolled_back'
  | 'pending'
  | 'rejected';

export interface HealEvent {
  id: string;
  siteId: string;
  toolName: string;
  timestamp: string;
  status: HealEventStatus;
  winningTier?: HealTier;
  confidence: number;
  fromVersion: number;
  toVersion?: number;
  triggerReason: string;
  diffs: SelectorDiff[];
  attempts: HealAttempt[];
  validationSummary?: ValidationResult;
  canaryPassed?: boolean;
  canaryNotes?: string[];
  beforeSamples?: Record<string, unknown>[];
  afterSamples?: Record<string, unknown>[];
  proposedTool?: ToolSpec;
  baseTool?: ToolSpec;
  resolvedAt?: string;
  durationMs: number;
}

export type ExecutionErrorKind =
  | 'transient_http'
  | 'dom_drift'
  | 'validation_failed'
  | 'invalid_input'
  | 'not_found'
  | 'auth_expired'
  | 'bot_blocked'
  | 'needs_approval';

export type PageStop = 'limit' | 'failed' | 'login' | 'maintenance' | 'repeated';

export type Certainty = 'high' | 'medium' | 'low';

export interface AnswerTrust {
  readAt: string;
  fromCache: boolean;
  certainty: Certainty;
  reasons: string[];
}

export interface ExecutionResult<T = unknown> {
  ok: boolean;
  siteId: string;
  toolName: string;
  url: string;
  sourceMode?: ToolSourceMode;
  fallbackUsed?: boolean;
  fallbackFromTool?: string;
  statusCode?: number;
  blueprintVersion: number;
  data: T;
  itemCount: number;
  pagesFetched?: number;
  capturedApis?: CapturedApiEndpoint[];
  healed: boolean;
  healEvent?: HealEvent;
  pendingHealEvent?: HealEvent;
  cached?: boolean;
  cacheAgeMs?: number;
  hasMorePages?: boolean;
  stoppedEarly?: PageStop;
  filteredFromList?: true;
  emptyList?: true;
  uncheckedList?: true;
  unreadPage?: true;
  trust?: AnswerTrust;
  validation: ValidationResult;
  warning?: string;
  note?: string;
  error?: string;
  errorKind?: ExecutionErrorKind;
  exits?: ExitUse[];
  durationMs: number;
  executedAt: string;
}

export interface ToolHealthSummary {
  toolName: string;
  ok: boolean;
  healed: boolean;
  itemCount: number;
  error?: string;
  warning?: string;
  healEventId?: string;
}

export interface HealthCheckResult {
  siteId: string;
  siteName: string;
  status: SiteStatus;
  checkedAt: string;
  durationMs: number;
  blueprintVersion: number;
  healedAny: boolean;
  toolResults: ToolHealthSummary[];
}

export type LlmProviderName = 'none' | 'gemini' | 'openai' | 'anthropic' | 'ollama' | 'openrouter';

export interface LlmProviderConfig {
  provider: LlmProviderName;
  enabled: boolean;
  apiKey?: string;
  model?: string;
  baseUrl?: string;
  timeoutMs?: number;
  reasoningEnabled?: boolean;
  providerOnly?: string[];
  allowFallbacks?: boolean;
}

export interface PublicLlmProviderConfig extends Omit<LlmProviderConfig, 'apiKey'> {
  hasApiKey: boolean;
  apiKeyMasked?: string;
  apiKeyFromEnv?: boolean;
}

export interface SessionStatus {
  hasSession: boolean;
  updatedAt?: string;
  cookieCount?: number;
  origins?: string[];
  expiresAt?: string;
}

export interface WebhookConfig {
  enabled: boolean;
  url?: string;
  secret?: string;
  notifyOnHeal?: boolean;
  notifyOnFailure?: boolean;
  notifyOnAuthExpired?: boolean;
}

export interface PublicWebhookConfig extends Omit<WebhookConfig, 'secret'> {
  hasSecret: boolean;
  secretMasked?: string;
}

export interface StoredProxy {
  id: string;
  server: string;
  username?: string;
  password?: string;
}

export interface ProxySettings {
  enabled: boolean;
  direct: string[];
  list: StoredProxy[];
}

export type ProxyProblem = 'refused' | 'timeout' | 'login' | 'unreachable' | 'dropped';

export interface ExitUse {
  proxy: string;
  problem?: ProxyProblem;
}

export interface PublicProxy {
  id: string;
  label: string;
  username?: string;
  hasPassword: boolean;
  visits: number;
  lastUsedAt?: string;
  pausedUntil?: string;
  lastProblem?: ProxyProblem;
}

export interface ProxyOverview {
  enabled: boolean;
  direct: string[];
  proxies: PublicProxy[];
}

export interface AppSettings {
  llm: LlmProviderConfig;
  webhook?: WebhookConfig;
  watchdogIntervalSeconds: number;
  watchdogEnabled: boolean;
  allowLocalhost: boolean;
  defaultTimeoutMs: number;
  maxRetries: number;
  respectRobots?: boolean;
  answerInAiApp?: boolean;
  proxies?: ProxySettings;
  updatedAt: string;
}

export interface PublicAppSettings extends Omit<AppSettings, 'llm' | 'webhook' | 'proxies'> {
  llm: PublicLlmProviderConfig;
  webhook?: PublicWebhookConfig;
}

export type LabSite = 'shop' | 'jobs' | 'spa';

export type LabVersion = 'v1' | 'v2' | 'v3' | 'v4';

export interface LabVersionInfo {
  version: LabVersion;
  label: string;
  description: string;
}

export interface LabSiteState {
  activeVersion: LabVersion;
  availableVersions: LabVersionInfo[];
  updatedAt: string;
  siteUrl: string;
}

export interface ExportedFile {
  path: string;
  content: string;
}

export interface PortableExportBundle {
  slug: string;
  siteName: string;
  exportedAt: string;
  files: ExportedFile[];
  redactedHeaders: string[];
  envVars: string[];
}

export interface PickerSnapshotResponse {
  url: string;
  finalUrl: string;
  title: string;
  renderedWithHeadless: boolean;
  sanitizedHtml: string;
  capturedAt: string;
}

export interface PickerSelectorPreviewResponse {
  containerSelector?: string;
  fieldSelector: string;
  attribute?: string;
  matchCount: number;
  containerCount: number;
  samples: string[];
  inferredValueType: ValueType;
}

export interface CodeModeToolCallSummary {
  toolName: string;
  ok: boolean;
  itemCount: number;
  healed: boolean;
  durationMs: number;
  error?: string;
}

export interface CodeModeExecuteResult {
  ok: boolean;
  result?: unknown;
  logs: string[];
  toolCalls: CodeModeToolCallSummary[];
  durationMs: number;
  error?: string;
}

export type StudioEventType =
  | 'site_updated'
  | 'heal_event'
  | 'pending_heal'
  | 'watchdog_result'
  | 'auth_expired'
  | 'content_changed'
  | 'pending_growth'
  | 'request_waiting'
  | 'request_updated';

export interface StudioEvent {
  id: string;
  type: StudioEventType;
  siteSlug?: string;
  siteId?: string;
  toolName?: string;
  timestamp: string;
  summary: string;
  data?: Record<string, unknown>;
}

export type RequestState =
  | 'waiting'
  | 'sending'
  | 'accepted'
  | 'unclear'
  | 'not_sent'
  | 'declined'
  | 'expired';

export type AnswerPlace = 'studio' | 'ai_app';

export interface ActionRequest {
  id: string;
  siteId: string;
  siteSlug: string;
  siteName: string;
  toolName: string;
  description: string;
  url: string;
  values: { name: string; value: string }[];
  steps: string[];
  origin: string;
  createdAt: string;
  expiresAt: string;
  warning?: string;
  state: RequestState;
  answeredAt?: string;
  answeredIn?: AnswerPlace;
  finishedAt?: string;
  error?: string;
  note?: string;
  answerUrl?: string;
  data?: unknown;
}
