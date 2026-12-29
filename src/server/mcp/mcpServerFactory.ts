import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z, type ZodTypeAny } from 'zod';
import type {
  ExecutionResult,
  SiteBlueprint,
  ToolParam,
  ToolSpec,
} from '../../shared/types.js';
import type { BlueprintStore } from '../store/blueprintStore.js';

export type McpToolExecutor = (
  site: SiteBlueprint,
  toolName: string,
  params: Record<string, unknown>,
  options?: { autoHeal?: boolean; allowLocalhost?: boolean; dryRun?: boolean },
) => Promise<ExecutionResult>;

export interface McpServerFactoryOptions {
  store: BlueprintStore;
  executeToolFn: McpToolExecutor;
  allowLocalhost?: boolean;
}

export interface McpClientConfigs {
  slug: string;
  streamableHttpUrl: string;
  stdioCommand: {
    command: string;
    args: string[];
  };
  instantCommand?: {
    command: string;
    args: string[];
  };
  claudeDesktop: {
    mcpServers: Record<string, unknown>;
  };
  cursor: {
    mcpServers: Record<string, unknown>;
  };
  antigravity: {
    mcpServers: Record<string, unknown>;
  };
}

function resolveProjectRoot(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(currentDir, '..', '..', '..');
}

export function buildZodInputShape(params: ToolParam[]): Record<string, ZodTypeAny> {
  const shape: Record<string, ZodTypeAny> = {};

  for (const param of params) {
    let field: ZodTypeAny;
    switch (param.type) {
      case 'number':
        field = z.number();
        break;
      case 'boolean':
        field = z.boolean();
        break;
      case 'string':
      default:
        field = z.string();
        break;
    }

    if (param.description) {
      field = field.describe(param.description);
    }

    if (!param.required) {
      field = field.optional();
    }

    shape[param.name] = field;
  }

  return shape;
}

export function buildMcpClientConfigs(
  slug: string,
  baseUrl = 'http://127.0.0.1:4321',
  dataDir?: string,
  options?: { authEnabled?: boolean; siteUrl?: string },
): McpClientConfigs {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const streamableHttpUrl = `${cleanBase}/mcp/${encodeURIComponent(slug)}`;
  const serverKey = `web2mcp-${slug}`;

  const projectRoot = resolveProjectRoot();
  const distCliPath = path.join(projectRoot, 'dist', 'cli', 'index.js');
  const srcCliPath = path.join(projectRoot, 'src', 'cli', 'index.ts');
  const resolvedDataDir = dataDir ? path.resolve(dataDir) : path.join(projectRoot, 'data');

  const stdioCommand = fs.existsSync(distCliPath)
    ? {
        command: 'node',
        args: [distCliPath, 'serve-mcp', slug, '--data-dir', resolvedDataDir],
      }
    : {
        command: 'npx',
        args: ['tsx', srcCliPath, 'serve-mcp', slug, '--data-dir', resolvedDataDir],
      };

  const authHeaders = options?.authEnabled
    ? {
        headers: {
          Authorization: 'Bearer <YOUR_WEB2MCP_API_TOKEN>',
        },
      }
    : {};

  const instantCommand = options?.siteUrl
    ? {
        command: 'npx',
        args: ['web2mcp', 'mcp', options.siteUrl],
      }
    : undefined;

  return {
    slug,
    streamableHttpUrl,
    stdioCommand,
    ...(instantCommand ? { instantCommand } : {}),
    claudeDesktop: {
      mcpServers: {
        [serverKey]: {
          command: stdioCommand.command,
          args: stdioCommand.args,
        },
      },
    },
    cursor: {
      mcpServers: {
        [serverKey]: {
          url: streamableHttpUrl,
          ...authHeaders,
        },
      },
    },
    antigravity: {
      mcpServers: {
        [serverKey]: {
          serverUrl: streamableHttpUrl,
          httpUrl: streamableHttpUrl,
          ...authHeaders,
        },
      },
    },
  };
}

function registerBlueprintTool(
  server: McpServer,
  slug: string,
  tool: ToolSpec,
  options: McpServerFactoryOptions,
): void {
  const inputShape = buildZodInputShape(tool.params);

  server.registerTool(
    tool.name,
    {
      description:
        tool.description || `Self-healing web2mcp tool "${tool.name}" extracted from ${slug}.`,
      inputSchema: inputShape,
    },
    async (rawArgs: Record<string, unknown>) => {
      const latestSite = await options.store.getSite(slug);
      if (!latestSite) {
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(
                {
                  ok: false,
                  error: `Site "${slug}" no longer exists in store.`,
                  errorKind: 'not_found',
                },
                null,
                2,
              ),
            },
          ],
        };
      }

      try {
        const result = await options.executeToolFn(latestSite, tool.name, rawArgs ?? {}, {
          autoHeal: true,
          allowLocalhost: options.allowLocalhost ?? latestSite.allowLocalhost,
        });

        const payload = {
          ok: result.ok,
          siteId: result.siteId,
          toolName: result.toolName,
          url: result.url,
          blueprintVersion: result.blueprintVersion,
          ...(result.sourceMode ? { sourceMode: result.sourceMode } : {}),
          itemCount: result.itemCount,
          ...(result.pagesFetched !== undefined ? { pagesFetched: result.pagesFetched } : {}),
          ...(result.capturedApis && result.capturedApis.length > 0
            ? { capturedApis: result.capturedApis }
            : {}),
          healed: result.healed,
          healEvent: result.healEvent
            ? {
                id: result.healEvent.id,
                status: result.healEvent.status,
                winningTier: result.healEvent.winningTier,
                confidence: result.healEvent.confidence,
                fromVersion: result.healEvent.fromVersion,
                toVersion: result.healEvent.toVersion,
                triggerReason: result.healEvent.triggerReason,
                diffs: result.healEvent.diffs,
              }
            : undefined,
          validation: result.validation,
          durationMs: result.durationMs,
          executedAt: result.executedAt,
          ...(result.error ? { error: result.error, errorKind: result.errorKind } : {}),
          data: result.data,
        };

        return {
          isError: !result.ok,
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(payload, null, 2),
            },
          ],
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(
                {
                  ok: false,
                  siteId: latestSite.id,
                  toolName: tool.name,
                  error: err instanceof Error ? err.message : String(err),
                },
                null,
                2,
              ),
            },
          ],
        };
      }
    },
  );
}

export interface McpNotificationHub {
  register(slug: string, server: McpServer): void;
  unregister(slug: string, server: McpServer): void;
  notifySiteUpdated(slug: string): Promise<void>;
  getConnectedCount(slug?: string): number;
}

export function createMcpNotificationHub(): McpNotificationHub {
  const serversBySlug = new Map<string, Set<McpServer>>();

  return {
    register(slug: string, server: McpServer): void {
      let set = serversBySlug.get(slug);
      if (!set) {
        set = new Set<McpServer>();
        serversBySlug.set(slug, set);
      }
      set.add(server);
    },

    unregister(slug: string, server: McpServer): void {
      const set = serversBySlug.get(slug);
      if (!set) return;
      set.delete(server);
      if (set.size === 0) {
        serversBySlug.delete(slug);
      }
    },

    async notifySiteUpdated(slug: string): Promise<void> {
      const set = serversBySlug.get(slug);
      if (!set || set.size === 0) return;
      const uris = [
        `site://${slug}/spec`,
        `site://${slug}/health`,
        `site://${slug}/heal-log`,
      ];
      const targets = Array.from(set);
      const tasks: Array<Promise<void>> = [];
      for (const server of targets) {
        for (const uri of uris) {
          tasks.push(
            (async () => {
              try {
                await server.server.sendResourceUpdated({ uri });
              } catch {
                void 0;
              }
            })(),
          );
        }
      }
      await Promise.allSettled(tasks);
    },

    getConnectedCount(slug?: string): number {
      if (slug !== undefined) {
        return serversBySlug.get(slug)?.size ?? 0;
      }
      let total = 0;
      for (const set of serversBySlug.values()) {
        total += set.size;
      }
      return total;
    },
  };
}

export function createSiteMcpServer(
  blueprint: SiteBlueprint,
  options: McpServerFactoryOptions,
): McpServer {
  const server = new McpServer(
    {
      name: `web2mcp-${blueprint.slug}`,
      version: `${blueprint.version}.0.0`,
    },
    {
      capabilities: {
        resources: {
          subscribe: true,
          listChanged: true,
        },
      },
    },
  );

  for (const tool of blueprint.tools) {
    registerBlueprintTool(server, blueprint.slug, tool, options);
  }

  server.registerResource(
    'spec',
    `site://${blueprint.slug}/spec`,
    {
      title: `${blueprint.name} Blueprint Spec`,
      description: `Current SiteBlueprint JSON (version, tools, selectors, fingerprints) for ${blueprint.slug}.`,
      mimeType: 'application/json',
    },
    async (uri) => {
      const latest = (await options.store.getSite(blueprint.slug)) ?? blueprint;
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(latest, null, 2),
          },
        ],
      };
    },
  );

  server.registerResource(
    'health',
    `site://${blueprint.slug}/health`,
    {
      title: `${blueprint.name} Health Status`,
      description: `Current health status and timestamps for ${blueprint.slug}.`,
      mimeType: 'application/json',
    },
    async (uri) => {
      const latest = (await options.store.getSite(blueprint.slug)) ?? blueprint;
      const health = {
        id: latest.id,
        slug: latest.slug,
        name: latest.name,
        url: latest.url,
        status: latest.status,
        version: latest.version,
        toolCount: latest.tools.length,
        lastCheckedAt: latest.lastCheckedAt,
        lastHealedAt: latest.lastHealedAt,
        lastError: latest.lastError,
      };
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(health, null, 2),
          },
        ],
      };
    },
  );

  server.registerResource(
    'heal-log',
    `site://${blueprint.slug}/heal-log`,
    {
      title: `${blueprint.name} Self-Heal Log`,
      description: `Recent self-healing events and selector diffs for ${blueprint.slug}.`,
      mimeType: 'application/json',
    },
    async (uri) => {
      const latest = (await options.store.getSite(blueprint.slug)) ?? blueprint;
      const events = await options.store.listHealEvents({ siteId: latest.id, limit: 50 });
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify({ siteId: latest.id, slug: latest.slug, events }, null, 2),
          },
        ],
      };
    },
  );

  return server;
}
