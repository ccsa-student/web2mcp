import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { npxCommand } from '../shared/commands.js';
import { FORMER_NAME } from '../shared/formerName.js';

export type McpClientName = 'claude' | 'cursor' | 'antigravity';

export type InstallMode = 'stdio' | 'http' | 'instant';

export interface InstallMcpClientConfigOptions {
  client: McpClientName;
  slug: string;
  mode?: InstallMode;
  codeMode?: boolean;
  dryRun?: boolean;
  configPath?: string;
  baseUrl?: string;
  dataDir?: string;
  siteUrl?: string;
  authEnabled?: boolean;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}

export interface InstallMcpClientConfigResult {
  dryRun: boolean;
  client: McpClientName;
  mode: InstallMode;
  codeMode: boolean;
  configPath: string;
  serverKey: string;
  entry: Record<string, unknown>;
  mergedConfig: { mcpServers: Record<string, unknown>; [key: string]: unknown };
  backedUp: boolean;
  backupPath?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function resolveProjectRoot(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(currentDir, '..', '..');
}

function localCli(): { command: string; args: string[] } {
  const distCliPath = path.join(resolveProjectRoot(), 'dist', 'cli', 'index.js');
  return fs.existsSync(distCliPath)
    ? { command: 'node', args: [distCliPath] }
    : { command: 'npx', args: ['tsx', path.join(resolveProjectRoot(), 'src', 'cli', 'index.ts')] };
}

export function resolveDefaultClientConfigPath(
  client: McpClientName,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string {
  const p = platform === 'win32' ? path.win32 : path.posix;

  switch (client) {
    case 'claude': {
      if (platform === 'win32') {
        const appData =
          env.APPDATA && env.APPDATA.trim().length > 0
            ? env.APPDATA.trim()
            : p.join(homeDir, 'AppData', 'Roaming');
        return p.join(appData, 'Claude', 'claude_desktop_config.json');
      }
      if (platform === 'darwin') {
        return p.join(
          homeDir,
          'Library',
          'Application Support',
          'Claude',
          'claude_desktop_config.json',
        );
      }
      const xdgConfig =
        env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.trim().length > 0
          ? env.XDG_CONFIG_HOME.trim()
          : p.join(homeDir, '.config');
      return p.join(xdgConfig, 'Claude', 'claude_desktop_config.json');
    }

    case 'cursor':
      return p.join(homeDir, '.cursor', 'mcp.json');

    case 'antigravity':
      return p.join(homeDir, '.gemini', 'antigravity', 'mcp_config.json');
  }
}

function buildServerEntry(opts: {
  client: McpClientName;
  slug: string;
  mode: InstallMode;
  codeMode: boolean;
  baseUrl?: string;
  dataDir?: string;
  siteUrl?: string;
  authEnabled?: boolean;
}): Record<string, unknown> {
  if (opts.mode === 'stdio') {
    const cli = localCli();
    const resolvedDataDir = opts.dataDir ? path.resolve(opts.dataDir) : undefined;
    const args = [...cli.args, 'serve-mcp', opts.slug];
    if (resolvedDataDir) {
      args.push('--data-dir', resolvedDataDir);
    }
    if (opts.codeMode) {
      args.push('--code-mode');
    }
    return { command: cli.command, args };
  }

  if (opts.mode === 'instant') {
    if (!opts.siteUrl || opts.siteUrl.trim().length === 0) {
      throw new Error('siteUrl is required when installing in "instant" mode.');
    }
    const args = ['mcp', opts.siteUrl.trim(), '--slug', opts.slug];
    if (opts.dataDir) {
      args.push('--data-dir', path.resolve(opts.dataDir));
    }
    if (opts.codeMode) {
      args.push('--code-mode');
    }
    const cli = localCli();
    return npxCommand(args) ?? { command: cli.command, args: [...cli.args, ...args] };
  }

  const cleanBase = (opts.baseUrl ?? 'http://127.0.0.1:4321').replace(/\/+$/, '');
  const query = opts.codeMode ? '?mode=code' : '';
  const streamableHttpUrl = `${cleanBase}/mcp/${encodeURIComponent(opts.slug)}${query}`;
  const authHeaders = opts.authEnabled
    ? {
        headers: {
          Authorization: 'Bearer <YOUR_UNLATCH_API_TOKEN>',
        },
      }
    : {};

  if (opts.client === 'antigravity') {
    return {
      serverUrl: streamableHttpUrl,
      httpUrl: streamableHttpUrl,
      ...authHeaders,
    };
  }

  return {
    url: streamableHttpUrl,
    ...authHeaders,
  };
}

export function buildPrintConfig(serverKey: string, distCliPath: string, cliArgs: string[]) {
  const servers = (entry: { command: string; args: string[] }) => ({ mcpServers: { [serverKey]: entry } });
  const npx = npxCommand(cliArgs);
  return {
    ...(npx ? { npx: servers(npx) } : {}),
    local: servers({ command: 'node', args: [distCliPath, ...cliArgs] }),
  };
}

async function atomicWriteFile(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath);
  await fsp.mkdir(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  await fsp.writeFile(tmpPath, content, 'utf8');

  let lastErr: unknown;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await fsp.rename(tmpPath, filePath);
      return;
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') {
        await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
        continue;
      }
      break;
    }
  }

  try {
    if (fs.existsSync(tmpPath)) {
      await fsp.unlink(tmpPath);
    }
  } catch {
    void 0;
  }
  throw lastErr;
}

export async function installMcpClientConfig(
  opts: InstallMcpClientConfigOptions,
): Promise<InstallMcpClientConfigResult> {
  const mode: InstallMode = opts.mode ?? (opts.client === 'claude' ? 'stdio' : 'http');
  const codeMode = Boolean(opts.codeMode);
  const dryRun = Boolean(opts.dryRun);
  const serverKey = `unlatch-${opts.slug}`;
  const configPath = opts.configPath
    ? path.resolve(opts.configPath)
    : resolveDefaultClientConfigPath(
        opts.client,
        opts.platform ?? process.platform,
        opts.env ?? process.env,
        opts.homeDir ?? os.homedir(),
      );

  let existingContent: string | undefined;
  let existingConfig: Record<string, unknown> = {};
  let fileExisted = false;

  try {
    existingContent = await fsp.readFile(configPath, 'utf8');
    fileExisted = true;
    const cleaned = existingContent.replace(/^\uFEFF/, '').trim();
    if (cleaned.length > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(cleaned);
      } catch {
        throw new Error(`Existing config at "${configPath}" is not valid JSON.`);
      }
      if (!isPlainObject(parsed)) {
        throw new Error(`Existing config at "${configPath}" must be a JSON object.`);
      }
      existingConfig = parsed;
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'ENOENT') {
      throw err;
    }
  }

  const existingServers = isPlainObject(existingConfig.mcpServers)
    ? { ...existingConfig.mcpServers }
    : {};

  const entry = buildServerEntry({
    client: opts.client,
    slug: opts.slug,
    mode,
    codeMode,
    baseUrl: opts.baseUrl,
    dataDir: opts.dataDir,
    siteUrl: opts.siteUrl,
    authEnabled: opts.authEnabled,
  });

  delete existingServers[`${FORMER_NAME}-${opts.slug}`];

  const fileConfig: Record<string, unknown> = {
    ...existingConfig,
    mcpServers: {
      ...existingServers,
      [serverKey]: entry,
    },
  };

  const mergedConfig = { mcpServers: { [serverKey]: entry } };

  if (dryRun) {
    return {
      dryRun: true,
      client: opts.client,
      mode,
      codeMode,
      configPath,
      serverKey,
      entry,
      mergedConfig,
      backedUp: false,
    };
  }

  let backupPath: string | undefined;
  let backedUp = false;
  if (fileExisted && existingContent !== undefined) {
    backupPath = `${configPath}.bak`;
    await atomicWriteFile(backupPath, existingContent);
    backedUp = true;
  }

  await atomicWriteFile(configPath, `${JSON.stringify(fileConfig, null, 2)}\n`);

  return {
    dryRun: false,
    client: opts.client,
    mode,
    codeMode,
    configPath,
    serverKey,
    entry,
    mergedConfig,
    backedUp,
    ...(backupPath ? { backupPath } : {}),
  };
}
