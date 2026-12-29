import crypto from 'node:crypto';
import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import type {
  CapturedApiEndpoint,
  ExecutionResult,
  HealEvent,
  LabSite,
  SiteBlueprint,
  ToolSpec,
} from '../../shared/types.js';
import {
  codeModeExecuteRequestSchema,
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
import { getHeadlessEnvironmentStatus, UnsafeUrlError } from '../discovery/fetcher.js';
import {
  capturePickerSnapshot,
  previewPickerSelector,
} from '../discovery/visualPicker.js';
import { buildPortableExportBundle } from '../export/portableExporter.js';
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
import type { SecurityStatus } from '../middleware/security.js';
import { generateOpenApiSpec } from '../openapi/generator.js';
import type { BlueprintStore } from '../store/blueprintStore.js';
import type { PlaywrightStorageState, SessionVault } from '../store/sessionVault.js';
import type { WatchdogScheduler } from '../watchdog/scheduler.js';
import { sendDriftWebhook } from '../watchdog/webhookNotifier.js';

export type DiscoverSiteFn = (options: DiscoverSiteOptions) => Promise<SiteBlueprint>;

export interface ApiRouterDeps {
  store: BlueprintStore;
  discoverSiteFn: DiscoverSiteFn;
  executeToolFn: McpToolExecutor;
  driftLab: DriftLabController;
  watchdog: WatchdogScheduler;
  notificationHub?: McpNotificationHub;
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
});

const patchSiteSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  description: z.string().max(1000).optional(),
  allowLocalhost: z.boolean().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  requiresAuth: z.boolean().optional(),
  mcpCodeMode: z.boolean().optional(),
  status: z.enum(['healthy', 'healed', 'degraded', 'broken', 'discovering']).optional(),
});

const invokeBodySchema = z.object({
  params: z.record(z.string(), z.unknown()).optional(),
  autoHeal: z.boolean().optional(),
  skipHealing: z.boolean().optional(),
  dryRun: z.boolean().optional(),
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

const promoteApiBodySchema = z.object({
  apiUrl: z.string().url(),
  toolName: z.string().min(1).max(120).optional(),
});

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

function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<void> | void,
): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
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

  const tool = site.tools.find((t) => t.name === toolName);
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
  let allowLocalhostOverride: boolean | undefined;

  if (options.fromV1Alias) {
    params = (
      req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {}
    ) as Record<string, unknown>;
  } else {
    const parsed = invokeBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ ok: false, error: 'Invalid invocation payload', details: parsed.error.flatten() });
      return;
    }
    params = parsed.data.params ?? {};
    dryRun = parsed.data.dryRun === true;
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
    const result: ExecutionResult = await deps.executeToolFn(site, tool.name, params, {
      autoHeal,
      dryRun,
      allowLocalhost: effectiveAllowLocalhost,
    });

    if (result.healed) {
      await deps.notificationHub?.notifySiteUpdated(site.slug);
    }

    const statusCode = result.ok
      ? 200
      : result.errorKind === 'invalid_input'
        ? 400
        : result.errorKind === 'not_found'
          ? 404
          : result.errorKind === 'auth_expired'
            ? 401
            : 502;

    res.status(statusCode).json(result);
  } catch (err) {
    if (err instanceof UnsafeUrlError) {
      res.status(403).json({ ok: false, error: err.message, errorKind: 'invalid_input' });
      return;
    }
    res.status(502).json({
      ok: false,
      siteId: site.id,
      toolName: tool.name,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export function createApiRouter(deps: ApiRouterDeps): Router {
  const router = Router();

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
        timeoutMs: settings.defaultTimeoutMs,
        maxRetries: settings.maxRetries,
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
      await deps.notificationHub?.notifySiteUpdated(saved.slug);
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
    const updated: SiteBlueprint = {
      ...site,
      ...parsed.data,
      version: site.version + 1,
      updatedAt: new Date().toISOString(),
    };
    const saved = await deps.store.saveSite(updated, {
      reason: 'Site metadata updated',
      source: 'manual',
    });
    await deps.notificationHub?.notifySiteUpdated(saved.slug);
    res.json({ site: saved });
  }));

  router.delete('/sites/:slug', asyncHandler(async (req: Request, res: Response) => {
    const deleted = await deps.store.deleteSite(req.params.slug);
    if (!deleted) {
      res.status(404).json({ error: `Site "${req.params.slug}" not found.` });
      return;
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

    const nextTools = [...site.tools];
    const existingIdx = nextTools.findIndex((t) => t.name === tool.name || t.id === tool.id);
    if (existingIdx >= 0) {
      nextTools[existingIdx] = tool;
    } else {
      nextTools.push(tool);
    }

    const updated: SiteBlueprint = {
      ...site,
      tools: nextTools,
      version: site.version + 1,
      updatedAt: new Date().toISOString(),
    };
    const saved = await deps.store.saveSite(updated, {
      reason:
        reason ??
        (existingIdx >= 0 ? `Updated tool "${tool.name}"` : `Added custom tool "${tool.name}"`),
      source: 'manual',
    });
    await deps.notificationHub?.notifySiteUpdated(saved.slug);
    res.status(existingIdx >= 0 ? 200 : 201).json({ site: saved, tool });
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
    const { apiUrl, toolName } = parsed.data;
    const existingApi = (site.capturedApis ?? []).find((entry) => entry.url === apiUrl);
    const targetApi: CapturedApiEndpoint = existingApi ?? {
      url: apiUrl,
      method: 'GET',
      statusCode: 200,
      contentType: 'application/json',
    };

    const allowLocalhost =
      site.allowLocalhost ??
      (isLocalLabTarget(apiUrl) ? true : settings.allowLocalhost);

    try {
      const { tool, updatedApi } = await promoteCapturedApiToTool(targetApi, {
        headers: site.headers,
        allowLocalhost,
        timeoutMs: settings.defaultTimeoutMs,
        existingToolNames: site.tools.map((t) => t.name),
        toolName,
      });

      const nextCapturedApis = [...(site.capturedApis ?? [])];
      const existingApiIdx = nextCapturedApis.findIndex((entry) => entry.url === apiUrl);
      if (existingApiIdx >= 0) {
        nextCapturedApis[existingApiIdx] = updatedApi;
      } else {
        nextCapturedApis.push(updatedApi);
      }

      const nextTools = [...site.tools];
      const existingToolIdx = nextTools.findIndex((t) => t.name === tool.name || t.id === tool.id);
      if (existingToolIdx >= 0) {
        nextTools[existingToolIdx] = tool;
      } else {
        nextTools.push(tool);
      }

      const updated: SiteBlueprint = {
        ...site,
        tools: nextTools,
        capturedApis: nextCapturedApis,
        version: site.version + 1,
        updatedAt: new Date().toISOString(),
      };

      const saved = await deps.store.saveSite(updated, {
        reason: `Promoted captured JSON API "${apiUrl}" to tool "${tool.name}"`,
        source: 'manual',
      });
      await deps.notificationHub?.notifySiteUpdated(saved.slug);
      res.status(201).json({ site: saved, tool, promotedApi: updatedApi });
    } catch (err) {
      if (err instanceof UnsafeUrlError) {
        res.status(403).json({ error: err.message });
        return;
      }
      if (err instanceof ApiPromotionError) {
        res.status(422).json({
          error: err.message,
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
    const nextTools = site.tools.filter((t) => t.name !== toolName);
    if (nextTools.length === site.tools.length) {
      res.status(404).json({ error: `Tool "${toolName}" not found on site "${site.slug}".` });
      return;
    }
    const updated: SiteBlueprint = {
      ...site,
      tools: nextTools,
      version: site.version + 1,
      updatedAt: new Date().toISOString(),
    };
    const saved = await deps.store.saveSite(updated, {
      reason: `Deleted tool "${toolName}"`,
      source: 'manual',
    });
    await deps.notificationHub?.notifySiteUpdated(saved.slug);
    res.json({ ok: true, deleted: toolName, site: saved });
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
    const result = await deps.watchdog.checkSite(site);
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
    await deps.notificationHub?.notifySiteUpdated(result.blueprint.slug);
    res.json({ site: result.blueprint, revision: result.revision });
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
    res.json({ ok: true, deleted });
  }));

  router.get('/sites/:slug/openapi.json', asyncHandler(async (req: Request, res: Response) => {
    const site = await deps.store.getSite(req.params.slug);
    if (!site) {
      res.status(404).json({ error: `Site "${req.params.slug}" not found.` });
      return;
    }
    const baseUrl = resolveBaseUrl(req, deps.baseUrl);
    res.json(generateOpenApiSpec(site, baseUrl));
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
      executeToolFn: deps.executeToolFn,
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
      outcome === 'healed' || outcome === 'failed' || outcome === 'transient_error'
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
        message: 'web2mcp drift webhook test ping',
      },
      {
        allowLocalhost: deps.webhookAllowLocalhost,
        fetchImpl: deps.webhookFetchImpl,
      },
    );
    res.json(testResult);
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
    const results = await deps.watchdog.runCheckNow(slug);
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
