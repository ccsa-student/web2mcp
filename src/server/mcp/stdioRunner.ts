import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { REQUEST_LIMITS } from '../../shared/requests.js';
import { liveTools } from '../../shared/siteTree.js';
import { discoverSite } from '../discovery/discoverSite.js';
import { createSiteGrower } from '../growth/siteGrower.js';
import { executeTool } from '../healing/healingEngine.js';
import { withExits } from '../proxy/proxyPool.js';
import { createRequestDesk } from '../requests/requestDesk.js';
import { createBlueprintStore, type BlueprintStore } from '../store/blueprintStore.js';
import { createSessionVault, type SessionVault } from '../store/sessionVault.js';
import {
  createSiteMcpServer,
  syncSiteTools,
  type McpNotificationHub,
  type McpServerFactoryOptions,
  type McpToolExecutor,
} from './mcpServerFactory.js';

const SYNC_INTERVAL_MS = 15_000;

export interface RunStdioMcpOptions {
  notificationHub?: McpNotificationHub;
  sessionVault?: SessionVault;
  codeMode?: boolean;
  syncIntervalMs?: number;
}

function isSessionVault(
  value: SessionVault | RunStdioMcpOptions | undefined,
): value is SessionVault {
  return Boolean(value && typeof value === 'object' && 'loadSession' in value);
}

export function createStdioToolExecutor(
  store: BlueprintStore,
  sessionVault?: SessionVault,
): McpToolExecutor {
  const effectiveVault = sessionVault ?? createSessionVault(store.dataDir);
  return async (site, toolName, params, opts) => {
    const settings = await store.getSettings();
    return withExits(() =>
      executeTool({
        blueprint: site,
        toolName,
        params,
        store,
        sessionVault: effectiveVault,
        autoHeal: opts?.autoHeal ?? true,
        dryRun: opts?.dryRun,
        allowLocalhost: opts?.allowLocalhost ?? site.allowLocalhost,
        llmConfig: settings.llm,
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

export async function runStdioMcp(
  slug: string,
  store: BlueprintStore = createBlueprintStore(),
  sessionVaultOrOptions?: SessionVault | RunStdioMcpOptions,
  options?: { notificationHub?: McpNotificationHub; codeMode?: boolean },
): Promise<void> {
  const vault =
    (isSessionVault(sessionVaultOrOptions)
      ? sessionVaultOrOptions
      : sessionVaultOrOptions?.sessionVault) ?? createSessionVault(store.dataDir);
  const notificationHub =
    options?.notificationHub ??
    (isSessionVault(sessionVaultOrOptions) ? undefined : sessionVaultOrOptions?.notificationHub);
  const codeMode =
    options?.codeMode ??
    (isSessionVault(sessionVaultOrOptions) ? undefined : sessionVaultOrOptions?.codeMode);
  const syncIntervalMs =
    (isSessionVault(sessionVaultOrOptions) ? undefined : sessionVaultOrOptions?.syncIntervalMs) ??
    SYNC_INTERVAL_MS;

  const blueprint = await store.getSite(slug);
  if (!blueprint) {
    throw new Error(`Site "${slug}" not found in store (${store.dataDir}).`);
  }

  const executeToolFn = createStdioToolExecutor(store, vault);
  const requests = createRequestDesk({ store, executeToolFn });
  const serverOptions: McpServerFactoryOptions = {
    store,
    executeToolFn,
    allowLocalhost: blueprint.allowLocalhost,
    grower: createSiteGrower({
      store,
      discoverSiteFn: discoverSite,
      executeToolFn,
      sessionVault: vault,
      notificationHub,
    }),
    requests,
    local: true,
    ...(codeMode !== undefined ? { codeMode } : {}),
  };
  const server = createSiteMcpServer(blueprint, serverOptions);
  notificationHub?.register(blueprint.slug, server);

  process.stdout.on('error', () => {});
  const transport = new StdioServerTransport();
  await server.connect(transport);
  const effectiveCodeMode = codeMode ?? Boolean(blueprint.mcpCodeMode);
  console.error(
    `[unlatch] stdio MCP server ready for "${blueprint.slug}" (${effectiveCodeMode ? 'code mode: describe_tools + execute_code' : `${liveTools(blueprint).length} tool(s)`})`,
  );

  const syncTools = async () => {
    try {
      const site = await store.getSite(blueprint.slug);
      if (site) syncSiteTools(server, site, serverOptions);
    } catch (err) {
      console.error(`[unlatch] could not reload "${blueprint.slug}":`, err);
    }
  };
  const syncTimer = setInterval(() => void syncTools(), syncIntervalMs).unref();

  const shutdown = () => {
    clearInterval(syncTimer);
    notificationHub?.unregister(blueprint.slug, server);
    void transport.close().finally(() => {
      void server
        .close()
        .finally(() => requests.idle())
        .finally(() => process.exit(0));
    });
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}
