import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import { findApiTool, HOST_NAME } from '../../shared/capturedApis.js';
import { effectOf, requestMessage } from '../../shared/requests.js';
import { liveTools } from '../../shared/siteTree.js';
import type {
  CapturedApiEndpoint,
  ExecutionResult,
  HealEvent,
  LabSite,
  SiteBlueprint,
  ToolParam,
  ToolSpec,
} from '../../shared/types.js';
import {
  agentGrowthPolicySchema,
  codeModeExecuteRequestSchema,
  healPolicySchema,
  labSiteSchema,
  labVersionSchema,
  pickerSelectorPreviewRequestSchema,
  pickerSnapshotRequestSchema,
  siteBlueprintSchema,
  toolSpecSchema,
  updateSettingsRequestSchema,
  updateToolRecipeRequestSchema,
} from '../../shared/schemas.js';
import { ApiPromotionError, promoteCapturedApiToTool } from '../discovery/apiPromoter.js';
import type { DiscoverSiteOptions } from '../discovery/discoverSite.js';
import { getHeadlessEnvironmentStatus, resolveSafeUrl, UnsafeUrlError } from '../discovery/fetcher.js';
import type { SessionRecorder } from '../discovery/sessionRecorder.js';
import {
  capturePickerSnapshot,
  previewPickerSelector,
} from '../discovery/visualPicker.js';
import { buildPortableExportBundle } from '../export/portableExporter.js';
import { GrowthError, withFreeNames, type SiteGrower } from '../growth/siteGrower.js';
import {
  attachCookieHeader,
  buildSameOriginSessionCookie,
  resolveSessionContext,
} from '../healing/authGuard.js';
import { toolResponseCache } from '../healing/responseCache.js';
import { hasCustomUrlOverride, isPatternTool } from '../healing/toolUrlBuilder.js';
import type { DriftLabController } from '../lab/driftLabRouter.js';
import {
  executeCodeModeScript,
  generateCodeModeSdkTypes,
} from '../mcp/codeModeSandbox.js';
import {
  buildMcpClientConfigs,
  type McpNotificationHub,
  type McpToolExecutor,
} from '../mcp/mcpServerFactory.js';
import { isLoopbackHost, type SecurityStatus } from '../middleware/security.js';
import { generateOpenApiSpec } from '../openapi/generator.js';
import { RequestError, type RequestDesk } from '../requests/requestDesk.js';
import { StoreHttpError, type BlueprintStore, type SaveSiteOptions } from '../store/blueprintStore.js';
import { MOST_PROXIES, parseProxyLines, readDirectHost } from '../proxy/proxyList.js';
import { dropUnused, NoProxyError, proxyOverview, testProxies } from '../proxy/proxyPool.js';
import { hideHeaders, hideInError, hideInResult, hidingHeaders } from '../store/headerPrivacy.js';
import type { PlaywrightStorageState, SessionVault } from '../store/sessionVault.js';
import type { WatchdogScheduler } from '../watchdog/scheduler.js';
import { sendDriftWebhook } from '../watchdog/webhookNotifier.js';
import type { StudioEventBus } from './eventBus.js';

export type DiscoverSiteFn = (options: DiscoverSiteOptions) => Promise<SiteBlueprint>;

export interface ApiRouterDeps {
  store: BlueprintStore;
  discoverSiteFn: DiscoverSiteFn;
  executeToolFn: McpToolExecutor;
  driftLab: DriftLabController;
  watchdog: WatchdogScheduler;
  grower: SiteGrower;
  recorder: SessionRecorder;
  requests: RequestDesk;
  notificationHub?: McpNotificationHub;
  eventBus?: StudioEventBus;
  sessionVault?: SessionVault;
  webhookAllowLocalhost?: boolean;
  webhookFetchImpl?: typeof fetch;
  baseUrl?: string;
  security?: SecurityStatus;
  authEnabled?: boolean;
}

const discoverBodySchema = z.object({
  url: z.string().url(),
  name: z.string().min(1).max(120).optional(),
  slug: z
    .string()
    .min(2)
    .max(64)
    .regex(/^[a-z0-9-]+$/, 'Slug must contain only lowercase letters, numbers, and hyphens')
    .optional(),
  allowLocalhost: z.boolean().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  useHeadless: z.boolean().optional(),
  renderJs: z.boolean().optional(),
  aiAssist: z.boolean().optional(),
});

const patchSiteSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  description: z.string().max(1000).optional(),
  allowLocalhost: z.boolean().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  requiresAuth: z.boolean().optional(),
  mcpCodeMode: z.boolean().optional(),
  healPolicy: healPolicySchema.optional(),
  agentGrowth: agentGrowthPolicySchema.optional(),
  status: z.enum(['healthy', 'healed', 'degraded', 'broken', 'discovering']).optional(),
});

const patchBranchSchema = z.object({ enabled: z.boolean() }).strict();

const addProxiesSchema = z.object({ text: z.string() }).strict();
const updateProxiesSchema = z
  .object({ enabled: z.boolean().optional(), direct: z.array(z.string()).max(MOST_PROXIES).optional() })
  .strict();
const testProxiesSchema = z.object({ url: z.string() }).strict();

const invokeBodySchema = z.object({
  params: z.record(z.string(), z.unknown()).optional(),
  autoHeal: z.boolean().optional(),
  skipHealing: z.boolean().optional(),
  skipCache: z.boolean().optional(),
  dryRun: z.boolean().optional(),
  disableLlm: z.boolean().optional(),
  acceptChange: z.boolean().optional(),
  allowLocalhost: z.boolean().optional(),
});

const sessionCookieSchema = z.object({
  name: z.string().min(1),
  value: z.string(),
  domain: z.string().min(1),
  path: z.string().optional(),
  expires: z.number().optional(),
  httpOnly: z.boolean().optional(),
  secure: z.boolean().optional(),
  sameSite: z.enum(['Strict', 'Lax', 'None']).optional(),
});

const sessionOriginSchema = z.object({
  origin: z.string().min(1),
  localStorage: z.array(z.object({ name: z.string(), value: z.string() })).default([]),
});

const putSessionBodySchema = z.object({
  cookies: z.array(sessionCookieSchema).default([]),
  origins: z.array(sessionOriginSchema).default([]),
});

const webhookTestBodySchema = z.object({
  url: z.string().optional(),
  secret: z.string().optional(),
});

const setLabStateBodySchema = z.object({
  site: labSiteSchema,
  version: labVersionSchema,
});

const GUESSED_METHOD = 'The script does not show clearly how this address is called, so it was tried as a read (GET)';
const MAX_DISMISSED = 200;

const promoteApiBodySchema = z.object({
  apiUrl: z.string().url(),
  toolName: z.string().min(1).max(120).optional(),
  method: z.string().optional(),
  operation: z.string().optional(),
  params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
});

const removeApiBodySchema = z.object({
  apiUrl: z.string(),
  method: z.string(),
  operation: z.string().optional(),
});

const dismissApiBodySchema = z.object({ apiUrl: z.string(), method: z.string(), dismissed: z.boolean() });

const HOST_RULE = 'Host names may only have letters, digits, dots and hyphens, such as cdn.example.com';
const hostsBodySchema = (most: number) =>
  z.object({
    hosts: z
      .array(z.string().max(260).toLowerCase().regex(HOST_NAME, HOST_RULE))
      .max(most, `Name at most ${most} hosts`)
      .default([]),
  });
const startRecordingBodySchema = hostsBodySchema(3);
const searchScriptsBodySchema = hostsBodySchema(10);

const answerLoginBodySchema = z.object({ save: z.boolean() });

function resolveBaseUrl(req: Request, fallback?: string): string {
  if (fallback) return fallback.replace(/\/+$/, '');
  const proto = req.protocol || 'http';
  const host = req.get('host') || '127.0.0.1:4321';
  return `${proto}://${host}`;
}

function isMaskedPlaceholder(value: string): boolean {
  const trimmed = value.trim();
  return trimmed === '***' || trimmed.includes('***') || trimmed.includes('•••');
}

export function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<void> | void,
): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

function hasSameRecipe(...tools: ToolSpec[]): boolean {
  const [before, after] = tools.map((tool) =>
    JSON.parse(JSON.stringify({ ...tool, cacheTtlSeconds: undefined, effect: undefined, editedByUser: undefined, needsLook: undefined })),
  );
  return isDeepStrictEqual(before, after);
}

function withoutTool(site: SiteBlueprint, { name, branchId }: ToolSpec): SiteBlueprint {
  const tools = site.tools.filter((tool) => tool.name !== name);
  return branchId ? { ...site, tools } : { ...site, tools, removedTools: [...(site.removedTools ?? []), name] };
}

async function editSite(
  deps: ApiRouterDeps,
  siteId: string,
  mutator: (latest: SiteBlueprint) => SiteBlueprint | null,
  options: SaveSiteOptions,
): Promise<SiteBlueprint | undefined> {
  const saved = await deps.store.mutateSite(siteId, mutator, options);
  if (saved) {
    toolResponseCache.invalidateSite(saved.id);
    await deps.notificationHub?.notifySiteUpdated(saved.slug);
  }
  return saved;
}

function growthHandler(
  deps: ApiRouterDeps,
  fn: (req: Request, res: Response) => Promise<void>,
): RequestHandler {
  return asyncHandler(async (req, res) => {
    try {
      const { slug, branchId } = req.params;
      if (branchId) {
        const site = await deps.store.getSite(slug);
        if (!site?.tree?.some(({ id }) => id === branchId)) {
          throw new GrowthError(404, `Branch "${branchId}" not found on site "${slug}"`);
        }
      }
      await fn(req, res);
    } catch (err) {
      const isRefused = err instanceof GrowthError || err instanceof NoProxyError || err instanceof UnsafeUrlError;
      if (!isRefused) throw err;
      const status = err instanceof GrowthError ? err.statusCode : err instanceof NoProxyError ? 409 : 403;
      res.status(status).json({ error: err.message });
    }
  });
}

function isAllowedInvokeContentType(req: Request): boolean {
  const rawContentType = req.headers['content-type'];
  if (rawContentType === undefined) {
    if (req.headers['transfer-encoding'] !== undefined) {
      return false;
    }
    const contentLengthHeader = req.headers['content-length'];
    if (contentLengthHeader !== undefined) {
      const length = Number.parseInt(contentLengthHeader, 10);
      if (!Number.isFinite(length) || length > 0) {
        return false;
      }
    }
    return true;
  }
  const headerValue = Array.isArray(rawContentType) ? rawContentType[0] : rawContentType;
  const mediaType = headerValue.split(';', 1)[0].trim().toLowerCase();
  return mediaType === 'application/json';
}

function handleMethodNotAllowedInvoke(_req: Request, res: Response): void {
  res.setHeader('Allow', 'POST');
  res.status(405).json({ error: 'Method Not Allowed. Use POST with application/json.' });
}

function isLocalLabTarget(url: string): boolean {
  try {
    const parsed = new URL(url);
    const isLoopback =
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === 'localhost' ||
      parsed.hostname === '::1' ||
      parsed.hostname === '[::1]';
    return isLoopback && parsed.pathname.startsWith('/lab/');
  } catch {
    return false;
  }
}

async function handleToolInvocation(
  req: Request,
  res: Response,
  deps: ApiRouterDeps,
  options: { fromV1Alias?: boolean } = {},
): Promise<void> {
  if (!isAllowedInvokeContentType(req)) {
    res.status(415).json({ error: 'Unsupported Media Type. Use application/json.' });
    return;
  }

  const { slug, toolName } = req.params;
  const site = await deps.store.getSite(slug);
  if (!site) {
    res.status(404).json({ ok: false, error: `Site "${slug}" not found.`, errorKind: 'not_found' });
    return;
  }

  const tools = options.fromV1Alias ? liveTools(site) : site.tools;
  const tool = tools.find((t) => t.name === toolName);
  if (!tool) {
    res.status(404).json({
      ok: false,
      error: `Tool "${toolName}" not found on site "${site.slug}".`,
      errorKind: 'not_found',
    });
    return;
  }

  let params: Record<string, unknown> = {};
  let autoHeal = true;
  let dryRun = false;
  let disableLlm = false;
  let skipCache = false;
  let acceptChange = false;
  let allowLocalhostOverride: boolean | undefined;

  if (options.fromV1Alias) {
    const rawBody =
      req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? (req.body as Record<string, unknown>)
        : {};
    const toolHasSkipCacheParam = tool.params.some((p) => p.name === 'skipCache');
    const querySkipCache = req.query.skipCache === 'true' || req.query.skipCache === '1';
    if (!toolHasSkipCacheParam && typeof rawBody.skipCache === 'boolean') {
      skipCache = rawBody.skipCache;
      const { skipCache: _ignoredSkipCache, ...restParams } = rawBody;
      params = restParams;
    } else {
      params = rawBody;
      skipCache = querySkipCache;
    }
  } else {
    const parsed = invokeBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ ok: false, error: 'Invalid invocation payload', details: parsed.error.flatten() });
      return;
    }
    params = parsed.data.params ?? {};
    dryRun = parsed.data.dryRun === true;
    disableLlm = parsed.data.disableLlm === true;
    skipCache = parsed.data.skipCache === true;
    acceptChange = parsed.data.acceptChange === true;
    if (parsed.data.skipHealing === true) {
      autoHeal = false;
    } else if (parsed.data.autoHeal !== undefined) {
      autoHeal = parsed.data.autoHeal;
    }
    allowLocalhostOverride = parsed.data.allowLocalhost;
  }

  const settings = await deps.store.getSettings();
  const effectiveAllowLocalhost =
    allowLocalhostOverride ??
    site.allowLocalhost ??
    (settings.allowLocalhost && isLocalLabTarget(site.url) ? true : undefined);

  try {
    if (effectOf(tool) === 'changes' && !dryRun) {
      const request = await deps.requests.propose(site, tool.name, params, {
        origin: options.fromV1Alias ? 'REST' : 'Studio',
      });
      const statusUrl = `/api/requests/${request.id}`;
      res.status(202).json({ request, message: requestMessage(request), statusUrl });
      return;
    }

    const result: ExecutionResult = await deps.executeToolFn(site, tool.name, params, {
      autoHeal,
      dryRun,
      disableLlm,
      skipCache,
      acceptChange,
      allowLocalhost: effectiveAllowLocalhost,
    });

    const unsaved = dryRun || (isPatternTool(tool) && hasCustomUrlOverride(tool, params));
    if (!unsaved && result.healed) {
      await deps.notificationHub?.notifySiteUpdated(site.slug);
      deps.eventBus?.emit({
        id: crypto.randomUUID(),
        type: 'heal_event',
        siteSlug: site.slug,
        siteId: site.id,
        toolName: tool.name,
        timestamp: result.healEvent?.timestamp ?? result.executedAt,
        summary: `Auto-healed "${tool.name}" on ${site.name}${result.healEvent?.toVersion ? ` to v${result.healEvent.toVersion}` : ''}`,
        data: {
          status: result.healEvent?.status ?? 'healed',
          ...(result.healEvent
            ? {
                healEventId: result.healEvent.id,
                winningTier: result.healEvent.winningTier,
                fromVersion: result.healEvent.fromVersion,
                toVersion: result.healEvent.toVersion,
              }
            : {}),
        },
      });
    }

    if (!dryRun && result.pendingHealEvent) {
      deps.eventBus?.emit({
        id: crypto.randomUUID(),
        type: 'pending_heal',
        siteSlug: site.slug,
        siteId: site.id,
        toolName: tool.name,
        timestamp: result.pendingHealEvent.timestamp,
        summary: `Heal proposal queued for "${tool.name}" on ${site.name}`,
        data: {
          status: result.pendingHealEvent.status,
          healEventId: result.pendingHealEvent.id,
          fromVersion: result.pendingHealEvent.fromVersion,
        },
      });
    }

    if (result.errorKind === 'auth_expired') {
      deps.eventBus?.emit({
        id: crypto.randomUUID(),
        type: 'auth_expired',
        siteSlug: site.slug,
        siteId: site.id,
        toolName: tool.name,
        timestamp: result.executedAt,
        summary: result.error ?? `Session expired for ${site.name}`,
        data: { errorKind: 'auth_expired' },
      });
    }

    const statusCode = result.ok
      ? 200
      : result.errorKind === 'invalid_input'
        ? 400
        : result.errorKind === 'not_found'
          ? 404
          : result.errorKind === 'auth_expired'
            ? 401
            : result.errorKind === 'needs_approval'
              ? 409
              : 502;

    res.status(statusCode).json({
      ...hideInResult(site, result),
      ...(options.fromV1Alias ? {} : { exits: result.exits }),
    });
  } catch (err) {
    const error = hideInError(site, err);
    if (err instanceof UnsafeUrlError) {
      res.status(403).json({ ok: false, error, errorKind: 'invalid_input' });
      return;
    }
    if (err instanceof RequestError) {
      res.status(err.statusCode).json({ ok: false, error });
      return;
    }
    res.status(502).json({
      ok: false,
      siteId: site.id,
      toolName: tool.name,
      error,
    });
  }
}

export function createApiRouter(deps: ApiRouterDeps): Router {
  const router = Router();

  router.get('/events', (req: Request, res: Response) => {
    if (!deps.eventBus) {
      res.status(503).json({ error: 'Event stream is not configured.' });
      return;
    }
    deps.eventBus.attachSseHandler(req, res);
  });

  router.get('/sites', asyncHandler(async (_req: Request, res: Response) => {
    const sites = await deps.store.listSites();
    res.json({ sites });
  }));

  router.post('/sites', asyncHandler(async (req: Request, res: Response) => {
    const parsed = siteBlueprintSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid SiteBlueprint payload', details: parsed.error.flatten() });
      return;
    }
    const existing = await deps.store.getSite(parsed.data.slug);
    if (existing) {
      res.status(409).json({ error: `Site with slug "${parsed.data.slug}" already exists.` });
      return;
    }
    const saved = await deps.store.saveSite(parsed.data, {
      reason: 'Manual blueprint creation',
      source: 'manual',
    });
    toolResponseCache.invalidateSite(saved.id);
    await deps.notificationHub?.notifySiteUpdated(saved.slug);
    res.status(201).json({ site: saved });
  }));

  router.post('/sites/discover', asyncHandler(async (req: Request, res: Response) => {
    const parsed = discoverBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid discovery request', details: parsed.error.flatten() });
      return;
    }

    const settings = await deps.store.getSettings();
    const allowLocalhost =
      parsed.data.allowLocalhost ??
      (isLocalLabTarget(parsed.data.url) ? true : settings.allowLocalhost);

    try {
      const discovered = await deps.discoverSiteFn({
        url: parsed.data.url,
        name: parsed.data.name,
        headers: parsed.data.headers,
        allowLocalhost,
        useHeadless: parsed.data.useHeadless ?? parsed.data.renderJs,
        llmConfig: settings.llm,
        aiAssist: parsed.data.aiAssist,
        timeoutMs: settings.defaultTimeoutMs,
        maxRetries: settings.maxRetries,
        readPublished: true,
        compareWithBrowser: true,
        respectRobots: settings.respectRobots,
      });

      if (parsed.data.slug) {
        const collision = await deps.store.getSite(parsed.data.slug);
        discovered.slug = collision
          ? `${parsed.data.slug}-${crypto.randomUUID().slice(0, 4)}`
          : parsed.data.slug;
      }

      const saved = await deps.store.saveSite(discovered, {
        reason: `Initial discovery from ${parsed.data.url}`,
        source: 'discovery',
      });
      toolResponseCache.invalidateSite(saved.id);
      await deps.notificationHub?.notifySiteUpdated(saved.slug);
      deps.eventBus?.emit({
        id: crypto.randomUUID(),
        type: 'site_updated',
        siteSlug: saved.slug,
        siteId: saved.id,
        timestamp: saved.updatedAt,
        summary: `Discovered "${saved.name}" with ${saved.tools.length} tool(s)`,
        data: { version: saved.version, toolCount: saved.tools.length, source: 'discovery' },
      });
      res.status(201).json({ site: saved });
    } catch (err) {
      if (err instanceof UnsafeUrlError) {
        res.status(403).json({ error: err.message });
        return;
      }
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Discovery failed',
      });
    }
  }));

  router.get('/sites/:slug', asyncHandler(async (req: Request, res: Response) => {
    const site = await deps.store.getSite(req.params.slug);
    if (!site) {
      res.status(404).json({ error: `Site "${req.params.slug}" not found.` });
      return;
    }
    res.json({ site });
  }));

  router.patch('/sites/:slug', asyncHandler(async (req: Request, res: Response) => {
    const site = await deps.store.getSite(req.params.slug);
    if (!site) {
      res.status(404).json({ error: `Site "${req.params.slug}" not found.` });
      return;
    }
    const parsed = patchSiteSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid site update payload', details: parsed.error.flatten() });
      return;
    }
    const saved = await editSite(deps, site.id, (latest) => ({ ...latest, ...parsed.data }), {
      reason: 'Site metadata updated',
      source: 'manual',
    });
    if (!saved) {
      res.status(404).json({ error: `Site "${req.params.slug}" not found.` });
      return;
    }
    res.json({ site: saved });
  }));

  router.delete('/sites/:slug', asyncHandler(async (req: Request, res: Response) => {
    const existing = await deps.store.getSite(req.params.slug);
    const deleted = await deps.store.deleteSite(req.params.slug);
    if (!deleted) {
      res.status(404).json({ error: `Site "${req.params.slug}" not found.` });
      return;
    }
    if (existing) {
      toolResponseCache.invalidateSite(existing.id);
      await deps.recorder.forget(existing.id);
    }
    res.json({ ok: true, deleted: req.params.slug });
  }));

  router.post('/sites/:slug/tools', asyncHandler(async (req: Request, res: Response) => {
    const site = await deps.store.getSite(req.params.slug);
    if (!site) {
      res.status(404).json({ error: `Site "${req.params.slug}" not found.` });
      return;
    }

    let tool: ToolSpec;
    let reason: string | undefined;

    const wrapped = updateToolRecipeRequestSchema.safeParse(req.body);
    if (wrapped.success) {
      tool = wrapped.data.tool;
      reason = wrapped.data.reason;
    } else {
      const direct = toolSpecSchema.safeParse(req.body);
      if (!direct.success) {
        res.status(400).json({
          error: 'Invalid ToolSpec payload',
          details: direct.error.flatten(),
        });
        return;
      }
      tool = direct.data;
    }

    const options: SaveSiteOptions = { source: 'manual' };
    let existed = false;
    const saved = await editSite(
      deps,
      site.id,
      (latest) => {
        const tools = [...latest.tools];
        const index = tools.findIndex((t) => t.id === tool.id);
        if (tools.some((t, i) => i !== index && t.name === tool.name)) {
          throw new StoreHttpError(409, `Another tool is already named "${tool.name}".`);
        }
        const stored: ToolSpec | undefined = tools[index];
        existed = index >= 0;
        if (tool.branchId && stored?.branchId !== tool.branchId) return null;
        const label = stored && effectOf(stored) === 'changes' ? 'changes' : undefined;
        const names = tool.fields.map((field) => field.name);
        const repeated = names.find((name, i) => names.indexOf(name) < i);
        if (repeated && !isDeepStrictEqual(names, stored?.fields.map((field) => field.name))) {
          throw new StoreHttpError(400, `Two fields are named "${repeated}". Give each field a name of its own.`);
        }
        const isUntouched = stored && !stored.editedByUser && hasSameRecipe(stored, tool);
        tool = { ...tool, effect: tool.effect ?? label, editedByUser: isUntouched ? undefined : true };
        tools[existed ? index : tools.length] = tool;
        options.reason =
          reason ?? (existed ? `Updated tool "${tool.name}"` : `Added custom tool "${tool.name}"`);
        const { removedTools } = stored && stored.name !== tool.name ? withoutTool(latest, stored) : latest;
        return { ...latest, tools, removedTools };
      },
      options,
    );
    if (!saved) {
      res.status(409).json({ error: `Tool "${tool.name}" no longer exists on site "${site.slug}".` });
      return;
    }
    res.status(existed ? 200 : 201).json({ site: saved, tool });
  }));

  router.post('/sites/:slug/tools/from-api', asyncHandler(async (req: Request, res: Response) => {
    const site = await deps.store.getSite(req.params.slug);
    if (!site) {
      res.status(404).json({ error: `Site "${req.params.slug}" not found.` });
      return;
    }

    const parsed = promoteApiBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'Invalid API promotion request',
        details: parsed.error.flatten(),
      });
      return;
    }

    const settings = await deps.store.getSettings();
    const { apiUrl, toolName, method, operation, params: values = {} } = parsed.data;
    const isTarget = (entry: CapturedApiEndpoint) =>
      entry.url === apiUrl &&
      (!method || entry.method.toUpperCase() === method.toUpperCase()) &&
      (!operation || entry.graphqlOperationName === operation);
    const typed = ({ in: place, type }: ToolParam, value: string | number | boolean) =>
      place === 'variable' && type === 'number' && value !== '' && Number.isFinite(Number(value)) ? Number(value) : value;
    const recordedApi = deps.recorder.suggestions(site.slug).find(isTarget);
    const existingApi = recordedApi ?? (site.capturedApis ?? []).find(isTarget);
    if (!existingApi && parsed.data.params) {
      res.status(404).json({ error: 'This suggestion no longer exists' });
      return;
    }
    const targetApi: CapturedApiEndpoint = existingApi
      ? {
          ...existingApi,
          params: existingApi.params?.map((param) =>
            Object.hasOwn(values, param.name) ? { ...param, defaultValue: typed(param, values[param.name]) } : param,
          ),
        }
      : {
          url: apiUrl,
          method: 'GET',
          statusCode: 200,
          contentType: 'application/json',
        };

    const allowLocalhost =
      site.allowLocalhost ??
      (isLocalLabTarget(apiUrl) ? true : settings.allowLocalhost);

    const { sessionKey } = await resolveSessionContext(deps.sessionVault, site);
    const cookie = await buildSameOriginSessionCookie(deps.sessionVault, sessionKey, apiUrl, site.origin);

    try {
      const { tool, updatedApi } = await promoteCapturedApiToTool(targetApi, {
        headers: attachCookieHeader(site.headers ?? {}, cookie),
        siteOrigin: site.origin,
        allowLocalhost,
        timeoutMs: settings.defaultTimeoutMs,
        existingToolNames: site.tools.map((t) => t.name),
        toolName,
      });

      const options: SaveSiteOptions = { source: 'manual' };
      let added = tool;
      const saved = await editSite(
        deps,
        site.id,
        (latest) => {
          const existing = targetApi.source && findApiTool(latest, targetApi);
          [added] = existing ? [existing] : withFreeNames([tool], latest.tools);
          if (existing) return null;
          options.reason = `Promoted captured JSON API "${apiUrl}" to tool "${added.name}"`;
          const next = { ...latest, tools: [...latest.tools, added] };
          if (recordedApi) return next;
          const capturedApis = [...(latest.capturedApis ?? [])];
          const index = capturedApis.findIndex(isTarget);
          capturedApis[index >= 0 ? index : capturedApis.length] = updatedApi;
          return { ...next, capturedApis };
        },
        options,
      );
      const current = saved ?? (await deps.store.getSite(site.id));
      if (!current) {
        res.status(404).json({ error: `Site "${req.params.slug}" not found.` });
        return;
      }
      res.status(saved ? 201 : 200).json({ site: current, tool: added, ...(recordedApi ? {} : { promotedApi: updatedApi }) });
    } catch (err) {
      if (err instanceof UnsafeUrlError) {
        res.status(403).json({ error: err.message });
        return;
      }
      if (err instanceof ApiPromotionError) {
        const wasGuessed = targetApi.methodGuessed && [404, 405].includes(err.statusCode);
        res.status(422).json({
          error: wasGuessed ? `${err.message}. ${GUESSED_METHOD}` : err.message,
          directHttpStatus: err.statusCode,
          directHttpReason: err.reason,
        });
        return;
      }
      res.status(422).json({
        error: err instanceof Error ? err.message : 'Failed to promote API endpoint',
        directHttpStatus: 0,
        directHttpReason: err instanceof Error ? err.message : 'Unknown error',
      });
    }
  }));

  router.delete('/sites/:slug/tools/:toolName', asyncHandler(async (req: Request, res: Response) => {
    const site = await deps.store.getSite(req.params.slug);
    if (!site) {
      res.status(404).json({ error: `Site "${req.params.slug}" not found.` });
      return;
    }
    const { toolName } = req.params;
    const saved = await editSite(
      deps,
      site.id,
      (latest) => {
        const tool = latest.tools.find(({ name }) => name === toolName);
        return tool ? withoutTool(latest, tool) : null;
      },
      { reason: `Deleted tool "${toolName}"`, source: 'manual' },
    );
    if (!saved) {
      res.status(404).json({ error: `Tool "${toolName}" not found on site "${site.slug}".` });
      return;
    }
    res.json({ ok: true, deleted: toolName, site: saved });
  }));

  router.delete('/sites/:slug/apis', growthHandler(deps, async (req, res) => {
    const parsed = removeApiBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid suggestion', details: parsed.error.flatten() });
      return;
    }
    const { apiUrl, method, operation } = parsed.data;
    const { slug } = req.params;
    const isTarget = (api: CapturedApiEndpoint) =>
      api.source && api.url === apiUrl && api.method === method && api.graphqlOperationName === operation;
    const recordedApi = deps.recorder.suggestions(slug).find(isTarget);
    if (recordedApi) deps.recorder.removeSuggestion(slug, recordedApi);
    const site = recordedApi
      ? await deps.store.getSite(slug)
      : await editSite(
          deps,
          slug,
          (latest) => {
            const known = latest.capturedApis ?? [];
            const capturedApis = known.filter((api) => !isTarget(api));
            return capturedApis.length === known.length ? null : { ...latest, capturedApis };
          },
          { reason: 'Removed a suggested API', source: 'manual' },
        );
    if (!site) throw new GrowthError(404, 'This suggestion no longer exists');
    res.json({ site, suggestions: deps.recorder.suggestions(slug) });
  }));

  router.patch('/sites/:slug/apis', growthHandler(deps, async (req, res) => {
    const parsed = dismissApiBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid suggestion', details: parsed.error.flatten() });
      return;
    }
    const { apiUrl, method, dismissed } = parsed.data;
    const isTarget = ({ source, url, method: known }: CapturedApiEndpoint) =>
      (source === 'published' || source === 'script') && url === apiUrl && known === method;
    const site = await editSite(
      deps,
      req.params.slug,
      (latest) => {
        const known = latest.capturedApis ?? [];
        const target = known.find(isTarget);
        if (!target) return null;
        const { dismissed: _, ...api } = target;
        const others = known.filter((other) => other !== target);
        const surplus = others.filter((other) => other.dismissed).slice(0, 1 - MAX_DISMISSED);
        return {
          ...latest,
          capturedApis: [
            ...others.filter((other) => !surplus.includes(other)),
            { ...api, ...(dismissed ? { dismissed } : {}) },
          ],
        };
      },
      { createRevision: false },
    );
    if (!site) throw new GrowthError(404, 'This suggestion no longer exists');
    res.json({ site });
  }));

  const recordingOf = (slug: string) => ({
    recording: deps.recorder.status(slug) ?? null,
    suggestions: deps.recorder.suggestions(slug),
  });

  router.post('/sites/:slug/recording', growthHandler(deps, async (req, res) => {
    if (!isLoopbackHost(req.socket.remoteAddress?.replace(/^::ffff:/, ''))) {
      throw new GrowthError(409, 'Open Studio on the computer that runs unlatch');
    }
    const parsed = startRecordingBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0].message, details: parsed.error.flatten() });
      return;
    }
    await deps.recorder.start(req.params.slug, parsed.data.hosts);
    res.json(recordingOf(req.params.slug));
  }));

  router.get('/sites/:slug/recording', (req: Request, res: Response) => {
    res.json(recordingOf(req.params.slug));
  });

  router.delete('/sites/:slug/recording', growthHandler(deps, async (req, res) => {
    deps.recorder.dismiss(req.params.slug);
    res.json(recordingOf(req.params.slug));
  }));

  router.post('/sites/:slug/recording/stop', growthHandler(deps, async (req, res) => {
    await deps.recorder.stop(req.params.slug);
    res.json(recordingOf(req.params.slug));
  }));

  router.post('/sites/:slug/recording/login', growthHandler(deps, async (req, res) => {
    const parsed = answerLoginBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Say whether to save the login', details: parsed.error.flatten() });
      return;
    }
    await deps.recorder.answerLogin(req.params.slug, parsed.data.save);
    res.json(recordingOf(req.params.slug));
  }));

  router.post('/sites/:slug/published', growthHandler(deps, async (req, res) => {
    res.json({ site: await deps.grower.readPublished(req.params.slug) });
  }));

  router.post('/sites/:slug/scripts', growthHandler(deps, async (req, res) => {
    const parsed = searchScriptsBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0].message, details: parsed.error.flatten() });
      return;
    }
    res.json({ site: await deps.grower.searchScripts(req.params.slug, parsed.data.hosts) });
  }));

  router.post('/sites/:slug/tree/start', growthHandler(deps, async (req, res) => {
    res.json({ site: await deps.grower.start(req.params.slug) });
  }));

  router.post('/sites/:slug/tree/:branchId/grow', growthHandler(deps, async (req, res) => {
    res.json(await deps.grower.grow(req.params.slug, req.params.branchId, 'user'));
  }));

  router.post('/sites/:slug/tree/:branchId/approve', growthHandler(deps, async (req, res) => {
    res.json(await deps.grower.approve(req.params.slug, req.params.branchId));
  }));

  router.patch('/sites/:slug/tree/:branchId', growthHandler(deps, async (req, res) => {
    const parsed = patchBranchSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid branch update payload', details: parsed.error.flatten() });
      return;
    }
    res.json(await deps.grower.setEnabled(req.params.slug, req.params.branchId, parsed.data.enabled));
  }));

  router.delete('/sites/:slug/tree/:branchId', growthHandler(deps, async (req, res) => {
    res.json({ site: await deps.grower.remove(req.params.slug, req.params.branchId) });
  }));

  router.get('/sites/:slug/tools/:toolName/invoke', handleMethodNotAllowedInvoke);

  router.post(
    '/sites/:slug/tools/:toolName/invoke',
    asyncHandler((req: Request, res: Response) => handleToolInvocation(req, res, deps)),
  );

  router.post('/sites/:slug/check', asyncHandler(async (req: Request, res: Response) => {
    const site = await deps.store.getSite(req.params.slug);
    if (!site) {
      res.status(404).json({ error: `Site "${req.params.slug}" not found.` });
      return;
    }
    const result = await deps.watchdog.checkSite(site, { full: true });
    res.json(result);
  }));

  router.get('/sites/:slug/revisions', asyncHandler(async (req: Request, res: Response) => {
    const site = await deps.store.getSite(req.params.slug);
    if (!site) {
      res.status(404).json({ error: `Site "${req.params.slug}" not found.` });
      return;
    }
    const revisions = await deps.store.listRevisions(site.id);
    res.json({ revisions });
  }));

  router.get('/sites/:slug/revisions/:version', asyncHandler(async (req: Request, res: Response) => {
    const site = await deps.store.getSite(req.params.slug);
    if (!site) {
      res.status(404).json({ error: `Site "${req.params.slug}" not found.` });
      return;
    }
    const version = Number.parseInt(req.params.version, 10);
    if (!Number.isFinite(version) || version <= 0) {
      res.status(400).json({ error: 'Invalid revision version number.' });
      return;
    }
    const revision = await deps.store.getRevision(site.id, version);
    if (!revision) {
      res.status(404).json({ error: `Revision v${version} not found for "${site.slug}".` });
      return;
    }
    res.json({ revision });
  }));

  router.post('/sites/:slug/revisions/:version/rollback', asyncHandler(async (req: Request, res: Response) => {
    const site = await deps.store.getSite(req.params.slug);
    if (!site) {
      res.status(404).json({ error: `Site "${req.params.slug}" not found.` });
      return;
    }
    const version = Number.parseInt(req.params.version, 10);
    if (!Number.isFinite(version) || version <= 0) {
      res.status(400).json({ error: 'Invalid revision version number.' });
      return;
    }
    const reason =
      req.body && typeof req.body.reason === 'string' ? req.body.reason : undefined;
    const result = await deps.store.rollbackSite(site.id, version, reason);
    if (!result) {
      res.status(404).json({ error: `Revision v${version} not found for "${site.slug}".` });
      return;
    }
    toolResponseCache.invalidateSite(result.blueprint.id);
    await deps.notificationHub?.notifySiteUpdated(result.blueprint.slug);
    deps.eventBus?.emit({
      id: crypto.randomUUID(),
      type: 'site_updated',
      siteSlug: result.blueprint.slug,
      siteId: result.blueprint.id,
      timestamp: result.blueprint.updatedAt,
      summary: `Rolled back "${result.blueprint.name}" to v${version} (now v${result.blueprint.version})`,
      data: { version: result.blueprint.version, rolledBackFromVersion: version, source: 'rollback' },
    });
    res.json({ site: result.blueprint, revision: result.revision });
  }));

  router.post('/sites/:slug/heals/:eventId/approve', asyncHandler(async (req: Request, res: Response) => {
    const site = await deps.store.getSite(req.params.slug);
    if (!site) {
      res.status(404).json({ error: `Site "${req.params.slug}" not found.` });
      return;
    }
    try {
      const { site: updatedSite, healEvent } = await deps.store.approvePendingHeal(
        site.id,
        req.params.eventId,
      );
      toolResponseCache.invalidateSite(updatedSite.id);
      await deps.notificationHub?.notifySiteUpdated(updatedSite.slug);
      deps.eventBus?.emit({
        id: crypto.randomUUID(),
        type: 'heal_event',
        siteSlug: updatedSite.slug,
        siteId: updatedSite.id,
        toolName: healEvent.toolName,
        timestamp: healEvent.resolvedAt ?? new Date().toISOString(),
        summary: `Approved heal proposal for "${healEvent.toolName}" on ${updatedSite.name}${healEvent.toVersion ? ` (v${healEvent.toVersion})` : ''}`,
        data: {
          status: healEvent.status,
          healEventId: healEvent.id,
          fromVersion: healEvent.fromVersion,
          toVersion: healEvent.toVersion,
          winningTier: healEvent.winningTier,
        },
      });
      res.status(200).json({ site: updatedSite, healEvent });
    } catch (err) {
      const statusCode =
        err && typeof err === 'object' && 'statusCode' in err
          ? (err as { statusCode?: number }).statusCode
          : undefined;
      if (statusCode === 404 || statusCode === 409) {
        res.status(statusCode).json({ error: err instanceof Error ? err.message : String(err) });
        return;
      }
      throw err;
    }
  }));

  router.post('/sites/:slug/heals/:eventId/reject', asyncHandler(async (req: Request, res: Response) => {
    const site = await deps.store.getSite(req.params.slug);
    if (!site) {
      res.status(404).json({ error: `Site "${req.params.slug}" not found.` });
      return;
    }
    try {
      const healEvent = await deps.store.rejectPendingHeal(site.id, req.params.eventId);
      deps.eventBus?.emit({
        id: crypto.randomUUID(),
        type: 'heal_event',
        siteSlug: site.slug,
        siteId: site.id,
        toolName: healEvent.toolName,
        timestamp: healEvent.resolvedAt ?? new Date().toISOString(),
        summary: `Rejected heal proposal for "${healEvent.toolName}" on ${site.name}`,
        data: {
          status: healEvent.status,
          healEventId: healEvent.id,
          fromVersion: healEvent.fromVersion,
        },
      });
      res.status(200).json({ healEvent });
    } catch (err) {
      const statusCode =
        err && typeof err === 'object' && 'statusCode' in err
          ? (err as { statusCode?: number }).statusCode
          : undefined;
      if (statusCode === 404 || statusCode === 409) {
        res.status(statusCode).json({ error: err instanceof Error ? err.message : String(err) });
        return;
      }
      throw err;
    }
  }));

  router.get('/sites/:slug/session', asyncHandler(async (req: Request, res: Response) => {
    const site = await deps.store.getSite(req.params.slug);
    if (!site) {
      res.status(404).json({ error: `Site "${req.params.slug}" not found.` });
      return;
    }
    if (!deps.sessionVault) {
      res.json({ hasSession: false });
      return;
    }
    const status = await deps.sessionVault.getSessionStatus(site.id);
    res.json(status);
  }));

  router.put('/sites/:slug/session', asyncHandler(async (req: Request, res: Response) => {
    const site = await deps.store.getSite(req.params.slug);
    if (!site) {
      res.status(404).json({ error: `Site "${req.params.slug}" not found.` });
      return;
    }
    if (!deps.sessionVault) {
      res.status(501).json({ error: 'Session vault is not configured.' });
      return;
    }
    const parsed = putSessionBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid Playwright storageState payload', details: parsed.error.flatten() });
      return;
    }
    const storageState: PlaywrightStorageState = {
      cookies: parsed.data.cookies.map((c) => ({
        name: c.name,
        value: c.value,
        domain: c.domain,
        path: c.path ?? '/',
        expires: c.expires ?? -1,
        ...(c.httpOnly !== undefined ? { httpOnly: c.httpOnly } : {}),
        ...(c.secure !== undefined ? { secure: c.secure } : {}),
        ...(c.sameSite !== undefined ? { sameSite: c.sameSite } : {}),
      })),
      origins: parsed.data.origins.map((o) => ({
        origin: o.origin,
        localStorage: o.localStorage,
      })),
    };
    const status = await deps.sessionVault.saveSession(site.id, storageState);
    toolResponseCache.invalidateSite(site.id);
    res.json(status);
  }));

  router.delete('/sites/:slug/session', asyncHandler(async (req: Request, res: Response) => {
    const site = await deps.store.getSite(req.params.slug);
    if (!site) {
      res.status(404).json({ error: `Site "${req.params.slug}" not found.` });
      return;
    }
    if (!deps.sessionVault) {
      res.json({ ok: true, deleted: false });
      return;
    }
    const deleted = await deps.sessionVault.deleteSession(site.id);
    toolResponseCache.invalidateSite(site.id);
    res.json({ ok: true, deleted });
  }));

  router.get('/sites/:slug/openapi.json', asyncHandler(async (req: Request, res: Response) => {
    const site = await deps.store.getSite(req.params.slug);
    if (!site) {
      res.status(404).json({ error: `Site "${req.params.slug}" not found.` });
      return;
    }
    const baseUrl = resolveBaseUrl(req, deps.baseUrl);
    res.json(generateOpenApiSpec(hideHeaders(site, site), baseUrl));
  }));

  router.get('/sites/:slug/mcp-config', asyncHandler(async (req: Request, res: Response) => {
    const site = await deps.store.getSite(req.params.slug);
    if (!site) {
      res.status(404).json({ error: `Site "${req.params.slug}" not found.` });
      return;
    }
    const baseUrl = resolveBaseUrl(req, deps.baseUrl);
    const modeParam = typeof req.query.mode === 'string' ? req.query.mode.toLowerCase() : undefined;
    const effectiveCodeMode =
      modeParam === 'code' ? true : modeParam === 'standard' ? false : site.mcpCodeMode;
    res.json(
      buildMcpClientConfigs(site.slug, baseUrl, deps.store.dataDir, {
        authEnabled: deps.authEnabled ?? deps.security?.authRequired ?? false,
        siteUrl: site.url,
        codeMode: effectiveCodeMode,
      }),
    );
  }));

  router.get('/sites/:slug/code-mode/sdk.d.ts', asyncHandler(async (req: Request, res: Response) => {
    const site = await deps.store.getSite(req.params.slug);
    if (!site) {
      res.status(404).json({ error: `Site "${req.params.slug}" not found.` });
      return;
    }
    res.type('text/plain; charset=utf-8').send(generateCodeModeSdkTypes(site));
  }));

  router.post('/sites/:slug/code-mode/execute', asyncHandler(async (req: Request, res: Response) => {
    const site = await deps.store.getSite(req.params.slug);
    if (!site) {
      res.status(404).json({
        ok: false,
        error: `Site "${req.params.slug}" not found.`,
        logs: [],
        toolCalls: [],
        durationMs: 0,
      });
      return;
    }
    const parsed = codeModeExecuteRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: 'Invalid Code Mode execution payload',
        details: parsed.error.flatten(),
        logs: [],
        toolCalls: [],
        durationMs: 0,
      });
      return;
    }
    const settings = await deps.store.getSettings();
    const effectiveAllowLocalhost =
      site.allowLocalhost ??
      (settings.allowLocalhost && isLocalLabTarget(site.url) ? true : undefined);

    const result = await executeCodeModeScript({
      blueprint: site,
      code: parsed.data.code,
      executeToolFn: hidingHeaders(deps.executeToolFn),
      timeoutMs: parsed.data.timeoutMs,
      allowLocalhost: effectiveAllowLocalhost,
    });

    if (result.toolCalls.some((call) => call.healed)) {
      await deps.notificationHub?.notifySiteUpdated(site.slug);
    }

    res.json(result);
  }));

  router.get('/sites/:slug/export-bundle', asyncHandler(async (req: Request, res: Response) => {
    const site = await deps.store.getSite(req.params.slug);
    if (!site) {
      res.status(404).json({ error: `Site "${req.params.slug}" not found.` });
      return;
    }
    const includeDocker = req.query.docker !== 'false';
    const bundle = buildPortableExportBundle(site, { includeDocker });
    res.json(bundle);
  }));

  router.post('/sites/:slug/picker/snapshot', asyncHandler(async (req: Request, res: Response) => {
    const site = await deps.store.getSite(req.params.slug);
    if (!site) {
      res.status(404).json({ error: `Site "${req.params.slug}" not found.` });
      return;
    }
    const parsed = pickerSnapshotRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid picker snapshot request', details: parsed.error.flatten() });
      return;
    }
    const settings = await deps.store.getSettings();
    const targetUrl = parsed.data.url ?? site.url;
    const allowLocalhost =
      parsed.data.allowLocalhost ??
      site.allowLocalhost ??
      (isLocalLabTarget(targetUrl) ? true : settings.allowLocalhost);
    try {
      const snapshot = await capturePickerSnapshot({
        url: targetUrl,
        useHeadless: parsed.data.useHeadless ?? site.useHeadless,
        allowLocalhost,
        headers: site.headers,
        siteOrigin: site.origin,
        timeoutMs: settings.defaultTimeoutMs,
        sessionVault: deps.sessionVault,
        siteId: site.id,
      });
      res.json(snapshot);
    } catch (err) {
      if (err instanceof UnsafeUrlError) {
        res.status(403).json({ error: err.message });
        return;
      }
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Failed to capture picker snapshot',
      });
    }
  }));

  router.post('/sites/:slug/picker/preview-selector', asyncHandler(async (req: Request, res: Response) => {
    const site = await deps.store.getSite(req.params.slug);
    if (!site) {
      res.status(404).json({ error: `Site "${req.params.slug}" not found.` });
      return;
    }
    const parsed = pickerSelectorPreviewRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid picker selector preview request', details: parsed.error.flatten() });
      return;
    }
    const settings = await deps.store.getSettings();
    const targetUrl = parsed.data.url ?? site.url;
    const allowLocalhost =
      parsed.data.allowLocalhost ??
      site.allowLocalhost ??
      (isLocalLabTarget(targetUrl) ? true : settings.allowLocalhost);
    try {
      const preview = await previewPickerSelector({
        url: targetUrl,
        containerSelector: parsed.data.containerSelector,
        fieldSelector: parsed.data.fieldSelector,
        attribute: parsed.data.attribute,
        useHeadless: parsed.data.useHeadless ?? site.useHeadless,
        allowLocalhost,
        headers: site.headers,
        siteOrigin: site.origin,
        timeoutMs: settings.defaultTimeoutMs,
        sessionVault: deps.sessionVault,
        siteId: site.id,
      });
      res.json(preview);
    } catch (err) {
      if (err instanceof UnsafeUrlError) {
        res.status(403).json({ error: err.message });
        return;
      }
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Failed to preview selector',
      });
    }
  }));

  router.get('/heal-events', asyncHandler(async (req: Request, res: Response) => {
    const siteSlug = typeof req.query.siteSlug === 'string' ? req.query.siteSlug : undefined;
    const siteIdQuery = typeof req.query.siteId === 'string' ? req.query.siteId : undefined;
    const toolName = typeof req.query.toolName === 'string' ? req.query.toolName : undefined;
    const outcome =
      typeof req.query.outcome === 'string'
        ? req.query.outcome
        : typeof req.query.status === 'string'
          ? req.query.status
          : undefined;
    const tierParam = typeof req.query.tier === 'string' ? Number.parseInt(req.query.tier, 10) : undefined;
    const limitParam = typeof req.query.limit === 'string' ? Number.parseInt(req.query.limit, 10) : undefined;

    let resolvedSiteId = siteIdQuery;
    if (siteSlug && !resolvedSiteId) {
      const site = await deps.store.getSite(siteSlug);
      if (!site) {
        res.json({ events: [] });
        return;
      }
      resolvedSiteId = site.id;
    }

    const validStatus: HealEvent['status'] | undefined =
      outcome === 'healed' ||
      outcome === 'failed' ||
      outcome === 'transient_error' ||
      outcome === 'rolled_back' ||
      outcome === 'pending' ||
      outcome === 'rejected'
        ? outcome
        : undefined;

    let events = await deps.store.listHealEvents({
      siteId: resolvedSiteId,
      toolName,
      status: validStatus,
    });

    if (tierParam && (tierParam === 1 || tierParam === 2 || tierParam === 3)) {
      events = events.filter((e) => e.winningTier === tierParam);
    }

    if (limitParam !== undefined && Number.isFinite(limitParam) && limitParam >= 0) {
      events = events.slice(0, limitParam);
    }

    res.json({ events });
  }));

  router.get('/settings', asyncHandler(async (_req: Request, res: Response) => {
    const publicSettings = await deps.store.getPublicSettings();
    res.json(publicSettings);
  }));

  router.put('/settings', asyncHandler(async (req: Request, res: Response) => {
    const parsed = updateSettingsRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid settings payload', details: parsed.error.flatten() });
      return;
    }

    const patch = { ...parsed.data };
    if (patch.llm && 'apiKey' in patch.llm) {
      const rawKey = patch.llm.apiKey;
      if (typeof rawKey === 'string' && isMaskedPlaceholder(rawKey)) {
        const { apiKey: _ignored, ...restLlm } = patch.llm;
        patch.llm = restLlm;
      }
    }
    if (patch.webhook && 'secret' in patch.webhook) {
      const rawSecret = patch.webhook.secret;
      if (typeof rawSecret === 'string' && isMaskedPlaceholder(rawSecret)) {
        const { secret: _ignoredSecret, ...restWebhook } = patch.webhook;
        patch.webhook = restWebhook;
      }
    }

    await deps.store.updateSettings(patch);
    await deps.watchdog.refreshSchedule();
    const publicSettings = await deps.store.getPublicSettings();
    res.json(publicSettings);
  }));

  router.post('/settings/webhook/test', asyncHandler(async (req: Request, res: Response) => {
    const parsed = webhookTestBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ ok: false, error: 'Invalid webhook test payload' });
      return;
    }
    const settings = await deps.store.getSettings();
    const savedWebhook = settings.webhook ?? { enabled: false };
    const overrideUrl = parsed.data.url?.trim();
    const overrideSecret = parsed.data.secret;
    const effectiveSecret =
      typeof overrideSecret === 'string' && !isMaskedPlaceholder(overrideSecret)
        ? overrideSecret
        : savedWebhook.secret;

    const testResult = await sendDriftWebhook(
      {
        enabled: true,
        url: overrideUrl || savedWebhook.url,
        secret: effectiveSecret,
      },
      {
        event: 'test',
        timestamp: new Date().toISOString(),
        message: 'unlatch drift webhook test ping',
      },
      {
        allowLocalhost: deps.webhookAllowLocalhost,
        fetchImpl: deps.webhookFetchImpl,
      },
    );
    res.json(testResult);
  }));

  router.get('/proxies', asyncHandler(async (_req, res) => {
    res.json(proxyOverview((await deps.store.getSettings()).proxies));
  }));

  router.post('/proxies', growthHandler(deps, async (req, res) => {
    const { success, data } = addProxiesSchema.safeParse(req.body);
    const added = parseProxyLines(success ? data.text : '');
    if ('errors' in added) {
      const reasons = added.errors.slice(0, 5).map(({ line, reason }) => `Line ${line}: ${reason}.`);
      res.status(400).json({ error: `Nothing was added. ${reasons.join(' ')}`, errors: added.errors });
      return;
    }
    if (added.proxies.length === 0) {
      res.status(400).json({ error: 'Write one proxy per line.', errors: [] });
      return;
    }
    const proxies = await deps.store.updateProxies((current) => {
      const list = [...new Map([...current.list, ...added.proxies].map((proxy) => [proxy.id, proxy])).values()];
      if (list.length > MOST_PROXIES) throw new GrowthError(409, `The list holds at most ${MOST_PROXIES} proxies.`);
      return { ...current, list };
    });
    dropUnused(proxies);
    res.json(proxyOverview(proxies));
  }));

  router.put('/proxies', growthHandler(deps, async (req, res) => {
    const { success, data } = updateProxiesSchema.safeParse(req.body);
    const lines = success ? data.direct?.filter((host) => host.trim()) : undefined;
    const direct = lines?.map(readDirectHost);
    if (!success || direct?.includes(undefined)) {
      res.status(400).json({ error: `Write at most ${MOST_PROXIES} host names, such as intranet.example.` });
      return;
    }
    const proxies = await deps.store.updateProxies((current) => {
      if (data.enabled && current.list.length === 0) throw new GrowthError(409, 'Add a proxy first.');
      return {
        ...current,
        enabled: data.enabled ?? current.enabled,
        direct: direct ? [...new Set(direct as string[])] : current.direct,
      };
    });
    dropUnused(proxies);
    res.json(proxyOverview(proxies));
  }));

  router.delete('/proxies/:id', growthHandler(deps, async (req, res) => {
    const proxies = await deps.store.updateProxies((current) => {
      const list = current.list.filter(({ id }) => id !== req.params.id);
      if (list.length === current.list.length) throw new GrowthError(404, 'This proxy is no longer in the list.');
      if (current.enabled && list.length === 0) throw new GrowthError(409, 'Switch proxies off first.');
      return { ...current, list };
    });
    dropUnused(proxies);
    res.json(proxyOverview(proxies));
  }));

  router.post('/proxies/test', growthHandler(deps, async (req, res) => {
    const { success, data } = testProxiesSchema.safeParse(req.body);
    const target = await resolveSafeUrl(success ? data.url : '', { allowLocalhost: true }).catch((err: unknown) => {
      if (success && err instanceof UnsafeUrlError) throw err;
      return undefined;
    });
    const results = target ? await testProxies(target) : [];
    if (results.length === 0) {
      const error = target?.isLoopback
        ? 'Addresses on this computer are opened directly.'
        : target
          ? 'Add a proxy first.'
          : 'This address was not found.';
      res.status(400).json({ error });
      return;
    }
    res.json({ results, overview: proxyOverview((await deps.store.getSettings()).proxies) });
  }));

  router.get('/runtime/status', (_req: Request, res: Response) => {
    res.json({
      ...getHeadlessEnvironmentStatus(),
      security: deps.security ?? {
        authRequired: deps.authEnabled ?? false,
        corsPolicy: 'loopback',
        hostGuardEnabled: true,
      },
    });
  });

  router.get('/lab/state', (_req: Request, res: Response) => {
    res.json(deps.driftLab.getLabState());
  });

  router.post('/lab/state', (req: Request, res: Response) => {
    const parsed = setLabStateBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid lab state payload', details: parsed.error.flatten() });
      return;
    }
    const state = deps.driftLab.setLabVersion(parsed.data.site, parsed.data.version);
    res.json({
      site: parsed.data.site,
      version: parsed.data.version,
      state,
      all: deps.driftLab.getLabState(),
    });
  });

  router.get('/lab/preview/:site/:version', (req: Request, res: Response) => {
    const siteParsed = labSiteSchema.safeParse(req.params.site);
    if (!siteParsed.success) {
      res.status(404).json({ error: `Unknown Drift Lab site "${req.params.site}". Use "shop", "jobs", or "spa".` });
      return;
    }
    const versionParsed = labVersionSchema.safeParse(req.params.version);
    if (!versionParsed.success) {
      res.status(400).json({ error: `Invalid version "${req.params.version}". Use v1, v2, v3, or v4.` });
      return;
    }
    const html = deps.driftLab.getLabRawHtml(siteParsed.data as LabSite, versionParsed.data);
    res.type('html').send(html);
  });

  router.get('/watchdog/status', asyncHandler(async (_req: Request, res: Response) => {
    const status = await deps.watchdog.getWatchdogStatus();
    res.json(status);
  }));

  router.post('/watchdog/run', asyncHandler(async (req: Request, res: Response) => {
    const slug = req.body && typeof req.body.slug === 'string' ? req.body.slug : undefined;
    const results = await deps.watchdog.runCheckNow(slug, { full: true });
    res.json({ results });
  }));

  return router;
}

export function createV1RestRouter(deps: ApiRouterDeps): Router {
  const router = Router();
  router.get('/:slug/:toolName', handleMethodNotAllowedInvoke);
  router.post(
    '/:slug/:toolName',
    asyncHandler((req: Request, res: Response) =>
      handleToolInvocation(req, res, deps, { fromV1Alias: true }),
    ),
  );
  return router;
}
