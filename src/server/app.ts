import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { REQUEST_LIMITS } from '../shared/requests.js';
import type { ActionRequest, LabSite, LabSiteState, LabVersion } from '../shared/types.js';
import { discoverSite } from './discovery/discoverSite.js';
import {
  closeHeadlessBrowser,
  getHeadlessEnvironmentStatus,
} from './discovery/fetcher.js';
import { createSessionRecorder, type SessionRecorder } from './discovery/sessionRecorder.js';
import type { openVisibleBrowser } from './discovery/visibleBrowser.js';
import { createSiteGrower, type SiteGrower } from './growth/siteGrower.js';
import { executeTool } from './healing/healingEngine.js';
import {
  createDriftLabController,
  type DriftLabController,
} from './lab/driftLabRouter.js';
import { createMcpHttpRouter } from './mcp/httpTransport.js';
import {
  createMcpNotificationHub,
  type McpNotificationHub,
  type McpToolExecutor,
} from './mcp/mcpServerFactory.js';
import { useProxies, withExits } from './proxy/proxyPool.js';
import {
  createSecurityBundle,
  type SecurityMiddlewareOptions,
} from './middleware/security.js';
import { createRequestDesk, type RequestDesk } from './requests/requestDesk.js';
import { createRequestRouter } from './requests/requestRouter.js';
import {
  createApiRouter,
  createV1RestRouter,
  type DiscoverSiteFn,
} from './routes/apiRouter.js';
import {
  createStudioEventBus,
  type StudioEventBus,
} from './routes/eventBus.js';
import { createBlueprintStore, type BlueprintStore } from './store/blueprintStore.js';
import { createSessionVault, type SessionVault } from './store/sessionVault.js';
import {
  createWatchdogScheduler,
  type WatchdogScheduler,
} from './watchdog/scheduler.js';

export interface CreateAppOptions {
  store?: BlueprintStore;
  sessionVault?: SessionVault;
  notificationHub?: McpNotificationHub;
  eventBus?: StudioEventBus;
  labState?: Partial<Record<LabSite, LabVersion>>;
  startWatchdog?: boolean;
  baseUrl?: string;
  allowLocalhost?: boolean;
  webhookAllowLocalhost?: boolean;
  webhookFetchImpl?: typeof fetch;
  apiToken?: string;
  allowedOrigins?: string[];
  allowedHosts?: string[];
  bindHost?: string;
  hostGuardEnabled?: boolean;
  discoverSiteFn?: DiscoverSiteFn;
  executeToolFn?: McpToolExecutor;
  webDistDir?: string;
  openBrowser?: typeof openVisibleBrowser;
  recordingLimits?: { maxMs?: number; loginWaitMs?: number };
  onRequestWaiting?: (request: ActionRequest) => void;
}

export interface UnlatchApp {
  app: Express;
  store: BlueprintStore;
  sessionVault: SessionVault;
  notificationHub: McpNotificationHub;
  eventBus: StudioEventBus;
  watchdog: WatchdogScheduler;
  driftLab: DriftLabController;
  grower: SiteGrower;
  recorder: SessionRecorder;
  requests: RequestDesk;
  getLabState(): Record<LabSite, LabSiteState>;
  setLabVersion(site: LabSite, version: LabVersion): LabSiteState;
  close(): Promise<void>;
}

export function createDefaultToolExecutor(
  store: BlueprintStore,
  defaultAllowLocalhost?: boolean,
  sessionVault?: SessionVault,
): McpToolExecutor {
  const effectiveVault = sessionVault ?? createSessionVault(store.dataDir);
  return async (site, toolName, params, opts) => {
    const isDryRun = opts?.dryRun === true;
    const settings = await store.getSettings();
    return withExits(() =>
      executeTool({
        blueprint: site,
        toolName,
        params,
        store,
        sessionVault: effectiveVault,
        autoHeal: opts?.autoHeal ?? true,
        dryRun: isDryRun,
        disableLlm: opts?.disableLlm,
        skipCache: opts?.skipCache,
        acceptChange: opts?.acceptChange,
        testSearch: opts?.testSearch,
        allowLocalhost: opts?.allowLocalhost ?? site.allowLocalhost ?? defaultAllowLocalhost,
        llmConfig: opts?.disableLlm ? undefined : settings.llm,
        fetchOptions: {
          timeoutMs: Math.max(settings.defaultTimeoutMs, opts?.approval ? REQUEST_LIMITS.answerMs : 0),
          maxRetries: settings.maxRetries,
          checkUrl: opts?.checkUrl,
        },
        approval: opts?.approval,
      }),
    );
  };
}

export function resolveDefaultWebDistDir(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(currentDir, '..', 'web'),
    path.resolve(currentDir, '..', '..', 'dist', 'web'),
    path.resolve(process.cwd(), 'dist', 'web'),
  ];
  for (const candidate of candidates) {
    const parentName = path.basename(path.dirname(candidate));
    if (parentName !== 'src' && fs.existsSync(path.join(candidate, 'index.html'))) {
      return candidate;
    }
  }
  return candidates[1];
}

export function createApp(options: CreateAppOptions = {}): UnlatchApp {
  const store =
    options.store ?? createBlueprintStore(process.env.UNLATCH_DATA_DIR?.trim() || undefined);
  const sessionVault = options.sessionVault ?? createSessionVault(store.dataDir);
  const stopProxies = useProxies({
    store,
    labOrigin: options.baseUrl && new URL(options.baseUrl).origin,
  });
  const notificationHub = options.notificationHub ?? createMcpNotificationHub();
  const eventBus = options.eventBus ?? createStudioEventBus();
  const discoverSiteFn = options.discoverSiteFn ?? discoverSite;
  const executeToolFn =
    options.executeToolFn ??
    createDefaultToolExecutor(store, options.allowLocalhost, sessionVault);

  const driftLab = createDriftLabController({
    baseUrl: options.baseUrl,
    initialVersions: options.labState,
  });

  const watchdog = createWatchdogScheduler({
    store,
    executeToolFn,
    allowLocalhost: options.allowLocalhost,
    notificationHub,
    eventBus,
    webhookAllowLocalhost: options.webhookAllowLocalhost,
    webhookFetchImpl: options.webhookFetchImpl,
  });

  const grower = createSiteGrower({
    store,
    discoverSiteFn,
    executeToolFn,
    sessionVault,
    notificationHub,
    eventBus,
    allowLocalhost: options.allowLocalhost,
  });

  const recorder = createSessionRecorder({
    store,
    sessionVault,
    allowLocalhost: options.allowLocalhost,
    openBrowser: options.openBrowser,
    ...options.recordingLimits,
  });

  const requests = createRequestDesk({ store, executeToolFn });
  const stopWatchingRequests = requests.watch((request) => {
    const { id, state, siteId, siteSlug, siteName, toolName } = request;
    const isWaiting = state === 'waiting';
    eventBus.emit({
      id: crypto.randomUUID(),
      type: isWaiting ? 'request_waiting' : 'request_updated',
      siteSlug,
      siteId,
      toolName,
      timestamp: new Date().toISOString(),
      summary: `Request ${id} for "${toolName}" on ${siteName}: ${state.replace('_', ' ')}`,
      data: { requestId: id, state },
    });
    if (isWaiting) options.onRequestWaiting?.(request);
  });

  if (options.startWatchdog) {
    void watchdog.start();
  }

  const securityOptions: SecurityMiddlewareOptions = {
    apiToken: options.apiToken,
    allowedOrigins: options.allowedOrigins,
    allowedHosts: options.allowedHosts,
    bindHost: options.bindHost,
    hostGuardEnabled: options.hostGuardEnabled,
  };
  const security = createSecurityBundle(securityOptions);

  const app = express();
  app.disable('x-powered-by');
  app.use(security.middleware);
  app.use(express.json({ limit: '2mb' }));

  app.get('/health', (_req: Request, res: Response) => {
    res.json({
      ok: true,
      status: 'ok',
      service: 'unlatch',
      version: '0.1.0',
      timestamp: new Date().toISOString(),
      headless: getHeadlessEnvironmentStatus(),
      authRequired: security.status.authRequired,
      security: security.status,
    });
  });

  app.use('/lab', driftLab.router);

  const apiDeps = {
    store,
    discoverSiteFn,
    executeToolFn,
    driftLab,
    watchdog,
    grower,
    recorder,
    requests,
    notificationHub,
    eventBus,
    sessionVault,
    webhookAllowLocalhost: options.webhookAllowLocalhost,
    webhookFetchImpl: options.webhookFetchImpl,
    baseUrl: options.baseUrl,
    security: security.status,
    authEnabled: security.authEnabled,
  };

  app.use('/api/v1', security.authMiddleware, createV1RestRouter(apiDeps));
  app.use('/api/requests', security.authMiddleware, createRequestRouter(requests));
  app.use('/api', security.authMiddleware, createApiRouter(apiDeps));

  app.use(
    '/mcp',
    security.authMiddleware,
    createMcpHttpRouter({
      store,
      executeToolFn,
      allowLocalhost: options.allowLocalhost,
      notificationHub,
      grower,
      requests,
    }),
  );

  const webDistDir = options.webDistDir ?? resolveDefaultWebDistDir();
  const indexHtmlPath = path.join(webDistDir, 'index.html');
  if (fs.existsSync(indexHtmlPath)) {
    app.use(express.static(webDistDir));
    app.get('*', (req: Request, res: Response, next: NextFunction) => {
      const lowerPath = req.path.toLowerCase();
      if (
        lowerPath.startsWith('/api') ||
        lowerPath.startsWith('/mcp') ||
        lowerPath.startsWith('/lab') ||
        lowerPath === '/health'
      ) {
        next();
        return;
      }
      res.sendFile(indexHtmlPath);
    });
  }

  app.use((req: Request, res: Response, next: NextFunction) => {
    const lowerPath = req.path.toLowerCase();
    if (lowerPath.startsWith('/api') || lowerPath.startsWith('/mcp')) {
      res.status(404).json({ error: `Route not found: ${req.method} ${req.path}` });
      return;
    }
    next();
  });

  app.use((err: Error & { statusCode?: number; type?: string }, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    const { statusCode = 500 } = err;
    const status = statusCode >= 400 && statusCode < 600 ? statusCode : 500;
    res.status(status).json({
      error: status === 400 && err.type === 'entity.parse.failed'
        ? 'Malformed JSON request body'
        : err.message || 'Internal server error',
    });
  });

  return {
    app,
    store,
    sessionVault,
    notificationHub,
    eventBus,
    watchdog,
    driftLab,
    grower,
    recorder,
    requests,
    getLabState: () => driftLab.getLabState(),
    setLabVersion: (site, version) => driftLab.setLabVersion(site, version),
    close: async () => {
      watchdog.stop();
      stopWatchingRequests();
      await requests.idle();
      await recorder.close();
      eventBus.closeAll();
      await closeHeadlessBrowser();
      stopProxies();
    },
  };
}
