import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createApp,
  createDefaultToolExecutor,
  type Web2McpApp,
} from '../src/server/app.js';
import type { McpToolExecutor } from '../src/server/mcp/mcpServerFactory.js';
import { discoverSite } from '../src/server/discovery/discoverSite.js';
import {
  closeHeadlessBrowser,
  getHeadlessEnvironmentStatus,
} from '../src/server/discovery/fetcher.js';
import { capturePickerSnapshot } from '../src/server/discovery/visualPicker.js';
import { buildPortableExportBundle } from '../src/server/export/portableExporter.js';
import {
  executeCodeModeScript,
  generateCodeModeSdkTypes,
} from '../src/server/mcp/codeModeSandbox.js';
import { createBlueprintStore } from '../src/server/store/blueprintStore.js';
import { NPM_PACKAGE_PUBLISHED } from '../src/shared/npmPackage.js';
import { buildZipBytes } from '../src/web/utils/zipBuilder.js';

const execFileAsync = promisify(execFile);

interface PlaywrightBrowser {
  newContext(): Promise<{
    newPage(): Promise<{
      goto(url: string, options?: { waitUntil?: string; timeout?: number }): Promise<unknown>;
      frameLocator(selector: string): {
        locator(selector: string): {
          first(): {
            waitFor(options?: { state?: string; timeout?: number }): Promise<void>;
            click(): Promise<void>;
          };
        };
      };
      evaluate<T, A = void>(fn: (arg: A) => T, arg?: A): Promise<T>;
      waitForFunction(fn: (arg?: unknown) => unknown, arg?: unknown, options?: { timeout?: number }): Promise<unknown>;
      close(): Promise<void>;
    }>;
    close(): Promise<void>;
  }>;
  close(): Promise<void>;
}

interface PlaywrightModule {
  chromium: {
    launch(options: Record<string, unknown>): Promise<PlaywrightBrowser>;
  };
}

interface CliRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

async function runCli(args: string[], envOverrides?: Record<string, string>): Promise<CliRunResult> {
  const cliPath = path.resolve(process.cwd(), 'dist', 'cli', 'index.js');
  expect(fs.existsSync(cliPath), 'dist/cli/index.js must be built before CLI tests').toBe(true);

  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.OPENROUTER_API_KEY;
  delete env.GEMINI_API_KEY;
  delete env.OPENAI_API_KEY;
  delete env.ANTHROPIC_API_KEY;
  delete env.WEB2MCP_LLM_API_KEY;
  delete env.WEB2MCP_API_TOKEN;
  delete env.WEB2MCP_SESSION_SECRET;
  if (envOverrides) {
    Object.assign(env, envOverrides);
  }

  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [cliPath, ...args], {
      env,
      timeout: 20000,
    });
    return { exitCode: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string };
    return {
      exitCode: typeof e.code === 'number' ? e.code : 1,
      stdout: e.stdout ?? '',
      stderr: e.stderr ?? '',
    };
  }
}

function parseMcpToolJson(result: { content: Array<{ type: string; text?: string }>; isError?: boolean }): unknown {
  const textPart = result.content.find((c) => c.type === 'text' && typeof c.text === 'string');
  expect(textPart?.text).toBeDefined();
  return JSON.parse(textPart!.text!);
}

describe('QoL Bundles 1 & 2 + Optional MCP Code Mode', () => {
  let tmpRoot: string;
  let dataDir: string;
  let webApp: Web2McpApp;
  let executeToolFn: McpToolExecutor;
  let server: http.Server;
  let baseUrl = '';
  let browser: PlaywrightBrowser | null = null;

  beforeAll(async () => {
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'web2mcp-qol-cm-'));
    dataDir = path.join(tmpRoot, 'data');
    const store = createBlueprintStore(dataDir);
    executeToolFn = createDefaultToolExecutor(store, true);
    webApp = createApp({ store, allowLocalhost: true, startWatchdog: false, apiToken: '' });
    server = http.createServer(webApp.app);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          baseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });
  }, 30000);

  afterAll(async () => {
    if (browser) {
      await browser.close().catch(() => undefined);
      browser = null;
    }
    await webApp.close();
    await closeHeadlessBrowser();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }, 20000);

  describe('Code Mode Sandbox Security & Execution', () => {
    it('blocks all sandbox escape attempts and dangerous host globals', async () => {
      webApp.setLabVersion('shop', 'v1');
      const bp = await discoverSite({
        url: `${baseUrl}/lab/shop`,
        name: 'Sandbox Security Shop',
        slug: 'sandbox-sec-shop',
        allowLocalhost: true,
      });
      await webApp.store.saveSite(bp);

      const escapePayloads: Array<{ label: string; code: string }> = [
        { label: 'eval', code: `return eval('1+1');` },
        { label: 'new Function', code: `return new Function('return 1')();` },
        { label: 'object constructor.constructor', code: `return ({}).constructor.constructor('return process')();` },
        { label: 'site.tool.constructor.constructor', code: `return site.list_products.constructor.constructor('return process')();` },
        { label: 'console.log.constructor.constructor', code: `return console.log.constructor.constructor('return process')();` },
      ];

      for (const payload of escapePayloads) {
        const res = await executeCodeModeScript({
          blueprint: bp,
          code: payload.code,
          executeToolFn,
          allowLocalhost: true,
          timeoutMs: 1000,
        });
        expect(res.ok, `Expected "${payload.label}" to be blocked`).toBe(false);
        expect(res.error, `Expected error message for "${payload.label}"`).toBeTruthy();
      }

      const forbiddenGlobals = ['process', 'require', 'fetch', 'Buffer', 'setTimeout'];
      for (const globalName of forbiddenGlobals) {
        const res = await executeCodeModeScript({
          blueprint: bp,
          code: `return typeof ${globalName};`,
          executeToolFn,
          allowLocalhost: true,
          timeoutMs: 1000,
        });
        expect(res.ok).toBe(true);
        expect(res.result, `Expected global "${globalName}" to be undefined`).toBe('undefined');

        const accessRes = await executeCodeModeScript({
          blueprint: bp,
          code: `return ${globalName};`,
          executeToolFn,
          allowLocalhost: true,
          timeoutMs: 1000,
        });
        expect(accessRes.ok, `Expected direct reference to "${globalName}" to fail`).toBe(false);
      }
    });

    it('terminates sync infinite loop cleanly within timeout and enforces maxToolCalls and maxOutputBytes caps', async () => {
      webApp.setLabVersion('shop', 'v1');
      const bp = (await webApp.store.getSite('sandbox-sec-shop'))!;
      expect(bp).toBeDefined();

      const started = Date.now();
      const loopRes = await executeCodeModeScript({
        blueprint: bp,
        code: `while (true) {}`,
        executeToolFn,
        allowLocalhost: true,
        timeoutMs: 250,
      });
      const elapsed = Date.now() - started;
      expect(loopRes.ok).toBe(false);
      expect(loopRes.error).toMatch(/timed out/i);
      expect(elapsed).toBeLessThan(3000);

      const callsCapRes = await executeCodeModeScript({
        blueprint: bp,
        code: `
          const out = [];
          for (let i = 0; i < 5; i++) {
            const r = await site.list_products({ limit: 1 });
            out.push(r.itemCount);
          }
          return out;
        `,
        executeToolFn,
        allowLocalhost: true,
        maxToolCalls: 2,
        timeoutMs: 5000,
      });
      expect(callsCapRes.ok).toBe(false);
      expect(callsCapRes.error).toMatch(/tool call limit.*2/i);
      expect(callsCapRes.toolCalls.length).toBe(2);

      const outputCapRes = await executeCodeModeScript({
        blueprint: bp,
        code: `return { big: 'x'.repeat(4000) };`,
        executeToolFn,
        allowLocalhost: true,
        maxOutputBytes: 1024,
        timeoutMs: 2000,
      });
      expect(outputCapRes.ok).toBe(false);
      expect(outputCapRes.error).toMatch(/exceeds maximum allowed/i);
    });

    it('chains multiple site tools and transparently self-heals across Drift Lab shop v1 -> v2', async () => {
      webApp.setLabVersion('shop', 'v1');
      const bp = await discoverSite({
        url: `${baseUrl}/lab/shop`,
        name: 'Code Mode Chain Shop',
        slug: 'cm-chain-shop',
        allowLocalhost: true,
      });
      await webApp.store.saveSite(bp);

      const v1Res = await executeCodeModeScript({
        blueprint: bp,
        code: `
          const all = await site.list_products({ limit: 5 });
          const search = await site.search_products({ q: 'Alpine' });
          console.log('fetched', all.itemCount, search.itemCount);
          return {
            listCount: all.itemCount,
            searchCount: search.itemCount,
            firstTitle: all.data[0]?.title ?? null,
          };
        `,
        executeToolFn,
        allowLocalhost: true,
      });
      expect(v1Res.ok).toBe(true);
      expect(v1Res.toolCalls.length).toBe(2);
      expect(v1Res.toolCalls.every((c) => c.ok && !c.healed)).toBe(true);
      const v1Result = v1Res.result as { listCount: number; searchCount: number; firstTitle: string };
      expect(v1Result.listCount).toBe(5);
      expect(v1Result.searchCount).toBeGreaterThanOrEqual(1);
      expect(v1Result.firstTitle).toBeTruthy();
      expect(v1Res.logs).toEqual([`fetched 5 ${v1Result.searchCount}`]);

      webApp.setLabVersion('shop', 'v2');
      const v2Res = await executeCodeModeScript({
        blueprint: (await webApp.store.getSite('cm-chain-shop'))!,
        code: `
          const all = await site.list_products({ limit: 4 });
          return {
            healed: all.healed,
            count: all.itemCount,
            titles: all.data.map((item) => item.title),
          };
        `,
        executeToolFn,
        allowLocalhost: true,
        timeoutMs: 10000,
      });
      expect(v2Res.ok).toBe(true);
      expect(v2Res.toolCalls.length).toBe(1);
      expect(v2Res.toolCalls[0].healed).toBe(true);
      expect(v2Res.result).toMatchObject({ healed: true, count: 4 });
      expect((await webApp.store.getSite('cm-chain-shop'))?.version).toBe(2);
    });

    it('exposes describe_tools + execute_code over Streamable HTTP MCP, serves sdk.d.ts resource, honors ?mode=standard override, and serves REST code-mode endpoints', async () => {
      webApp.setLabVersion('shop', 'v1');
      const bp = await discoverSite({
        url: `${baseUrl}/lab/shop`,
        name: 'MCP Code Mode Shop',
        slug: 'mcp-cm-shop',
        allowLocalhost: true,
      });
      await webApp.store.saveSite(bp);

      const sdkText = generateCodeModeSdkTypes(bp);
      expect(sdkText).toContain('declare const site:');
      expect(sdkText).toContain('list_products');

      const queryClient = new Client({ name: 'cm-query-client', version: '1.0.0' });
      const queryTransport = new StreamableHTTPClientTransport(
        new URL(`${baseUrl}/mcp/mcp-cm-shop?mode=code`),
      );
      await queryClient.connect(queryTransport);
      try {
        const listed = await queryClient.listTools();
        const names = listed.tools.map((t) => t.name).sort();
        expect(names).toEqual(['describe_tools', 'execute_code', 'explore_page']);

        const resources = await queryClient.listResources();
        expect(resources.resources.map((r) => r.uri)).toContain('site://mcp-cm-shop/sdk.d.ts');

        const sdkResource = await queryClient.readResource({ uri: 'site://mcp-cm-shop/sdk.d.ts' });
        const resourceText = (sdkResource.contents[0] as { text: string }).text;
        expect(resourceText).toContain('interface SiteToolResult');
        expect(resourceText).toContain('declare const site:');
        expect(resourceText).toContain('list_products');

        const describeRes = await queryClient.callTool({ name: 'describe_tools', arguments: {} });
        expect(describeRes.isError).toBeFalsy();
        const described = parseMcpToolJson(describeRes as never) as {
          ok: boolean;
          tools: Array<{ name: string }>;
          sdkTypes: string;
        };
        expect(described.ok).toBe(true);
        expect(described.tools.map((t) => t.name)).toContain('list_products');
        expect(described.sdkTypes).toContain('declare const site:');

        const execRes = await queryClient.callTool({
          name: 'execute_code',
          arguments: {
            code: `
              const p = await site.list_products({ limit: 3 });
              return { total: p.itemCount, sampleTitles: p.data.map((x) => x.title) };
            `,
          },
        });
        expect(execRes.isError).toBeFalsy();
        const execPayload = parseMcpToolJson(execRes as never) as {
          ok: boolean;
          result: { total: number; sampleTitles: string[] };
          toolCalls: Array<{ toolName: string; ok: boolean }>;
        };
        expect(execPayload.ok).toBe(true);
        expect(execPayload.result.total).toBe(3);
        expect(execPayload.result.sampleTitles.length).toBe(3);
        expect(execPayload.toolCalls[0]).toMatchObject({ toolName: 'list_products', ok: true });
      } finally {
        await queryClient.close();
      }

      const patchRes = await fetch(`${baseUrl}/api/sites/mcp-cm-shop`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mcpCodeMode: true }),
      });
      expect(patchRes.status).toBe(200);
      const patchedBody = (await patchRes.json()) as { site?: { mcpCodeMode?: boolean } };
      expect(patchedBody.site?.mcpCodeMode).toBe(true);

      const defaultCodeClient = new Client({ name: 'cm-site-flag-client', version: '1.0.0' });
      const defaultCodeTransport = new StreamableHTTPClientTransport(
        new URL(`${baseUrl}/mcp/mcp-cm-shop`),
      );
      await defaultCodeClient.connect(defaultCodeTransport);
      try {
        const listed = await defaultCodeClient.listTools();
        expect(listed.tools.map((t) => t.name).sort()).toEqual(['describe_tools', 'execute_code', 'explore_page']);
      } finally {
        await defaultCodeClient.close();
      }

      const stdOverrideClient = new Client({ name: 'cm-std-override-client', version: '1.0.0' });
      const stdOverrideTransport = new StreamableHTTPClientTransport(
        new URL(`${baseUrl}/mcp/mcp-cm-shop?mode=standard`),
      );
      await stdOverrideClient.connect(stdOverrideTransport);
      try {
        const listed = await stdOverrideClient.listTools();
        const names = listed.tools.map((t) => t.name);
        expect(names).toContain('list_products');
        expect(names).not.toContain('execute_code');
      } finally {
        await stdOverrideClient.close();
      }

      const sdkRestRes = await fetch(`${baseUrl}/api/sites/mcp-cm-shop/code-mode/sdk.d.ts`);
      expect(sdkRestRes.status).toBe(200);
      expect(sdkRestRes.headers.get('content-type')).toContain('text/plain');
      const sdkRestBody = await sdkRestRes.text();
      expect(sdkRestBody).toContain('declare const site:');
      expect(sdkRestBody).toContain('list_products');

      const execRestRes = await fetch(`${baseUrl}/api/sites/mcp-cm-shop/code-mode/execute`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          code: `const r = await site.list_products({ limit: 2 }); return { count: r.itemCount };`,
          timeoutMs: 5000,
        }),
      });
      expect(execRestRes.status).toBe(200);
      const execRestJson = (await execRestRes.json()) as {
        ok: boolean;
        result: { count: number };
        toolCalls: Array<{ toolName: string }>;
      };
      expect(execRestJson.ok).toBe(true);
      expect(execRestJson.result).toEqual({ count: 2 });
      expect(execRestJson.toolCalls[0].toolName).toBe('list_products');
    });
  });

  describe('ZIP Builder Byte-for-Byte Verification', () => {
    it('packs buildPortableExportBundle files into a valid ZIP verified byte-for-byte via Python zipfile', async () => {
      webApp.setLabVersion('shop', 'v1');
      const bp = (await webApp.store.getSite('mcp-cm-shop'))!;
      expect(bp).toBeDefined();

      const bundle = buildPortableExportBundle(bp, { includeDocker: true });
      const filesWithUnicode = [
        ...bundle.files,
        { path: 'nested/notes-café.txt', content: 'UTF-8 check: café 🚀 résumé\nline 2' },
      ];

      const zipBytes = buildZipBytes(filesWithUnicode);
      const zipPath = path.join(tmpRoot, 'portable-bundle.zip');
      const expectedJsonPath = path.join(tmpRoot, 'expected-files.json');
      await fsp.writeFile(zipPath, zipBytes);
      await fsp.writeFile(expectedJsonPath, JSON.stringify(filesWithUnicode), 'utf8');

      const pythonScript = [
        'import json, sys, zipfile',
        'zip_path, expected_path = sys.argv[1], sys.argv[2]',
        'expected = {f["path"]: f["content"].encode("utf-8") for f in json.load(open(expected_path, "r", encoding="utf-8"))}',
        'with zipfile.ZipFile(zip_path, "r") as zf:',
        '    bad = zf.testzip()',
        '    assert bad is None, f"CRC failure on {bad}"',
        '    names = zf.namelist()',
        '    assert set(names) == set(expected.keys()), f"File mismatch: {names} vs {list(expected.keys())}"',
        '    for name, exp_bytes in expected.items():',
        '        actual = zf.read(name)',
        '        assert actual == exp_bytes, f"Byte mismatch for {name}: len {len(actual)} vs {len(exp_bytes)}"',
        'print(json.dumps({"ok": True, "count": len(names)}))',
      ].join('\n');

      const { stdout } = await execFileAsync('python', ['-c', pythonScript, zipPath, expectedJsonPath], {
        timeout: 60000,
      });
      const parsed = JSON.parse(stdout.trim()) as { ok: boolean; count: number };
      expect(parsed.ok).toBe(true);
      expect(parsed.count).toBe(filesWithUnicode.length);
    }, 60000);
  });

  describe('CLI QoL Commands (compiled dist/cli/index.js)', () => {
    it('runs doctor --json without leaking secret values, list --json, status --json, and install --dry-run / real merge + .bak + --code-mode', async () => {
      const cliDataDir = path.join(tmpRoot, 'cli-data');
      const cliStore = createBlueprintStore(cliDataDir);
      webApp.setLabVersion('shop', 'v1');
      const bp = await discoverSite({
        url: `${baseUrl}/lab/shop`,
        name: 'CLI Shop',
        slug: 'cli-shop',
        allowLocalhost: true,
      });
      await cliStore.saveSite(bp);

      const secretOpenRouter = 'sk-or-secret-do-not-leak-9911';
      const secretApiToken = 'api-token-do-not-leak-8822';
      const secretSession = 'session-secret-do-not-leak-7733';

      const doctorRes = await runCli(['doctor', '--json', '--data-dir', cliDataDir, '--port', '0'], {
        OPENROUTER_API_KEY: secretOpenRouter,
        WEB2MCP_API_TOKEN: secretApiToken,
        WEB2MCP_SESSION_SECRET: secretSession,
      });
      expect(doctorRes.exitCode).toBe(0);
      expect(doctorRes.stdout).not.toContain(secretOpenRouter);
      expect(doctorRes.stdout).not.toContain(secretApiToken);
      expect(doctorRes.stdout).not.toContain(secretSession);
      expect(doctorRes.stderr).not.toContain(secretOpenRouter);
      expect(doctorRes.stderr).not.toContain(secretApiToken);
      expect(doctorRes.stderr).not.toContain(secretSession);

      const doctorJson = JSON.parse(doctorRes.stdout) as {
        ok: boolean;
        dataDir: string;
        checks: Array<{ id: string; status: string }>;
      };
      expect(doctorJson.ok).toBe(true);
      expect(doctorJson.checks.map((c) => c.id)).toEqual(
        expect.arrayContaining([
          'node-version',
          'headless-browser',
          'data-dir',
          'port-availability',
          'llm-config',
          'security-env',
          'registered-sites',
          'session-vault',
        ]),
      );

      const listRes = await runCli(['list', '--json', '--data-dir', cliDataDir]);
      expect(listRes.exitCode).toBe(0);
      const listJson = JSON.parse(listRes.stdout) as Array<{
        slug: string;
        status: string;
        toolCount: number;
      }>;
      expect(listJson.length).toBe(1);
      expect(listJson[0]).toMatchObject({ slug: 'cli-shop', status: 'healthy' });
      expect(listJson[0].toolCount).toBeGreaterThanOrEqual(2);

      const statusAllRes = await runCli(['status', '--json', '--data-dir', cliDataDir]);
      expect(statusAllRes.exitCode).toBe(0);
      const statusAllJson = JSON.parse(statusAllRes.stdout) as {
        totalSites: number;
        totalTools: number;
      };
      expect(statusAllJson.totalSites).toBe(1);
      expect(statusAllJson.totalTools).toBeGreaterThanOrEqual(2);

      const statusSlugRes = await runCli(['status', 'cli-shop', '--json', '--data-dir', cliDataDir]);
      expect(statusSlugRes.exitCode).toBe(0);
      const statusSlugJson = JSON.parse(statusSlugRes.stdout) as {
        slug: string;
        version: number;
        session: { hasSession: boolean };
      };
      expect(statusSlugJson).toMatchObject({
        slug: 'cli-shop',
        version: 1,
        session: { hasSession: false },
      });

      const claudeConfigPath = path.join(tmpRoot, 'claude_desktop_config.json');
      const otherToken = 'ghp_other-server-secret-do-not-print-5511';
      const initialConfig = {
        theme: 'dark',
        mcpServers: {
          'existing-server': { command: 'node', args: ['existing.js'] },
          'other-github': { command: 'node', args: ['gh.js'], env: { GITHUB_TOKEN: otherToken } },
        },
      };
      const initialRaw = `${JSON.stringify(initialConfig, null, 2)}\n`;
      await fsp.writeFile(claudeConfigPath, initialRaw, 'utf8');

      const dryRunRes = await runCli([
        'install',
        'cli-shop',
        '--client',
        'claude',
        '--dry-run',
        '--config-path',
        claudeConfigPath,
        '--data-dir',
        cliDataDir,
      ]);
      expect(dryRunRes.exitCode).toBe(0);
      expect(dryRunRes.stdout).not.toContain(otherToken);
      expect(dryRunRes.stderr).not.toContain(otherToken);
      const dryRunFull = JSON.parse(dryRunRes.stdout) as { mergedConfig: { mcpServers: Record<string, unknown> } };
      expect(Object.keys(dryRunFull.mergedConfig)).toEqual(['mcpServers']);
      expect(Object.keys(dryRunFull.mergedConfig.mcpServers)).toEqual(['web2mcp-cli-shop']);
      const dryRunJson = JSON.parse(dryRunRes.stdout) as { dryRun: boolean; backedUp: boolean };
      expect(dryRunJson.dryRun).toBe(true);
      expect(dryRunJson.backedUp).toBe(false);
      expect(await fsp.readFile(claudeConfigPath, 'utf8')).toBe(initialRaw);
      expect(fs.existsSync(`${claudeConfigPath}.bak`)).toBe(false);

      const realInstallRes = await runCli([
        'install',
        'cli-shop',
        '--client',
        'claude',
        '--code-mode',
        '--config-path',
        claudeConfigPath,
        '--data-dir',
        cliDataDir,
      ]);
      expect(realInstallRes.exitCode).toBe(0);
      expect(realInstallRes.stdout).not.toContain(otherToken);
      expect(realInstallRes.stderr).not.toContain(otherToken);
      const realFull = JSON.parse(realInstallRes.stdout) as { mergedConfig: { mcpServers: Record<string, unknown> } };
      expect(Object.keys(realFull.mergedConfig.mcpServers)).toEqual(['web2mcp-cli-shop']);
      const realInstallJson = JSON.parse(realInstallRes.stdout) as {
        dryRun: boolean;
        backedUp: boolean;
        backupPath: string;
        entry: { command: string; args: string[] };
      };
      expect(realInstallJson.dryRun).toBe(false);
      expect(realInstallJson.backedUp).toBe(true);
      expect(realInstallJson.entry.args).toContain('--code-mode');
      expect(fs.existsSync(`${claudeConfigPath}.bak`)).toBe(true);
      expect(await fsp.readFile(`${claudeConfigPath}.bak`, 'utf8')).toBe(initialRaw);

      const mergedDisk = JSON.parse(await fsp.readFile(claudeConfigPath, 'utf8')) as {
        theme: string;
        mcpServers: Record<string, { command?: string; args?: string[] }>;
      };
      expect(mergedDisk.theme).toBe('dark');
      expect(mergedDisk.mcpServers['other-github']).toEqual(initialConfig.mcpServers['other-github']);
      expect(mergedDisk.mcpServers['existing-server']).toEqual({
        command: 'node',
        args: ['existing.js'],
      });
      expect(mergedDisk.mcpServers['web2mcp-cli-shop']?.args).toContain('--code-mode');

      const brokenConfigPath = path.join(tmpRoot, 'broken-claude-config.json');
      await fsp.writeFile(brokenConfigPath, '{"mcpServers":{"other-github":{"env":{"GITHUB_TOKEN": ghp_SECRET123456}}}}', 'utf8');
      const brokenRes = await runCli([
        'install',
        'cli-shop',
        '--client',
        'claude',
        '--dry-run',
        '--config-path',
        brokenConfigPath,
        '--data-dir',
        cliDataDir,
      ]);
      expect(brokenRes.exitCode).toBe(1);
      expect(brokenRes.stderr).toContain('broken-claude-config.json');
      expect(brokenRes.stdout).not.toContain('ghp_');
      expect(brokenRes.stderr).not.toContain('ghp_');
      expect(await fsp.readFile(brokenConfigPath, 'utf8')).toContain('ghp_SECRET123456');
      expect(fs.existsSync(`${brokenConfigPath}.bak`)).toBe(false);

      const cursorConfigPath = path.join(tmpRoot, 'cursor-mcp.json');
      const httpCodeRes = await runCli([
        'install',
        'cli-shop',
        '--client',
        'cursor',
        '--mode',
        'http',
        '--code-mode',
        '--dry-run',
        '--base-url',
        'http://127.0.0.1:4321',
        '--config-path',
        cursorConfigPath,
        '--data-dir',
        cliDataDir,
      ]);
      expect(httpCodeRes.exitCode).toBe(0);
      const httpCodeJson = JSON.parse(httpCodeRes.stdout) as { entry: { url: string } };
      expect(httpCodeJson.entry.url).toBe('http://127.0.0.1:4321/mcp/cli-shop?mode=code');

      const instantCodeRes = await runCli([
        'install',
        'cli-shop',
        '--client',
        'antigravity',
        '--mode',
        'instant',
        '--code-mode',
        '--dry-run',
        '--config-path',
        path.join(tmpRoot, 'agy-mcp.json'),
        '--data-dir',
        cliDataDir,
      ]);
      expect(instantCodeRes.exitCode).toBe(0);
      const instantCodeJson = JSON.parse(instantCodeRes.stdout) as {
        entry: { command: string; args: string[] };
      };
      expect(instantCodeJson.entry.command).toBe(NPM_PACKAGE_PUBLISHED ? 'npx' : 'node');
      expect(instantCodeJson.entry.args).toContain('mcp');
      expect(instantCodeJson.entry.args).toContain('--code-mode');
    }, 45000);

    it('supports --version, grouped --help, per-command help, --flag=value, flag-before-positional, ls alias, and unified mcp <slug>', async () => {
      const cliDataDir = path.join(tmpRoot, 'cli-cleanup-data');
      const cliStore = createBlueprintStore(cliDataDir);
      webApp.setLabVersion('shop', 'v1');
      const bp = await discoverSite({
        url: `${baseUrl}/lab/shop`,
        name: 'Cleanup Shop',
        slug: 'cleanup-shop',
        allowLocalhost: true,
      });
      await cliStore.saveSite(bp);

      const versionRes = await runCli(['--version']);
      expect(versionRes.exitCode).toBe(0);
      expect(versionRes.stdout.trim()).toMatch(/^web2mcp v\d+\.\d+\.\d+/);

      const shortVersionRes = await runCli(['-v']);
      expect(shortVersionRes.exitCode).toBe(0);
      expect(shortVersionRes.stdout.trim()).toBe(versionRes.stdout.trim());

      const helpRes = await runCli(['--help']);
      expect(helpRes.exitCode).toBe(0);
      expect(helpRes.stdout).toContain('Start & Connect:');
      expect(helpRes.stdout).toContain('Discover & Manage:');
      expect(helpRes.stdout).toContain('Test & Diagnostics:');
      expect(helpRes.stdout).toContain('Global Options:');
      expect(helpRes.stdout).toContain('Aliases:');

      const mcpHelpRes = await runCli(['mcp', '--help']);
      expect(mcpHelpRes.exitCode).toBe(0);
      expect(mcpHelpRes.stdout).toContain('web2mcp mcp <url-or-slug>');
      expect(mcpHelpRes.stdout).toContain('--print-config');

      const discoverHelpRes = await runCli(['help', 'discover']);
      expect(discoverHelpRes.exitCode).toBe(0);
      expect(discoverHelpRes.stdout).toContain('web2mcp discover <url>');
      expect(discoverHelpRes.stdout).toContain('--allow-localhost');

      const lsRes = await runCli([`--data-dir=${cliDataDir}`, 'ls', '--json']);
      expect(lsRes.exitCode).toBe(0);
      const lsJson = JSON.parse(lsRes.stdout) as Array<{ slug: string }>;
      expect(lsJson.map((r) => r.slug)).toEqual(['cleanup-shop']);

      const statusRes = await runCli(['status', '--json', 'cleanup-shop', `--data-dir=${cliDataDir}`]);
      expect(statusRes.exitCode).toBe(0);
      const statusJson = JSON.parse(statusRes.stdout) as { slug: string; version: number };
      expect(statusJson).toMatchObject({ slug: 'cleanup-shop', version: 1 });

      const mcpSlugRes = await runCli(['mcp', 'cleanup-shop', '--print-config', `--data-dir=${cliDataDir}`]);
      expect(mcpSlugRes.exitCode).toBe(0);
      const mcpSlugJson = JSON.parse(mcpSlugRes.stdout) as {
        slug: string;
        url: string;
        npx?: { mcpServers: Record<string, { command: string; args: string[] }> };
        local: { mcpServers: Record<string, { command: string; args: string[] }> };
      };
      expect(mcpSlugJson.slug).toBe('cleanup-shop');
      expect(mcpSlugJson.url).toBe(`${baseUrl}/lab/shop`);
      expect(mcpSlugJson.npx === undefined).toBe(!NPM_PACKAGE_PUBLISHED);
      expect(mcpSlugJson.local.mcpServers['web2mcp-cleanup-shop']?.command).toBe('node');
    }, 60000);
  });

  describe('Visual Picker Nudge Overlay', () => {
    it('handles web2mcp:picker-nudge (parent/child/undo) and emits canExpandParent, canNarrowChild, and historyDepth', async () => {
      webApp.setLabVersion('shop', 'v1');
      const snapshot = await capturePickerSnapshot({
        url: `${baseUrl}/lab/shop`,
        allowLocalhost: true,
      });
      expect(snapshot.sanitizedHtml).toContain('web2mcp:picker-nudge');
      expect(snapshot.sanitizedHtml).toContain('canExpandParent');
      expect(snapshot.sanitizedHtml).toContain('canNarrowChild');
      expect(snapshot.sanitizedHtml).toContain('historyDepth');

      const env = getHeadlessEnvironmentStatus();
      expect(env.ready).toBe(true);
      const moduleName = 'playwright-core';
      const pw = (await import(moduleName)) as PlaywrightModule;
      browser = await pw.chromium.launch({
        headless: true,
        executablePath: env.browserPath,
        args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
      });

      const harnessServer = http.createServer((_req, res) => {
        res.statusCode = 200;
        res.setHeader('content-type', 'text/html; charset=utf-8');
        res.end(`<!doctype html><html><body><iframe id="picker" sandbox="allow-scripts" style="width:1000px;height:700px;"></iframe><script>
          window.__events = [];
          window.addEventListener('message', (e) => {
            if (e.data && e.data.type === 'web2mcp:picker-select') {
              window.__events.push(e.data);
            }
          });
        </script></body></html>`);
      });
      let harnessUrl = '';
      await new Promise<void>((resolve) => {
        harnessServer.listen(0, '127.0.0.1', () => {
          const addr = harnessServer.address();
          if (addr && typeof addr === 'object') {
            harnessUrl = `http://127.0.0.1:${addr.port}/`;
          }
          resolve();
        });
      });

      const ctx = await browser.newContext();
      const page = await ctx.newPage();
      try {
        await page.goto(harnessUrl, { waitUntil: 'domcontentloaded', timeout: 10000 });

        await page.evaluate((srcdoc: string) => {
          const frame = document.getElementById('picker') as HTMLIFrameElement;
          frame.srcdoc = srcdoc;
        }, snapshot.sanitizedHtml);

        const frame = page.frameLocator('#picker');
        await frame.locator('.product-link').first().waitFor({ state: 'visible', timeout: 10000 });
        await frame.locator('.product-link').first().click();

        await page.waitForFunction(() => (window as unknown as { __events: unknown[] }).__events.length >= 1, undefined, { timeout: 5000 });

        await page.evaluate(() => {
          const frameEl = document.getElementById('picker') as HTMLIFrameElement;
          frameEl.contentWindow?.postMessage({ type: 'web2mcp:picker-nudge', direction: 'parent' }, '*');
        });
        await page.waitForFunction(() => (window as unknown as { __events: unknown[] }).__events.length >= 2, undefined, { timeout: 5000 });

        await page.evaluate(() => {
          const frameEl = document.getElementById('picker') as HTMLIFrameElement;
          frameEl.contentWindow?.postMessage({ type: 'web2mcp:picker-nudge', direction: 'child' }, '*');
        });
        await page.waitForFunction(() => (window as unknown as { __events: unknown[] }).__events.length >= 3, undefined, { timeout: 5000 });

        await page.evaluate(() => {
          const frameEl = document.getElementById('picker') as HTMLIFrameElement;
          frameEl.contentWindow?.postMessage({ type: 'web2mcp:picker-nudge', direction: 'undo' }, '*');
        });
        await page.waitForFunction(() => (window as unknown as { __events: unknown[] }).__events.length >= 4, undefined, { timeout: 5000 });

        const events = await page.evaluate(
          () => (window as unknown as {
            __events: Array<{
              tag: string;
              selector: string;
              canExpandParent: boolean;
              canNarrowChild: boolean;
              historyDepth: number;
            }>;
          }).__events,
        );

        expect(events[0].tag).toBe('a');
        expect(events[0].canExpandParent).toBe(true);
        expect(events[0].canNarrowChild).toBe(false);
        expect(events[0].historyDepth).toBe(0);

        expect(events[1].tag).toBe('h2');
        expect(events[1].selector).not.toBe(events[0].selector);
        expect(events[1].canExpandParent).toBe(true);
        expect(events[1].canNarrowChild).toBe(true);
        expect(events[1].historyDepth).toBe(1);

        expect(events[2].tag).toBe('a');
        expect(events[2].selector).toBe(events[0].selector);
        expect(events[2].historyDepth).toBe(2);

        expect(events[3].tag).toBe('h2');
        expect(events[3].selector).toBe(events[1].selector);
        expect(events[3].historyDepth).toBe(1);
      } finally {
        await ctx.close();
        await new Promise<void>((resolve) => harnessServer.close(() => resolve()));
      }
    }, 30000);
  });
});
