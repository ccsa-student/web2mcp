import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { executeTool } from '../healing/healingEngine.js';
import { createBlueprintStore, type BlueprintStore } from '../store/blueprintStore.js';
import { createSiteMcpServer, type McpToolExecutor } from './mcpServerFactory.js';

export function createStdioToolExecutor(store: BlueprintStore): McpToolExecutor {
  return (site, toolName, params, opts) =>
    executeTool({
      blueprint: site,
      toolName,
      params,
      store,
      autoHeal: opts?.autoHeal ?? true,
      allowLocalhost: opts?.allowLocalhost ?? site.allowLocalhost,
    });
}

/**
 * Starts a stdio MCP server for the given site slug.
 * IMPORTANT: Never write logs to stdout; stdout carries MCP JSON-RPC frames only.
 */
export async function runStdioMcp(
  slug: string,
  store: BlueprintStore = createBlueprintStore(),
): Promise<void> {
  const blueprint = await store.getSite(slug);
  if (!blueprint) {
    throw new Error(`Site "${slug}" not found in store (${store.dataDir}).`);
  }

  const server = createSiteMcpServer(blueprint, {
    store,
    executeToolFn: createStdioToolExecutor(store),
    allowLocalhost: blueprint.allowLocalhost,
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`[web2mcp] stdio MCP server ready for "${blueprint.slug}" (${blueprint.tools.length} tool(s))`);

  const shutdown = () => {
    void transport.close().finally(() => {
      void server.close().finally(() => process.exit(0));
    });
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}
