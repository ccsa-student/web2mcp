import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { createServer } from 'vite';
import { describe, expect, it } from 'vitest';
import { resolveDefaultWebDistDir } from '../src/server/app.js';
import { buildPortableExportBundle } from '../src/server/export/portableExporter.js';
import { getDefaultDataDir } from '../src/server/store/dataDir.js';

const execFileAsync = promisify(execFile);

describe('Packaging, OS Data Dir, and Desktop App Setup', () => {
  it('resolves OS user-data directories and respects WEB2MCP_DATA_DIR override', () => {
    const winWithAppData = getDefaultDataDir(
      { APPDATA: 'C:\\Users\\alice\\AppData\\Roaming' },
      'win32',
      'C:\\Users\\alice',
    );
    expect(winWithAppData).toBe(path.join('C:\\Users\\alice\\AppData\\Roaming', 'web2mcp'));

    const winFallback = getDefaultDataDir({}, 'win32', 'C:\\Users\\bob');
    expect(winFallback).toBe(path.join('C:\\Users\\bob', 'AppData', 'Roaming', 'web2mcp'));

    const macDir = getDefaultDataDir({}, 'darwin', '/Users/carol');
    expect(macDir).toBe(path.join('/Users/carol', 'Library', 'Application Support', 'web2mcp'));

    const linuxWithXdg = getDefaultDataDir(
      { XDG_DATA_HOME: '/custom/share' },
      'linux',
      '/home/dave',
    );
    expect(linuxWithXdg).toBe(path.join('/custom/share', 'web2mcp'));

    const linuxFallback = getDefaultDataDir({}, 'linux', '/home/dave');
    expect(linuxFallback).toBe(path.join('/home/dave', '.local', 'share', 'web2mcp'));

    const overrideDir = getDefaultDataDir(
      { WEB2MCP_DATA_DIR: './custom-data-dir' },
      'win32',
      'C:\\Users\\alice',
    );
    expect(overrideDir).toBe(path.resolve('./custom-data-dir'));
  });

  it('resolves dist/web/index.html regardless of process.cwd()', () => {
    const originalCwd = process.cwd();
    const repoRoot = path.resolve(originalCwd);
    const expectedWebDist = path.join(repoRoot, 'dist', 'web');
    expect(fs.existsSync(path.join(expectedWebDist, 'index.html'))).toBe(true);

    const parentDir = path.dirname(repoRoot);
    process.chdir(parentDir);
    try {
      const resolved = resolveDefaultWebDistDir();
      expect(path.resolve(resolved)).toBe(path.resolve(expectedWebDist));
    } finally {
      process.chdir(originalCwd);
    }
  });

  it('serves the source files of Studio in development', async () => {
    const vite = await createServer({ configFile: path.resolve('vite.config.ts'), server: { port: 0 }, logLevel: 'silent' });
    try {
      await vite.listen();
      const response = await fetch(new URL('/api/client.ts', vite.resolvedUrls!.local[0]));
      expect(response.status).toBe(200);
      expect(await response.text()).toContain('export const api');
    } finally {
      await vite.close();
    }
  }, 30000);

  it('documents --open and OS user-data dir in web2mcp serve --help', async () => {
    const cliPath = path.resolve(process.cwd(), 'dist', 'cli', 'index.js');
    expect(fs.existsSync(cliPath)).toBe(true);

    const { stdout } = await execFileAsync(process.execPath, [cliPath, 'serve', '--help']);
    expect(stdout).toContain('--open');
    expect(stdout).toContain('OS user-data dir');
  });

  it('says in web2mcp invoke --help where to answer and what the exit codes mean', async () => {
    const cliPath = path.resolve(process.cwd(), 'dist', 'cli', 'index.js');
    const { stdout } = await execFileAsync(process.execPath, [cliPath, 'invoke', '--help']);
    expect(stdout).toContain('in Studio under Requests');
    expect(stdout).toContain('must be running on the same data folder');
    expect(stdout).toContain('0 accepted, 2 any other state (also still waiting), 1 error');
  });

  it('contains valid npm packaging metadata and line-1 shebang on compiled CLI', () => {
    const repoRoot = path.resolve(process.cwd());
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
      bin?: Record<string, string>;
      files?: string[];
      optionalDependencies?: Record<string, string>;
    };

    expect(pkg.bin?.web2mcp).toBe('./dist/cli/index.js');
    expect(pkg.files).toEqual(
      expect.arrayContaining(['dist/cli', 'dist/server', 'dist/shared', 'dist/web', 'README.md', 'AGENTS.md']),
    );
    expect(pkg.optionalDependencies?.['playwright-core']).toBeTruthy();

    const cliContent = fs.readFileSync(path.join(repoRoot, 'dist', 'cli', 'index.js'), 'utf8');
    const firstLine = cliContent.split(/\r?\n/, 1)[0];
    expect(firstLine).toBe('#!/usr/bin/env node');
  });

  it('puts the credits of web2mcp into an exported server, and into its image', () => {
    const now = new Date().toISOString();
    const { files } = buildPortableExportBundle({
      id: 'site',
      slug: 'shop',
      name: 'Shop',
      url: 'https://shop.example/',
      origin: 'https://shop.example',
      description: '',
      status: 'healthy',
      version: 1,
      tools: [],
      createdAt: now,
      updatedAt: now,
    });
    const contentOf = (name: string) => files.find((file) => file.path === name)?.content;
    const credits = fs.readFileSync(path.resolve('NOTICE'), 'utf8').replace(/\r/g, '').trim();

    expect(contentOf('NOTICE')).toContain(credits);
    expect(contentOf('Dockerfile')).toMatch(/^COPY .*\bNOTICE\b/m);
  });

  it('includes Electron desktop package, tsconfig, and multi-OS electron-builder config', () => {
    const repoRoot = path.resolve(process.cwd());
    const desktopPkgPath = path.join(repoRoot, 'desktop', 'package.json');
    const desktopTsconfigPath = path.join(repoRoot, 'desktop', 'tsconfig.json');
    const builderConfigPath = path.join(repoRoot, 'desktop', 'electron-builder.yml');

    expect(fs.existsSync(desktopPkgPath)).toBe(true);
    expect(fs.existsSync(desktopTsconfigPath)).toBe(true);
    expect(fs.existsSync(builderConfigPath)).toBe(true);

    const desktopPkg = JSON.parse(fs.readFileSync(desktopPkgPath, 'utf8')) as {
      dependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
    };
    expect(desktopPkg.dependencies).toMatchObject({
      '@modelcontextprotocol/sdk': expect.any(String),
      cheerio: expect.any(String),
      cors: expect.any(String),
      'electron-updater': expect.any(String),
      express: expect.any(String),
      zod: expect.any(String),
    });
    expect(desktopPkg.optionalDependencies?.['playwright-core']).toBeTruthy();

    const builderRaw = fs.readFileSync(builderConfigPath, 'utf8');
    expect(builderRaw).toContain('nsis');
    expect(builderRaw).toContain('dmg');
    expect(builderRaw).toContain('AppImage');
    expect(builderRaw).toContain('ccsa-student');

    const mainTsRaw = fs.readFileSync(path.join(repoRoot, 'desktop', 'src', 'main.ts'), 'utf8');
    expect(mainTsRaw).toContain('update-available');
    expect(mainTsRaw).toContain('update-downloaded');
    expect(mainTsRaw).toContain('dialog.showMessageBox');
    expect(mainTsRaw).toContain('quitAndInstall');
  });
});
