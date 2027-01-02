import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildPrintConfig, installMcpClientConfig } from '../src/cli/clientInstaller.js';
import { buildMcpClientConfigs } from '../src/server/mcp/mcpServerFactory.js';
import { createBlueprintStore } from '../src/server/store/blueprintStore.js';
import { commandLine } from '../src/shared/commands.js';
import { buildDefaultMcpConfigs } from '../src/web/api/client.js';

const npm = vi.hoisted(() => ({ published: false }));
vi.mock('../src/shared/npmPackage.js', () => ({
  NPM_PACKAGE_NAME: 'unlatch',
  get NPM_PACKAGE_PUBLISHED() {
    return npm.published;
  },
}));

const actual = await vi.importActual<typeof import('../src/shared/npmPackage.js')>('../src/shared/npmPackage.js');
const url = 'https://shop.example/';
const dataDir = path.join(os.tmpdir(), 'web2mcp-npm-test');
const install = () =>
  installMcpClientConfig({
    client: 'cursor',
    slug: 'books',
    mode: 'instant',
    siteUrl: url,
    dataDir,
    dryRun: true,
    configPath: path.join(dataDir, 'mcp.json'),
  });
const configs = () => buildMcpClientConfigs('books', 'http://127.0.0.1:4321', dataDir, { siteUrl: url, codeMode: true });
const studio = () => buildDefaultMcpConfigs('books', 'http://127.0.0.1:4321', url);
const printed = () => buildPrintConfig('web2mcp-books', '/app/dist/cli/index.js', ['mcp', url]);
const local = { command: 'node', args: ['/app/dist/cli/index.js', 'mcp', url] };

afterEach(() => {
  npm.published = false;
});

describe('while unlatch is not on npm', () => {
  it('installs the instant mode through this installation', async () => {
    const { entry } = await install();
    const args = entry.args as string[];
    const at = args.indexOf('mcp');
    expect(args.slice(at)).toEqual(['mcp', url, '--slug', 'books', '--data-dir', path.resolve(dataDir)]);
    expect(args[at - 1]).toMatch(/cli[\\/]index\.(js|ts)$/);
    expect(args).not.toContain('web2mcp');
    expect(args).not.toContain('unlatch');
  });

  it('gives the server an instant command that runs this installation', () => {
    const { instantCommand, stdioCommand } = configs();
    expect(instantCommand).toEqual({
      command: stdioCommand.command,
      args: [
        ...stdioCommand.args.slice(0, stdioCommand.args.indexOf('serve-mcp')),
        'mcp',
        url,
        '--data-dir',
        path.resolve(dataDir),
        '--code-mode',
      ],
    });
  });

  it('lets Studio fall back to the linked web2mcp command', () => {
    expect(studio().instantCommand).toEqual({ command: 'web2mcp', args: ['mcp', url] });
    expect(studio().claudeDesktop).toEqual({
      mcpServers: { 'web2mcp-books': { command: 'web2mcp', args: ['serve-mcp', 'books'] } },
    });
  });

  it('prints only the local client config', () => {
    expect(printed()).toEqual({ local: { mcpServers: { 'web2mcp-books': local } } });
  });
});

describe('once unlatch is on npm', () => {
  const npx = (...rest: string[]) => ({ command: 'npx', args: ['-y', 'unlatch', 'mcp', url, ...rest] });

  it('installs the instant mode with npx', async () => {
    npm.published = true;
    expect((await install()).entry).toEqual(npx('--slug', 'books', '--data-dir', path.resolve(dataDir)));
  });

  it('gives the server an npx instant command', () => {
    npm.published = true;
    expect(configs().instantCommand).toEqual(npx('--code-mode'));
  });

  it('lets Studio fall back to npx', () => {
    npm.published = true;
    expect(studio().instantCommand).toEqual(npx());
    expect(studio().claudeDesktop).toEqual({
      mcpServers: { 'web2mcp-books': { command: 'npx', args: ['-y', 'unlatch', 'serve-mcp', 'books'] } },
    });
  });

  it('prints the npx and the local client config', () => {
    npm.published = true;
    expect(printed()).toEqual({
      npx: { mcpServers: { 'web2mcp-books': npx() } },
      local: { mcpServers: { 'web2mcp-books': local } },
    });
  });
});

describe('the npm package', () => {
  it('is called unlatch and has both commands', () => {
    const pkg = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8'));
    const lock = JSON.parse(fs.readFileSync(path.resolve('package-lock.json'), 'utf8'));
    expect(pkg.name).toBe('unlatch');
    expect(actual.NPM_PACKAGE_NAME).toBe('unlatch');
    expect(lock.name).toBe('unlatch');
    expect(lock.packages[''].name).toBe('unlatch');
    for (const bin of [pkg.bin, lock.packages[''].bin]) {
      expect(bin.web2mcp).toBeDefined();
      expect(bin.unlatch).toBe(bin.web2mcp);
    }
  });

  it.runIf(!actual.NPM_PACKAGE_PUBLISHED)('has a README that installs from source', () => {
    const readme = fs.readFileSync(path.resolve('README.md'), 'utf8');
    expect(readme).not.toMatch(
      /\bnpx\s+(-y\s+)?(web2mcp|unlatch)\b|\bnpm\s+(install|i)\s+(-g\s+)?(web2mcp|unlatch)\b/,
    );
    expect(readme).toContain('git clone https://github.com/ccsa-student/web2mcp.git');
  });
});

describe('a command shown to copy', () => {
  it('quotes what a shell would split', () => {
    expect(
      commandLine({
        command: 'node',
        args: ['/Users/a/Application Support/index.js', 'mcp', 'https://shop.example/?a=1&b=2', '--data-dir', 'C:\\data'],
      }),
    ).toBe('node "/Users/a/Application Support/index.js" mcp "https://shop.example/?a=1&b=2" --data-dir C:\\data');
  });
  it('keeps a shell from expanding what is in a URL', () => {
    const address = 'https://x.example/odata?$top=10&a=$(echo${IFS}INJECTED)&b=`id`';
    expect(commandLine({ command: 'web2mcp', args: ['mcp', new URL(address).href] })).toBe(
      'web2mcp mcp "https://x.example/odata?%24top=10&a=%24(echo%24{IFS}INJECTED)&b=%60id%60"',
    );
  });
  it('still finds the saved site once copied and run', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'web2mcp-copy-'));
    try {
      const saved = new URL('http://127.0.0.1:9/odata?$filter=b&q=`id`').href;
      const now = new Date().toISOString();
      await createBlueprintStore(dir).saveSite({
        id: 'site_odata',
        slug: 'second',
        name: 'OData',
        url: saved,
        origin: new URL(saved).origin,
        description: '',
        status: 'healthy',
        version: 1,
        tools: [],
        createdAt: now,
        updatedAt: now,
      });
      const line = commandLine({
        command: process.execPath,
        args: ['--import', 'tsx', path.resolve('src/cli/index.ts'), 'mcp', saved, '--data-dir', dir, '--print-config'],
      });
      expect(JSON.parse(execSync(line, { encoding: 'utf8', stdio: 'pipe' }))).toMatchObject({
        slug: 'second',
        url: saved,
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
