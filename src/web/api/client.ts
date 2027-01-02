import type {
  ActionRequest,
  BlueprintRevision,
  CapturedApiEndpoint,
  CodeModeExecuteResult,
  ExecutionResult,
  HealEvent,
  HealPolicy,
  HealTier,
  HeadlessEnvironmentStatus,
  HealthCheckResult,
  LabSite,
  LabSiteState,
  LabVersion,
  LlmProviderName,
  PickerSelectorPreviewResponse,
  PickerSnapshotResponse,
  PortableExportBundle,
  ProxyOverview,
  ProxyProblem,
  PublicAppSettings,
  RecordingStatus,
  SessionStatus,
  SiteBlueprint,
  SiteBranch,
  StudioEvent,
  ToolSpec,
  WebhookConfig,
} from '../../shared/types';
import { npxCommand } from '../../shared/commands';

export const API_TOKEN_STORAGE_KEY = 'web2mcp_api_token';

export interface SecurityStatus {
  authRequired: boolean;
  corsPolicy: 'loopback' | 'custom';
  hostGuardEnabled: boolean;
}

export interface HealthResponse {
  ok: boolean;
  status: string;
  service?: string;
  version?: string;
  timestamp?: string;
  authRequired: boolean;
  security?: SecurityStatus;
}

export interface RuntimeStatus extends HeadlessEnvironmentStatus {
  security?: SecurityStatus;
}

export interface RecordingAnswer {
  recording: RecordingStatus | null;
  suggestions: CapturedApiEndpoint[];
}

export interface ProxyTestAnswer {
  results: { id: string; ms: number; problem?: ProxyProblem }[];
  overview: ProxyOverview;
}

export interface PromoteCapturedApiPayload {
  apiUrl: string;
  toolName?: string;
  method?: string;
  operation?: string;
  params?: Record<string, string | number | boolean>;
}

let unauthorizedHandler: (() => void) | null = null;

export function setUnauthorizedHandler(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

export function getStoredApiToken(): string {
  try {
    return window.sessionStorage.getItem(API_TOKEN_STORAGE_KEY)?.trim() ?? '';
  } catch {
    return '';
  }
}

export function setStoredApiToken(token: string): void {
  try {
    const trimmed = token.trim();
    if (trimmed) {
      window.sessionStorage.setItem(API_TOKEN_STORAGE_KEY, trimmed);
    } else {
      window.sessionStorage.removeItem(API_TOKEN_STORAGE_KEY);
    }
  } catch {
    void 0;
  }
}

export function clearStoredApiToken(): void {
  try {
    window.sessionStorage.removeItem(API_TOKEN_STORAGE_KEY);
  } catch {
    void 0;
  }
}

function buildAuthHeaders(base?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = { ...base };
  const hasAuthHeader = Object.keys(headers).some((k) => k.toLowerCase() === 'authorization');
  if (!hasAuthHeader) {
    const token = getStoredApiToken();
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
  }
  return headers;
}

function notifyIfUnauthorized(status: number, skipAuthEvent?: boolean): void {
  if (status === 401 && !skipAuthEvent) {
    unauthorizedHandler?.();
  }
}

export type RequestAnswer = 'send' | 'decline';

export type LabSiteKey = LabSite;

export interface DiscoverSitePayload {
  url: string;
  name?: string;
  slug?: string;
  headers?: Record<string, string>;
  allowLocalhost?: boolean;
  renderJs?: boolean;
  useHeadless?: boolean;
  aiAssist?: boolean;
}

export interface InvokeToolPayload {
  params: Record<string, unknown>;
  skipHealing?: boolean;
  skipCache?: boolean;
  autoHeal?: boolean;
  dryRun?: boolean;
  disableLlm?: boolean;
  acceptChange?: boolean;
}

export interface CodeModeExecutePayload {
  code: string;
  timeoutMs?: number;
}

export interface McpConfigResponse {
  streamableHttpUrl: string;
  stdioCommand: string;
  instantCommand?: { command: string; args: string[] };
  claudeDesktop: unknown;
  cursor: unknown;
  antigravity: unknown;
}

export interface PickerSnapshotPayload {
  url?: string;
  useHeadless?: boolean;
  allowLocalhost?: boolean;
}

export interface PickerSelectorPreviewPayload {
  url?: string;
  containerSelector?: string;
  fieldSelector: string;
  attribute?: string;
  useHeadless?: boolean;
  allowLocalhost?: boolean;
}

export interface WatchdogStatus {
  running: boolean;
  enabled: boolean;
  intervalSeconds: number;
  lastRunAt?: string;
  nextRunAt?: string;
  lastSummary?: {
    checkedCount?: number;
    healedCount?: number;
    degradedCount?: number;
    failedCount?: number;
    durationMs?: number;
    results?: HealthCheckResult[];
  };
}

export interface UpdateSettingsPayload {
  llm?: {
    provider?: LlmProviderName;
    enabled?: boolean;
    apiKey?: string;
    model?: string;
    baseUrl?: string;
    timeoutMs?: number;
    reasoningEnabled?: boolean;
    providerOnly?: string[];
    allowFallbacks?: boolean;
  };
  webhook?: Partial<WebhookConfig>;
  watchdogIntervalSeconds?: number;
  watchdogEnabled?: boolean;
  allowLocalhost?: boolean;
  defaultTimeoutMs?: number;
  maxRetries?: number;
  respectRobots?: boolean;
  answerInAiApp?: boolean;
}

export interface WebhookTestResponse {
  ok: boolean;
  statusCode?: number;
  error?: string;
  durationMs?: number;
  url?: string;
}

export interface HealEventsFilter {
  siteSlug?: string;
  limit?: number;
  tier?: HealTier | '';
  outcome?: HealEvent['status'] | '';
}

export interface LabStateMap {
  shop: LabSiteState;
  jobs: LabSiteState;
  spa: LabSiteState;
}

export type SitePatch = Partial<
  Pick<
    SiteBlueprint,
    'name' | 'description' | 'url' | 'allowLocalhost' | 'headers' | 'mcpCodeMode' | 'healPolicy' | 'agentGrowth'
  >
>;

export interface BranchResponse {
  site: SiteBlueprint;
  branch: SiteBranch;
}

export class ApiError extends Error {
  status: number;
  details?: unknown;

  constructor(message: string, status: number, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.details = details;
  }
}

async function requestJson<T>(
  url: string,
  init?: RequestInit,
  options?: { skipAuthEvent?: boolean },
): Promise<T> {
  const headers = buildAuthHeaders({
    Accept: 'application/json',
    ...(init?.headers as Record<string, string> | undefined),
  });
  if (init?.body !== undefined && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }

  const res = await fetch(url, { ...init, headers });
  const text = await res.text();
  let parsed: unknown = undefined;
  if (text.trim().length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }

  if (!res.ok) {
    notifyIfUnauthorized(res.status, options?.skipAuthEvent);
    let msg = `Request failed (${res.status})`;
    if (parsed && typeof parsed === 'object') {
      const obj = parsed as Record<string, unknown>;
      if (typeof obj.error === 'string') msg = obj.error;
      else if (typeof obj.message === 'string') msg = obj.message;
      else if (obj.error && typeof obj.error === 'object' && typeof (obj.error as Record<string, unknown>).message === 'string') {
        msg = String((obj.error as Record<string, unknown>).message);
      }
    } else if (typeof parsed === 'string' && parsed.trim().length > 0 && parsed.length < 240) {
      msg = parsed.trim();
    }
    throw new ApiError(msg, res.status, parsed);
  }

  return parsed as T;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function unwrapArray<T>(payload: unknown, keys: string[]): T[] {
  if (Array.isArray(payload)) return payload as T[];
  const rec = asRecord(payload);
  if (!rec) return [];
  for (const key of keys) {
    if (Array.isArray(rec[key])) return rec[key] as T[];
  }
  return [];
}

function unwrapObject<T>(payload: unknown, keys: string[]): T {
  const rec = asRecord(payload);
  if (rec) {
    for (const key of keys) {
      const inner = rec[key];
      if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
        return inner as T;
      }
    }
  }
  return payload as T;
}

export function buildDefaultMcpConfigs(
  slug: string,
  baseUrl = window.location.origin,
  siteUrl?: string,
  mode?: 'code' | 'standard',
): McpConfigResponse {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const codeFlag = mode === 'code';
  const streamableHttpUrl = `${cleanBase}/mcp/${slug}${codeFlag ? '?mode=code' : ''}`;
  const stdioArgs = codeFlag ? ['serve-mcp', slug, '--code-mode'] : ['serve-mcp', slug];
  const stdioCommand = `web2mcp ${stdioArgs.join(' ')}`;
  const instantArgs = siteUrl ? ['mcp', siteUrl, ...(codeFlag ? ['--code-mode'] : [])] : undefined;
  const instantCommand = instantArgs
    ? npxCommand(instantArgs) ?? { command: 'web2mcp', args: instantArgs }
    : undefined;
  return {
    streamableHttpUrl,
    stdioCommand,
    instantCommand,
    claudeDesktop: {
      mcpServers: {
        [`web2mcp-${slug}`]: npxCommand(stdioArgs) ?? { command: 'web2mcp', args: stdioArgs },
      },
    },
    cursor: {
      mcpServers: {
        [`web2mcp-${slug}`]: {
          url: streamableHttpUrl,
        },
      },
    },
    antigravity: {
      mcpServers: {
        [`web2mcp-${slug}`]: {
          serverUrl: streamableHttpUrl,
        },
      },
    },
  };
}

export function buildCurlSnippet(
  slug: string,
  tool: ToolSpec,
  params: Record<string, unknown>,
  skipHealing = false,
  skipCache = false,
): string {
  const origin = window.location.origin.replace(/\/+$/, '');
  const body = JSON.stringify(
    {
      params,
      ...(skipHealing ? { skipHealing: true } : {}),
      ...(skipCache ? { skipCache: true } : {}),
    },
    null,
    2,
  );
  return `curl -sS -X POST "${origin}/api/sites/${encodeURIComponent(slug)}/tools/${encodeURIComponent(tool.name)}/invoke" \\\n  -H "Content-Type: application/json" \\\n  -d '${body.replace(/'/g, "'\\''")}'`;
}

function recordingPath(slug: string): string {
  return `/api/sites/${encodeURIComponent(slug)}/recording`;
}

function treePath(slug: string, branchId: string): string {
  return `/api/sites/${encodeURIComponent(slug)}/tree/${encodeURIComponent(branchId)}`;
}

function normalizeLabSiteState(site: LabSiteKey, raw: unknown): LabSiteState {
  const fallback: LabSiteState = {
    activeVersion: 'v1',
    availableVersions: [
      { version: 'v1', label: 'v1 Baseline', description: 'Clean semantic HTML markup' },
      { version: 'v2', label: 'v2 Hashed Classes', description: 'CSS-in-JS hashed class names & wrapper divs' },
      { version: 'v3', label: 'v3 Structural Rewrite', description: 'Rewritten DOM layout & reordered fields' },
      { version: 'v4', label: 'v4 Maintenance Page', description: 'Empty maintenance page — honest failure test' },
    ],
    updatedAt: new Date().toISOString(),
    siteUrl: `${window.location.origin}/lab/${site}`,
  };
  const rec = asRecord(raw);
  if (!rec) return fallback;
  const activeVersion = (rec.activeVersion ?? rec.version ?? 'v1') as LabVersion;
  const availableVersions = Array.isArray(rec.availableVersions) && rec.availableVersions.length > 0
    ? (rec.availableVersions as LabSiteState['availableVersions'])
    : fallback.availableVersions;
  return {
    activeVersion,
    availableVersions,
    updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : fallback.updatedAt,
    siteUrl: typeof rec.siteUrl === 'string' ? rec.siteUrl : fallback.siteUrl,
  };
}

export const api = {
  async getHealth(): Promise<HealthResponse> {
    const raw = await requestJson<unknown>('/health', undefined, { skipAuthEvent: true });
    const rec = asRecord(raw) ?? {};
    const secRec = asRecord(rec.security);
    const security: SecurityStatus | undefined = secRec
      ? {
          authRequired: Boolean(secRec.authRequired),
          corsPolicy: secRec.corsPolicy === 'custom' ? 'custom' : 'loopback',
          hostGuardEnabled: secRec.hostGuardEnabled !== false,
        }
      : undefined;
    return {
      ok: Boolean(rec.ok ?? true),
      status: typeof rec.status === 'string' ? rec.status : 'ok',
      service: typeof rec.service === 'string' ? rec.service : undefined,
      version: typeof rec.version === 'string' ? rec.version : undefined,
      timestamp: typeof rec.timestamp === 'string' ? rec.timestamp : undefined,
      authRequired: Boolean(rec.authRequired ?? security?.authRequired ?? false),
      security,
    };
  },

  async validateToken(token: string): Promise<SiteBlueprint[]> {
    const res = await requestJson<unknown>(
      '/api/sites',
      {
        headers: {
          Authorization: `Bearer ${token.trim()}`,
        },
      },
      { skipAuthEvent: true },
    );
    return unwrapArray<SiteBlueprint>(res, ['sites', 'items', 'data']);
  },

  async listSites(): Promise<SiteBlueprint[]> {
    const res = await requestJson<unknown>('/api/sites');
    return unwrapArray<SiteBlueprint>(res, ['sites', 'items', 'data']);
  },

  async getSite(slug: string): Promise<SiteBlueprint> {
    const res = await requestJson<unknown>(`/api/sites/${encodeURIComponent(slug)}`);
    return unwrapObject<SiteBlueprint>(res, ['site', 'blueprint', 'data']);
  },

  async discoverSite(payload: DiscoverSitePayload): Promise<SiteBlueprint> {
    const body = {
      ...payload,
      useHeadless: payload.useHeadless ?? payload.renderJs,
    };
    const res = await requestJson<unknown>('/api/sites/discover', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    return unwrapObject<SiteBlueprint>(res, ['site', 'blueprint', 'data']);
  },

  async updateSite(
    slug: string,
    patch: SitePatch,
  ): Promise<SiteBlueprint> {
    const res = await requestJson<unknown>(`/api/sites/${encodeURIComponent(slug)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
    return unwrapObject<SiteBlueprint>(res, ['site', 'blueprint', 'data']);
  },

  async patchSite(
    slug: string,
    patch: SitePatch,
  ): Promise<SiteBlueprint> {
    return this.updateSite(slug, patch);
  },

  async deleteSite(slug: string): Promise<void> {
    await requestJson<unknown>(`/api/sites/${encodeURIComponent(slug)}`, {
      method: 'DELETE',
    });
  },

  async startTree(slug: string): Promise<SiteBlueprint> {
    const { site } = await requestJson<{ site: SiteBlueprint }>(
      `/api/sites/${encodeURIComponent(slug)}/tree/start`,
      { method: 'POST' },
    );
    return site;
  },

  async readPublished(slug: string): Promise<SiteBlueprint> {
    const { site } = await requestJson<{ site: SiteBlueprint }>(
      `/api/sites/${encodeURIComponent(slug)}/published`,
      { method: 'POST' },
    );
    return site;
  },

  async searchScripts(slug: string, hosts: string[] = []): Promise<SiteBlueprint> {
    const { site } = await requestJson<{ site: SiteBlueprint }>(
      `/api/sites/${encodeURIComponent(slug)}/scripts`,
      { method: 'POST', body: JSON.stringify({ hosts }) },
    );
    return site;
  },

  async setApiDismissed(slug: string, api: CapturedApiEndpoint, dismissed: boolean): Promise<SiteBlueprint> {
    const { site } = await requestJson<{ site: SiteBlueprint }>(`/api/sites/${encodeURIComponent(slug)}/apis`, {
      method: 'PATCH',
      body: JSON.stringify({ apiUrl: api.url, method: api.method, dismissed }),
    });
    return site;
  },

  async growBranch(slug: string, branchId: string): Promise<BranchResponse> {
    return requestJson<BranchResponse>(`${treePath(slug, branchId)}/grow`, { method: 'POST' });
  },

  async approveBranch(slug: string, branchId: string): Promise<BranchResponse> {
    return requestJson<BranchResponse>(`${treePath(slug, branchId)}/approve`, { method: 'POST' });
  },

  async setBranchEnabled(slug: string, branchId: string, enabled: boolean): Promise<BranchResponse> {
    return requestJson<BranchResponse>(treePath(slug, branchId), {
      method: 'PATCH',
      body: JSON.stringify({ enabled }),
    });
  },

  async removeBranch(slug: string, branchId: string): Promise<SiteBlueprint> {
    const { site } = await requestJson<{ site: SiteBlueprint }>(treePath(slug, branchId), {
      method: 'DELETE',
    });
    return site;
  },

  async startRecording(slug: string, hosts: string[] = []): Promise<RecordingAnswer> {
    return requestJson(recordingPath(slug), { method: 'POST', body: JSON.stringify({ hosts }) });
  },

  async getRecording(slug: string): Promise<RecordingAnswer> {
    return requestJson(recordingPath(slug));
  },

  async dismissRecording(slug: string): Promise<RecordingAnswer> {
    return requestJson(recordingPath(slug), { method: 'DELETE' });
  },

  async stopRecording(slug: string): Promise<RecordingAnswer> {
    return requestJson(`${recordingPath(slug)}/stop`, { method: 'POST' });
  },

  async answerRecordingLogin(slug: string, save: boolean): Promise<RecordingAnswer> {
    return requestJson(`${recordingPath(slug)}/login`, { method: 'POST', body: JSON.stringify({ save }) });
  },

  async removeSuggestion(
    slug: string,
    api: CapturedApiEndpoint,
  ): Promise<{ site: SiteBlueprint; suggestions: CapturedApiEndpoint[] }> {
    return requestJson(`/api/sites/${encodeURIComponent(slug)}/apis`, {
      method: 'DELETE',
      body: JSON.stringify({ apiUrl: api.url, method: api.method, operation: api.graphqlOperationName }),
    });
  },

  async getSiteSession(slug: string): Promise<SessionStatus> {
    const raw = await requestJson<unknown>(`/api/sites/${encodeURIComponent(slug)}/session`);
    const obj = unwrapObject<Record<string, unknown>>(raw, ['session', 'status', 'data']);
    return {
      hasSession: Boolean(obj?.hasSession),
      updatedAt: typeof obj?.updatedAt === 'string' ? obj.updatedAt : undefined,
      cookieCount: typeof obj?.cookieCount === 'number' ? obj.cookieCount : undefined,
      origins: Array.isArray(obj?.origins)
        ? obj.origins.filter((item): item is string => typeof item === 'string')
        : undefined,
      expiresAt: typeof obj?.expiresAt === 'string' ? obj.expiresAt : undefined,
    };
  },

  async deleteSiteSession(slug: string): Promise<void> {
    await requestJson<unknown>(`/api/sites/${encodeURIComponent(slug)}/session`, {
      method: 'DELETE',
    });
  },

  async saveTool(slug: string, tool: ToolSpec, reason?: string): Promise<SiteBlueprint> {
    const res = await requestJson<unknown>(`/api/sites/${encodeURIComponent(slug)}/tools`, {
      method: 'POST',
      body: JSON.stringify({ tool, reason }),
    });
    const rec = asRecord(res);
    if (rec && (rec.site || rec.blueprint)) {
      return unwrapObject<SiteBlueprint>(res, ['site', 'blueprint']);
    }
    if (rec && Array.isArray(rec.tools) && typeof rec.slug === 'string') {
      return res as SiteBlueprint;
    }
    return this.getSite(slug);
  },

  async promoteCapturedApi(
    slug: string,
    payload: PromoteCapturedApiPayload,
  ): Promise<SiteBlueprint> {
    const res = await requestJson<unknown>(
      `/api/sites/${encodeURIComponent(slug)}/tools/from-api`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    );
    const rec = asRecord(res);
    if (rec && (rec.site || rec.blueprint)) {
      return unwrapObject<SiteBlueprint>(res, ['site', 'blueprint']);
    }
    if (rec && Array.isArray(rec.tools) && typeof rec.slug === 'string') {
      return res as SiteBlueprint;
    }
    return this.getSite(slug);
  },

  async deleteTool(slug: string, toolName: string): Promise<SiteBlueprint> {
    const res = await requestJson<unknown>(
      `/api/sites/${encodeURIComponent(slug)}/tools/${encodeURIComponent(toolName)}`,
      { method: 'DELETE' },
    );
    const rec = asRecord(res);
    if (rec && (rec.site || rec.blueprint)) {
      return unwrapObject<SiteBlueprint>(res, ['site', 'blueprint']);
    }
    if (rec && Array.isArray(rec.tools) && typeof rec.slug === 'string') {
      return res as SiteBlueprint;
    }
    return this.getSite(slug);
  },

  async invokeTool(
    slug: string,
    toolName: string,
    payload: InvokeToolPayload,
  ): Promise<ExecutionResult | { request: ActionRequest }> {
    const res = await fetch(
      `/api/sites/${encodeURIComponent(slug)}/tools/${encodeURIComponent(toolName)}/invoke`,
      {
        method: 'POST',
        headers: buildAuthHeaders({
          Accept: 'application/json',
          'Content-Type': 'application/json',
        }),
        body: JSON.stringify({
          params: payload.params,
          skipHealing: payload.skipHealing,
          ...(payload.skipCache !== undefined ? { skipCache: payload.skipCache } : {}),
          autoHeal: payload.autoHeal ?? (payload.skipHealing !== undefined ? !payload.skipHealing : true),
          dryRun: payload.dryRun,
          ...(payload.disableLlm !== undefined ? { disableLlm: payload.disableLlm } : {}),
          ...(payload.acceptChange ? { acceptChange: true } : {}),
        }),
      },
    );
    const text = await res.text();
    let parsed: unknown = undefined;
    if (text.trim().length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }
    const candidate = unwrapObject<Record<string, unknown>>(parsed, ['result', 'execution']);
    if (
      candidate &&
      typeof candidate === 'object' &&
      typeof candidate.ok === 'boolean' &&
      'validation' in candidate
    ) {
      return candidate as unknown as ExecutionResult;
    }
    if (!res.ok) {
      notifyIfUnauthorized(res.status);
      const msg =
        candidate && typeof candidate.error === 'string'
          ? candidate.error
          : `Request failed (${res.status})`;
      throw new ApiError(msg, res.status, parsed);
    }
    return candidate as unknown as ExecutionResult | { request: ActionRequest };
  },

  async listRequests(): Promise<ActionRequest[]> {
    return (await requestJson<{ requests: ActionRequest[] }>('/api/requests')).requests;
  },

  async answerRequest(id: string, answer: RequestAnswer): Promise<void> {
    await requestJson(`/api/requests/${id}/${answer}`, { method: 'POST' });
  },

  async clearRequests(): Promise<void> {
    await requestJson('/api/requests', { method: 'DELETE' });
  },

  async checkSite(slug: string): Promise<HealthCheckResult> {
    const res = await requestJson<unknown>(`/api/sites/${encodeURIComponent(slug)}/check`, {
      method: 'POST',
    });
    return unwrapObject<HealthCheckResult>(res, ['result', 'check', 'health']);
  },

  async listRevisions(slug: string): Promise<BlueprintRevision[]> {
    const res = await requestJson<unknown>(`/api/sites/${encodeURIComponent(slug)}/revisions`);
    return unwrapArray<BlueprintRevision>(res, ['revisions', 'items', 'data']);
  },

  async rollbackRevision(slug: string, version: number, reason?: string): Promise<SiteBlueprint> {
    const res = await requestJson<unknown>(
      `/api/sites/${encodeURIComponent(slug)}/revisions/${version}/rollback`,
      {
        method: 'POST',
        body: JSON.stringify({ version, reason }),
      },
    );
    return unwrapObject<SiteBlueprint>(res, ['blueprint', 'site', 'data']);
  },

  async getOpenApi(slug: string): Promise<Record<string, unknown>> {
    return requestJson<Record<string, unknown>>(
      `/api/sites/${encodeURIComponent(slug)}/openapi.json`,
    );
  },

  async getMcpConfig(slug: string, mode?: 'code' | 'standard'): Promise<McpConfigResponse> {
    const defaults = buildDefaultMcpConfigs(slug, window.location.origin, undefined, mode);
    const qs = mode ? `?mode=${encodeURIComponent(mode)}` : '';
    try {
      const raw = await requestJson<unknown>(
        `/api/sites/${encodeURIComponent(slug)}/mcp-config${qs}`,
      );
      const rec = asRecord(raw);
      if (!rec) return defaults;
      const inner = asRecord(rec.configs) ?? rec;
      const rawInstant = asRecord(rec.instantCommand) ?? asRecord(inner.instantCommand);
      const instantCommand =
        rawInstant &&
        typeof rawInstant.command === 'string' &&
        Array.isArray(rawInstant.args)
          ? {
              command: rawInstant.command,
              args: rawInstant.args.map(String),
            }
          : defaults.instantCommand;
      return {
        streamableHttpUrl:
          typeof rec.streamableHttpUrl === 'string'
            ? rec.streamableHttpUrl
            : typeof inner.streamableHttpUrl === 'string'
              ? inner.streamableHttpUrl
              : typeof rec.httpUrl === 'string'
                ? rec.httpUrl
                : defaults.streamableHttpUrl,
        stdioCommand:
          typeof rec.stdioCommand === 'string'
            ? rec.stdioCommand
            : asRecord(rec.stdioCommand) && typeof asRecord(rec.stdioCommand)?.command === 'string'
              ? [
                  String(asRecord(rec.stdioCommand)?.command),
                  ...(Array.isArray(asRecord(rec.stdioCommand)?.args)
                    ? (asRecord(rec.stdioCommand)?.args as unknown[]).map(String)
                    : []),
                ].join(' ')
              : typeof inner.stdioCommand === 'string'
                ? inner.stdioCommand
                : defaults.stdioCommand,
        instantCommand,
        claudeDesktop: inner.claudeDesktop ?? inner.claude ?? defaults.claudeDesktop,
        cursor: inner.cursor ?? defaults.cursor,
        antigravity: inner.antigravity ?? defaults.antigravity,
      };
    } catch {
      return defaults;
    }
  },

  async getCodeModeSdk(slug: string): Promise<string> {
    const res = await fetch(`/api/sites/${encodeURIComponent(slug)}/code-mode/sdk.d.ts`, {
      headers: buildAuthHeaders({ Accept: 'text/plain' }),
    });
    const text = await res.text();
    if (!res.ok) {
      notifyIfUnauthorized(res.status);
      throw new ApiError(`Failed to load Code Mode SDK (${res.status})`, res.status, text);
    }
    return text;
  },

  async executeCodeMode(
    slug: string,
    body: CodeModeExecutePayload,
  ): Promise<CodeModeExecuteResult> {
    const res = await requestJson<unknown>(
      `/api/sites/${encodeURIComponent(slug)}/code-mode/execute`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    );
    return unwrapObject<CodeModeExecuteResult>(res, ['execution', 'data']);
  },

  async getExportBundle(
    slug: string,
    opts?: { includeDocker?: boolean },
  ): Promise<PortableExportBundle> {
    const qs = opts?.includeDocker === false ? '?docker=false' : '';
    const res = await requestJson<unknown>(
      `/api/sites/${encodeURIComponent(slug)}/export-bundle${qs}`,
    );
    return unwrapObject<PortableExportBundle>(res, ['bundle', 'export', 'data']);
  },

  async capturePickerSnapshot(
    slug: string,
    body?: PickerSnapshotPayload,
  ): Promise<PickerSnapshotResponse> {
    const res = await requestJson<unknown>(
      `/api/sites/${encodeURIComponent(slug)}/picker/snapshot`,
      {
        method: 'POST',
        body: JSON.stringify(body ?? {}),
      },
    );
    return unwrapObject<PickerSnapshotResponse>(res, ['snapshot', 'data']);
  },

  async previewPickerSelector(
    slug: string,
    body: PickerSelectorPreviewPayload,
  ): Promise<PickerSelectorPreviewResponse> {
    const res = await requestJson<unknown>(
      `/api/sites/${encodeURIComponent(slug)}/picker/preview-selector`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    );
    return unwrapObject<PickerSelectorPreviewResponse>(res, ['preview', 'data']);
  },

  async listHealEvents(filter: HealEventsFilter = {}): Promise<HealEvent[]> {
    const qs = new URLSearchParams();
    if (filter.siteSlug) qs.set('siteSlug', filter.siteSlug);
    if (filter.limit) qs.set('limit', String(filter.limit));
    if (filter.tier) qs.set('tier', String(filter.tier));
    if (filter.outcome) qs.set('outcome', filter.outcome);
    const query = qs.toString();
    const res = await requestJson<unknown>(`/api/heal-events${query ? `?${query}` : ''}`);
    return unwrapArray<HealEvent>(res, ['events', 'healEvents', 'items', 'data']);
  },

  async approveHealEvent(
    slug: string,
    eventId: string,
  ): Promise<{ site: SiteBlueprint; healEvent: HealEvent }> {
    const res = await requestJson<unknown>(
      `/api/sites/${encodeURIComponent(slug)}/heals/${encodeURIComponent(eventId)}/approve`,
      { method: 'POST' },
    );
    const rec = asRecord(res);
    return {
      site: unwrapObject<SiteBlueprint>(rec?.site ?? res, ['site', 'blueprint']),
      healEvent: unwrapObject<HealEvent>(rec?.healEvent ?? res, ['healEvent', 'event']),
    };
  },

  async rejectHealEvent(slug: string, eventId: string): Promise<HealEvent> {
    const res = await requestJson<unknown>(
      `/api/sites/${encodeURIComponent(slug)}/heals/${encodeURIComponent(eventId)}/reject`,
      { method: 'POST' },
    );
    return unwrapObject<HealEvent>(res, ['healEvent', 'event', 'data']);
  },

  async getSettings(): Promise<PublicAppSettings> {
    const res = await requestJson<unknown>('/api/settings');
    return unwrapObject<PublicAppSettings>(res, ['settings', 'data']);
  },

  async updateSettings(patch: UpdateSettingsPayload): Promise<PublicAppSettings> {
    const res = await requestJson<unknown>('/api/settings', {
      method: 'PUT',
      body: JSON.stringify(patch),
    });
    return unwrapObject<PublicAppSettings>(res, ['settings', 'data']);
  },

  getProxies(): Promise<ProxyOverview> {
    return requestJson('/api/proxies');
  },

  addProxies(text: string): Promise<ProxyOverview> {
    return requestJson('/api/proxies', { method: 'POST', body: JSON.stringify({ text }) });
  },

  updateProxies(patch: { enabled?: boolean; direct?: string[] }): Promise<ProxyOverview> {
    return requestJson('/api/proxies', { method: 'PUT', body: JSON.stringify(patch) });
  },

  removeProxy(id: string): Promise<ProxyOverview> {
    return requestJson(`/api/proxies/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },

  testProxies(url: string): Promise<ProxyTestAnswer> {
    return requestJson('/api/proxies/test', { method: 'POST', body: JSON.stringify({ url }) });
  },

  async testWebhook(): Promise<WebhookTestResponse> {
    const res = await fetch('/api/settings/webhook/test', {
      method: 'POST',
      headers: buildAuthHeaders({
        Accept: 'application/json',
      }),
    });
    const text = await res.text();
    let parsed: unknown = undefined;
    if (text.trim().length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }
    const rec = asRecord(parsed);
    if (rec && typeof rec.ok === 'boolean') {
      return {
        ok: rec.ok,
        statusCode: typeof rec.statusCode === 'number' ? rec.statusCode : undefined,
        error: typeof rec.error === 'string' ? rec.error : undefined,
        durationMs: typeof rec.durationMs === 'number' ? rec.durationMs : undefined,
        url: typeof rec.url === 'string' ? rec.url : undefined,
      };
    }
    if (!res.ok) {
      notifyIfUnauthorized(res.status);
      const msg =
        rec && typeof rec.error === 'string'
          ? rec.error
          : typeof parsed === 'string' && parsed.trim().length > 0 && parsed.length < 240
            ? parsed.trim()
            : `Webhook test failed (${res.status})`;
      throw new ApiError(msg, res.status, parsed);
    }
    return {
      ok: true,
      statusCode: res.status,
    };
  },

  async getLabState(): Promise<LabStateMap> {
    const raw = await requestJson<unknown>('/api/lab/state');
    const rec = asRecord(raw);
    const inner = asRecord(rec?.sites) ?? asRecord(rec?.state) ?? rec;
    return {
      shop: normalizeLabSiteState('shop', inner?.shop),
      jobs: normalizeLabSiteState('jobs', inner?.jobs),
      spa: normalizeLabSiteState('spa', inner?.spa),
    };
  },

  async setLabVersion(site: LabSiteKey, version: LabVersion): Promise<LabStateMap> {
    const raw = await requestJson<unknown>('/api/lab/state', {
      method: 'POST',
      body: JSON.stringify({ site, version }),
    });
    const rec = asRecord(raw);
    const mapRec =
      asRecord(rec?.all) ??
      asRecord(rec?.sites) ??
      (rec?.shop && rec?.jobs ? rec : undefined);
    if (mapRec) {
      return {
        shop: normalizeLabSiteState('shop', mapRec.shop),
        jobs: normalizeLabSiteState('jobs', mapRec.jobs),
        spa: normalizeLabSiteState('spa', mapRec.spa),
      };
    }
    return this.getLabState();
  },

  async getLabPreviewHtml(site: LabSiteKey, version: LabVersion): Promise<string> {
    const res = await fetch(`/api/lab/preview/${site}/${version}`, {
      headers: buildAuthHeaders(),
    });
    const text = await res.text();
    if (!res.ok) {
      notifyIfUnauthorized(res.status);
      throw new ApiError(`Failed to load preview (${res.status})`, res.status, text);
    }
    const contentType = res.headers.get('content-type') ?? '';
    if (contentType.includes('application/json')) {
      try {
        const parsed = JSON.parse(text) as Record<string, unknown>;
        if (typeof parsed.html === 'string') return parsed.html;
      } catch {
        void 0;
      }
    }
    return text;
  },

  async getRuntimeStatus(): Promise<RuntimeStatus> {
    try {
      const raw = await requestJson<unknown>('/api/runtime/status');
      const rec = asRecord(raw);
      const inner = asRecord(rec?.headless) ?? asRecord(rec?.runtime) ?? asRecord(rec?.status) ?? rec ?? {};
      const secRec = asRecord(rec?.security) ?? asRecord(inner.security);
      const security: SecurityStatus | undefined = secRec
        ? {
            authRequired: Boolean(secRec.authRequired),
            corsPolicy: secRec.corsPolicy === 'custom' ? 'custom' : 'loopback',
            hostGuardEnabled: secRec.hostGuardEnabled !== false,
          }
        : undefined;
      return {
        playwrightAvailable: Boolean(inner.playwrightAvailable),
        playwrightVersion:
          typeof inner.playwrightVersion === 'string' ? inner.playwrightVersion : undefined,
        browserAvailable: Boolean(inner.browserAvailable),
        browserPath: typeof inner.browserPath === 'string' ? inner.browserPath : undefined,
        browserName: typeof inner.browserName === 'string' ? inner.browserName : undefined,
        ready: Boolean(inner.ready),
        security,
      };
    } catch {
      return {
        playwrightAvailable: false,
        browserAvailable: false,
        ready: false,
      };
    }
  },

  async getWatchdogStatus(): Promise<WatchdogStatus> {
    const raw = await requestJson<unknown>('/api/watchdog/status');
    const rec = asRecord(raw);
    const inner = asRecord(rec?.status) ?? rec ?? {};
    const lastResults = Array.isArray(inner.lastResults)
      ? (inner.lastResults as HealthCheckResult[])
      : undefined;
    const rawSummary = asRecord(inner.lastSummary) as WatchdogStatus['lastSummary'] | undefined;
    const lastSummary: WatchdogStatus['lastSummary'] =
      rawSummary ??
      (lastResults
        ? {
            checkedCount: lastResults.length,
            healedCount: lastResults.filter((r) => r.healedAny).length,
            degradedCount: lastResults.filter((r) => r.status === 'degraded' || r.status === 'broken').length,
            durationMs: lastResults.reduce((acc, r) => acc + (r.durationMs || 0), 0),
            results: lastResults,
          }
        : undefined);
    return {
      running: Boolean(inner.running),
      enabled: Boolean(inner.enabled ?? inner.watchdogEnabled),
      intervalSeconds: Number(inner.intervalSeconds ?? inner.watchdogIntervalSeconds ?? 60),
      lastRunAt: typeof inner.lastRunAt === 'string' ? inner.lastRunAt : undefined,
      nextRunAt: typeof inner.nextRunAt === 'string' ? inner.nextRunAt : undefined,
      lastSummary,
    };
  },

  async runWatchdogNow(): Promise<{ status?: WatchdogStatus; results?: HealthCheckResult[] }> {
    const raw = await requestJson<unknown>('/api/watchdog/run', { method: 'POST' });
    const rec = asRecord(raw);
    const results = unwrapArray<HealthCheckResult>(raw, ['results', 'checks']);
    return {
      results,
      status: rec?.status ? (rec.status as WatchdogStatus) : undefined,
    };
  },
};

export function subscribeStudioEvents(
  onConnected: () => void,
  onEvent: (event: StudioEvent) => void,
): () => void {
  let disposed = false;
  let retryAttempt = 0;
  let retryTimer: number | null = null;
  let activeController: AbortController | null = null;

  const scheduleReconnect = () => {
    if (disposed) return;
    const delayMs = Math.min(15000, 1000 * Math.pow(2, Math.min(retryAttempt, 4)));
    retryAttempt += 1;
    retryTimer = window.setTimeout(() => {
      retryTimer = null;
      void connect();
    }, delayMs);
  };

  const emitChunk = (rawBlock: string) => {
    const lines = rawBlock.split(/\r?\n/);
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith(':')) continue;
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).replace(/^ /, ''));
      }
    }
    if (dataLines.length === 0) return;
    const joined = dataLines.join('\n').trim();
    if (!joined) return;
    try {
      const parsed = JSON.parse(joined) as unknown;
      const rec = asRecord(parsed);
      if (rec && typeof rec.type === 'string' && typeof rec.id === 'string') {
        onEvent(parsed as StudioEvent);
      }
    } catch {
      void 0;
    }
  };

  const connect = async () => {
    if (disposed) return;
    const controller = new AbortController();
    activeController = controller;
    try {
      const res = await fetch('/api/events', {
        method: 'GET',
        headers: buildAuthHeaders({ Accept: 'text/event-stream' }),
        signal: controller.signal,
      });
      if (res.status === 401) {
        notifyIfUnauthorized(401);
        return;
      }
      if (!res.ok || !res.body) {
        scheduleReconnect();
        return;
      }
      retryAttempt = 0;
      onConnected();
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      while (!disposed) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.search(/\r?\n\r?\n/);
        while (boundary !== -1) {
          const match = buffer.slice(boundary).match(/^\r?\n\r?\n/);
          const sepLen = match ? match[0].length : 2;
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + sepLen);
          emitChunk(block);
          boundary = buffer.search(/\r?\n\r?\n/);
        }
      }
      buffer += decoder.decode();
      if (buffer.trim().length > 0) {
        emitChunk(buffer);
      }
      if (!disposed) {
        scheduleReconnect();
      }
    } catch {
      if (!disposed && !controller.signal.aborted) {
        scheduleReconnect();
      }
    } finally {
      if (activeController === controller) {
        activeController = null;
      }
    }
  };

  void connect();

  return () => {
    disposed = true;
    if (retryTimer !== null) {
      window.clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (activeController) {
      activeController.abort();
      activeController = null;
    }
  };
}
