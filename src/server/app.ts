import fs from 'node:fs';
import path from 'node:path';
import cors from 'cors';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import type { LabSiteState, LabVersion } from '../shared/types.js';
import { discoverSite } from './discovery/discoverSite.js';
import { executeTool } from './healing/healingEngine.js';
import {
  createDriftLabController,
  type DriftLabController,
  type LabSite,
} from './lab/driftLabRouter.js';
import { createMcpHttpRouter } from './mcp/httpTransport.js';
import type { McpToolExecutor } from './mcp/mcpServerFactory.js';
import {
  createApiRouter,
  createV1RestRouter,
  type DiscoverSiteFn,
} from './routes/apiRouter.js';
import { createBlueprintStore, type BlueprintStore } from './store/blueprintStore.js';
import {
  createWatchdogScheduler,
  type WatchdogScheduler,
} from './watchdog/scheduler.js';

export interface CreateAppOptions {
  store?: BlueprintStore;
  labState?: Partial<Record<LabSite, LabVersion>>;
  startWatchdog?: boolean;
  baseUrl?: string;
  allowLocalhost?: boolean;
  discoverSiteFn?: DiscoverSiteFn;
  executeToolFn?: McpToolExecutor;
  webDistDir?: string;
}

export interface Web2McpApp {
  app: Express;
  store: BlueprintStore;
  watchdog: WatchdogScheduler;
  driftLab: DriftLabController;
  getLabState(): Record<LabSite, LabSiteState>;
  setLabVersion(site: LabSite, version: LabVersion): LabSiteState;
}

export function createDefaultToolExecutor(
  store: BlueprintStore,
  defaultAllowLocalhost?: boolean,
): McpToolExecutor {
  return (site, toolName, params, opts) =>
    executeTool({
      blueprint: site,
      toolName,
      params,
      store,
      autoHeal: opts?.autoHeal ?? true,
      allowLocalhost: opts?.allowLocalhost ?? site.allowLocalhost ?? defaultAllowLocalhost,
    });
}

export function createApp(options: CreateAppOptions = {}): Web2McpApp {
  const store = options.store ?? createBlueprintStore();
  const discoverSiteFn = options.discoverSiteFn ?? discoverSite;
  const executeToolFn =
    options.executeToolFn ?? createDefaultToolExecutor(store, options.allowLocalhost);

  const driftLab = createDriftLabController({
    baseUrl: options.baseUrl,
    initialVersions: options.labState,
  });

  const watchdog = createWatchdogScheduler({
    store,
    executeToolFn,
    allowLocalhost: options.allowLocalhost,
  });

  if (options.startWatchdog) {
    void watchdog.start();
  }

  const app = express();
  app.disable('x-powered-by');
  app.use(cors());
  app.use(express.json({ limit: '2mb' }));

  // Health endpoint
  app.get('/health', (_req: Request, res: Response) => {
    res.json({
      ok: true,
      status: 'ok',
      service: 'web2mcp',
      version: '0.1.0',
      timestamp: new Date().toISOString(),
    });
  });

  // Built-in mutating Drift Lab sites (/lab/shop, /lab/jobs)
  app.use('/lab', driftLab.router);

  const apiDeps = {
    store,
    discoverSiteFn,
    executeToolFn,
    driftLab,
    watchdog,
    baseUrl: options.baseUrl,
  };

  // Clean REST API alias (/api/v1/:slug/:toolName) — mount before /api so it matches cleanly
  app.use('/api/v1', createV1RestRouter(apiDeps));

  // Studio & management REST API (/api/*)
  app.use('/api', createApiRouter(apiDeps));

  // Streamable HTTP MCP transport (/mcp/:slug)
  app.use(
    '/mcp',
    createMcpHttpRouter({
      store,
      executeToolFn,
      allowLocalhost: options.allowLocalhost,
    }),
  );

  // Serve built Studio Web UI if present
  const webDistDir = options.webDistDir ?? path.resolve(process.cwd(), 'dist', 'web');
  const indexHtmlPath = path.join(webDistDir, 'index.html');
  if (fs.existsSync(indexHtmlPath)) {
    app.use(express.static(webDistDir));
    app.get('*', (req: Request, res: Response, next: NextFunction) => {
      if (
        req.path.startsWith('/api') ||
        req.path.startsWith('/mcp') ||
        req.path.startsWith('/lab') ||
        req.path === '/health'
      ) {
        next();
        return;
      }
      res.sendFile(indexHtmlPath);
    });
  }

  // Fallback JSON 404 for unknown API/MCP routes
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.path.startsWith('/api') || req.path.startsWith('/mcp')) {
      res.status(404).json({ error: `Route not found: ${req.method} ${req.path}` });
      return;
    }
    next();
  });

  // Global error handler (including malformed JSON body errors)
  app.use((err: Error & { status?: number; type?: string }, _req: Request, res: Response, _next: NextFunction) => {
    const status = err.status && err.status >= 400 && err.status < 600 ? err.status : 500;
    res.status(status).json({
      error: status === 400 && err.type === 'entity.parse.failed'
        ? 'Malformed JSON request body'
        : err.message || 'Internal server error',
    });
  });

  return {
    app,
    store,
    watchdog,
    driftLab,
    getLabState: () => driftLab.getLabState(),
    setLabVersion: (site, version) => driftLab.setLabVersion(site, version),
  };
}
