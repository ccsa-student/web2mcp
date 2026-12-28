import { Router, type Request, type Response } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { BlueprintStore } from '../store/blueprintStore.js';
import { createSiteMcpServer, type McpToolExecutor } from './mcpServerFactory.js';

export interface McpHttpRouterOptions {
  store: BlueprintStore;
  executeToolFn: McpToolExecutor;
  allowLocalhost?: boolean;
}

/**
 * Mounts stateless Streamable HTTP MCP endpoints at `/mcp/:slug`.
 *
 * Stateless per-request transports avoid session leaks, automatically pick up
 * newly healed blueprint revisions on every call, and work cleanly with both
 * simple curl/HTTP clients and full MCP SDK clients.
 */
export function createMcpHttpRouter(options: McpHttpRouterOptions): Router {
  const router = Router();

  router.all('/:slug', async (req: Request, res: Response) => {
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
      // Stateless transport holds no persistent session state to tear down.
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

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    const server = createSiteMcpServer(blueprint, {
      store: options.store,
      executeToolFn: options.executeToolFn,
      allowLocalhost: options.allowLocalhost ?? blueprint.allowLocalhost,
    });

    const cleanup = () => {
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
  });

  return router;
}
