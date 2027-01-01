import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { SiteGrower } from '../growth/siteGrower.js';
import type { RequestDesk } from '../requests/requestDesk.js';
import type { BlueprintStore } from '../store/blueprintStore.js';
import {
  createSiteMcpServer,
  type McpNotificationHub,
  type McpToolExecutor,
} from './mcpServerFactory.js';

export interface McpHttpRouterOptions {
  store: BlueprintStore;
  executeToolFn: McpToolExecutor;
  allowLocalhost?: boolean;
  notificationHub?: McpNotificationHub;
  grower?: SiteGrower;
  requests?: RequestDesk;
}

function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<void> | void,
): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

export function createMcpHttpRouter(options: McpHttpRouterOptions): Router {
  const router = Router();

  router.all('/:slug', asyncHandler(async (req: Request, res: Response) => {
    const slug = req.params.slug;
    const blueprint = await options.store.getSite(slug);
    if (!blueprint) {
      res.status(404).json({
        jsonrpc: '2.0',
        error: {
          code: -32001,
          message: `MCP site "${slug}" not found.`,
        },
        id: null,
      });
      return;
    }

    if (req.method === 'DELETE') {
      res.status(200).json({ ok: true, message: 'Stateless MCP endpoint; no session to close.' });
      return;
    }

    if (req.method !== 'POST' && req.method !== 'GET') {
      res.status(405).json({
        jsonrpc: '2.0',
        error: {
          code: -32000,
          message: `Method ${req.method} not allowed.`,
        },
        id: null,
      });
      return;
    }

    const modeParam =
      typeof req.query.mode === 'string' ? req.query.mode.toLowerCase() : undefined;
    const codeModeOverride =
      modeParam === 'code' ? true : modeParam === 'standard' ? false : undefined;

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    const server = createSiteMcpServer(blueprint, {
      store: options.store,
      executeToolFn: options.executeToolFn,
      grower: options.grower,
      requests: options.requests,
      allowLocalhost: options.allowLocalhost ?? blueprint.allowLocalhost,
      ...(codeModeOverride !== undefined ? { codeMode: codeModeOverride } : {}),
    });
    options.notificationHub?.register(blueprint.slug, server);

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      options.notificationHub?.unregister(blueprint.slug, server);
      void transport.close().catch(() => undefined);
      void server.close().catch(() => undefined);
    };

    res.on('close', cleanup);

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.method === 'POST' ? req.body : undefined);
    } catch (err) {
      cleanup();
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: {
            code: -32603,
            message: err instanceof Error ? err.message : 'Internal MCP server error',
          },
          id: null,
        });
      }
    }
  }));

  return router;
}
