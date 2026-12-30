import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z, type ZodTypeAny } from 'zod';
import { liveTools } from '../../shared/siteTree.js';
import type {
  ExecutionResult,
  SiteBlueprint,
  ToolParam,
  ToolSpec,
} from '../../shared/types.js';
import type { BlueprintStore } from '../store/blueprintStore.js';
import {
  executeCodeModeScript,
  generateCodeModeSdkTypes,
} from './codeModeSandbox.js';

export type McpToolExecutor = (
  site: SiteBlueprint,
  toolName: string,
  params: Record<string, unknown>,
  options?: {
    autoHeal?: boolean;
    allowLocalhost?: boolean;
    dryRun?: boolean;
    disableLlm?: boolean;
    skipCache?: boolean;
  },
) => Promise<ExecutionResult>;

export interface McpServerFactoryOptions {
  store: BlueprintStore;
  executeToolFn: McpToolExecutor;
  allowLocalhost?: boolean;
  codeMode?: boolean;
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
  options?: { authEnabled?: boolean; siteUrl?: string; codeMode?: boolean },
): McpClientConfigs {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const codeModeEnabled = Boolean(options?.codeMode);
  const streamableHttpUrl = `${cleanBase}/mcp/${encodeURIComponent(slug)}${codeModeEnabled ? '?mode=code' : ''}`;
  const serverKey = `web2mcp-${slug}`;

  const projectRoot = resolveProjectRoot();
  const distCliPath = path.join(projectRoot, 'dist', 'cli', 'index.js');
  const srcCliPath = path.join(projectRoot, 'src', 'cli', 'index.ts');
  const resolvedDataDir = dataDir ? path.resolve(dataDir) : path.join(projectRoot, 'data');
  const codeModeArgs = codeModeEnabled ? ['--code-mode'] : [];

  const stdioCommand = fs.existsSync(distCliPath)
    ? {
        command: 'node',
        args: [distCliPath, 'serve-mcp', slug, '--data-dir', resolvedDataDir, ...codeModeArgs],
      }
    : {
        command: 'npx',
        args: ['tsx', srcCliPath, 'serve-mcp', slug, '--data-dir', resolvedDataDir, ...codeModeArgs],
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
        args: ['web2mcp', 'mcp', options.siteUrl, ...codeModeArgs],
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
          ...(result.cached !== undefined ? { cached: result.cached } : {}),
          ...(result.cacheAgeMs !== undefined ? { cacheAgeMs: result.cacheAgeMs } : {}),
          ...(result.pendingHealEvent
            ? { pendingHealEventId: result.pendingHealEvent.id }
            : {}),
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
        `site://${slug}/sdk.d.ts`,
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

function registerCodeModeTools(
  server: McpServer,
  blueprint: SiteBlueprint,
  options: McpServerFactoryOptions,
): void {
  server.registerTool(
    'describe_tools',
    {
      description: `Describe available self-healing tools and TypeScript SDK declarations for ${blueprint.slug}.`,
      inputSchema: {},
    },
    async () => {
      const latest = (await options.store.getSite(blueprint.slug)) ?? blueprint;
      const payload = {
        ok: true,
        site: {
          id: latest.id,
          slug: latest.slug,
          name: latest.name,
          url: latest.url,
          description: latest.description,
          version: latest.version,
          status: latest.status,
        },
        tools: liveTools(latest).map((t) => ({
          name: t.name,
          description: t.description,
          kind: t.kind,
          method: t.method,
          ...(t.sourceMode ? { sourceMode: t.sourceMode } : {}),
          params: t.params,
          fields: t.fields.map((f) => ({
            name: f.name,
            description: f.description,
            valueType: f.valueType,
            required: f.required,
            ...(f.multiple ? { multiple: f.multiple } : {}),
          })),
        })),
        sdkTypes: generateCodeModeSdkTypes(latest),
      };
      return {
        isError: false,
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(payload, null, 2),
          },
        ],
      };
    },
  );

  server.registerTool(
    'execute_code',
    {
      description: `Execute a sandboxed async JavaScript snippet against the "${blueprint.slug}" site SDK (use describe_tools first to inspect available site.<toolName> methods).`,
      inputSchema: {
        code: z
          .string()
          .min(1)
          .max(32000)
          .describe('Async JavaScript function body using `await site.<toolName>(params)` and returning a JSON-serializable result.'),
        timeoutMs: z
          .number()
          .int()
          .min(100)
          .max(15000)
          .optional()
          .describe('Execution timeout in milliseconds (100-15000, default 5000).'),
      },
    },
    async (rawArgs: { code: string; timeoutMs?: number }) => {
      const latestSite = await options.store.getSite(blueprint.slug);
      if (!latestSite) {
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(
                {
                  ok: false,
                  error: `Site "${blueprint.slug}" no longer exists in store.`,
                  logs: [],
                  toolCalls: [],
                  durationMs: 0,
                },
                null,
                2,
              ),
            },
          ],
        };
      }

      const result = await executeCodeModeScript({
        blueprint: latestSite,
        code: rawArgs.code,
        executeToolFn: options.executeToolFn,
        timeoutMs: rawArgs.timeoutMs,
        allowLocalhost: options.allowLocalhost ?? latestSite.allowLocalhost,
      });

      return {
        isError: !result.ok,
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(result, null, 2),
          },
        ],
      };
    },
  );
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

  const effectiveCodeMode = options.codeMode ?? Boolean(blueprint.mcpCodeMode);
  if (effectiveCodeMode) {
    registerCodeModeTools(server, blueprint, options);
  } else {
    for (const tool of liveTools(blueprint)) {
      registerBlueprintTool(server, blueprint.slug, tool, options);
    }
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

  server.registerResource(
    'sdk',
    `site://${blueprint.slug}/sdk.d.ts`,
    {
      title: `${blueprint.name} Code Mode SDK Types`,
      description: `TypeScript SDK declarations for Code Mode scripting against ${blueprint.slug}.`,
      mimeType: 'text/plain',
    },
    async (uri) => {
      const latest = (await options.store.getSite(blueprint.slug)) ?? blueprint;
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'text/plain',
            text: generateCodeModeSdkTypes(latest),
          },
        ],
      };
    },
  );

  return server;
}

export const createBlueprintMcpServer = createSiteMcpServer;
