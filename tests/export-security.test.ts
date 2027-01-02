import { spawn, type ChildProcess } from 'node:child_process';
import fsp from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { writePortableExportToDir } from '../src/server/export/portableExporter.js';

const NOW = '2026-12-31T12:00:00.000Z';
const modules = path.resolve(createRequire(import.meta.url).resolve('vitest/package.json'), '..', '..');
const running: ChildProcess[] = [];
let outDir = '';

beforeAll(async () => {
  outDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'unlatch-export-security-'));
  await writePortableExportToDir(
    {
      id: 'site',
      slug: 'shop',
      name: 'Shop',
      url: 'https://shop.example/',
      origin: 'https://shop.example',
      description: '',
      status: 'healthy',
      version: 1,
      tools: [],
      createdAt: NOW,
      updatedAt: NOW,
    },
    outDir,
  );
  await fsp.symlink(modules, path.join(outDir, 'node_modules'), 'junction');
});

afterEach(() => {
  for (const child of running.splice(0)) child.kill();
});

afterAll(async () => {
  await fsp.unlink(path.join(outDir, 'node_modules'));
  await fsp.rm(outDir, { recursive: true, force: true });
});

const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });

async function start(env: Record<string, string>, args: string[] = []) {
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(outDir, 'server.mjs'), '--http', '--port', String(port), ...args], {
    cwd: outDir,
    env: { ...getDefaultEnvironment(), ...env },
  });
  running.push(child);
  let log = '';
  const code = await new Promise<number | null>((resolve) => {
    child.stderr.on('data', (chunk) => {
      log += chunk;
      if (log.includes('listening on')) resolve(null);
    });
    child.on('close', resolve);
  });
  return { port, code, log };
}

function send(port: number, headers: Record<string, string> = {}, method = 'POST', route = '/mcp') {
  return new Promise<{ status: number; allowOrigin?: string }>((resolve, reject) => {
    const request = http.request(
      {
        host: '127.0.0.1',
        port,
        path: route,
        method,
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      },
      (response) => {
        response.resume();
        resolve({ status: response.statusCode!, allowOrigin: response.headers['access-control-allow-origin'] });
      },
    );
    request.on('error', reject);
    request.end(method === 'POST' ? JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) : undefined);
  });
}

describe('An exported server guards its HTTP door as the app does', () => {
  it.each<[string, Record<string, string>, string[]]>([
    ['HOST', { HOST: '0.0.0.0' }, []],
    ['--host', {}, ['--host', '0.0.0.0']],
    ['a blank token', { HOST: '0.0.0.0', UNLATCH_API_TOKEN: '  ' }, []],
  ])('does not open to the network without a token: %s', async (_, env, args) => {
    const { code, log } = await start(env, args);
    expect(code).toBe(1);
    expect(log).toContain('without a token');
    expect(log).toContain('UNLATCH_API_TOKEN');
    expect(log).toContain('UNLATCH_ALLOW_UNAUTHENTICATED_REMOTE=true');
  });

  it('opens to the network with a token, and asks for it', async () => {
    const { port, code } = await start({ HOST: '0.0.0.0', UNLATCH_API_TOKEN: 's3cret' });
    expect(code).toBeNull();
    const auth = { authorization: 'Bearer s3cret' };
    expect((await send(port)).status).toBe(401);
    expect((await send(port, { authorization: 'Bearer wrong' })).status).toBe(401);
    expect((await send(port, auth)).status).toBe(200);
    expect((await send(port, { 'x-api-key': 's3cret' })).status).toBe(200);
    expect((await send(port, { ...auth, host: 'server.lan' })).status).toBe(200);
    expect((await send(port, { ...auth, origin: 'http://evil.example' })).status).toBe(403);
    expect((await send(port, { origin: 'http://localhost:5173' }, 'OPTIONS')).status).toBe(204);
    expect((await send(port, {}, 'GET', '/health')).status).toBe(200);
  });

  it('opens to the network without a token only when told to', async () => {
    const { port, code } = await start({ HOST: '0.0.0.0', UNLATCH_ALLOW_UNAUTHENTICATED_REMOTE: 'true' });
    expect(code).toBeNull();
    expect((await send(port)).status).toBe(200);
  });

  it('refuses foreign Host and Origin headers on this computer', async () => {
    const { port } = await start({});
    expect((await send(port)).status).toBe(200);
    expect((await send(port, { host: 'localhost:9' })).status).toBe(200);
    expect((await send(port, { host: '[::1]:9' })).status).toBe(200);
    expect((await send(port, { host: 'evil.example' })).status).toBe(403);
    expect((await send(port, { host: 'evil.example' }, 'GET', '/health')).status).toBe(403);
    expect((await send(port, { origin: 'http://evil.example' })).status).toBe(403);
    expect((await send(port, { origin: 'https://localhost' })).status).toBe(403);
    expect((await send(port, { origin: 'http://evil.example' }, 'OPTIONS')).status).toBe(403);
    expect(await send(port, { origin: 'http://localhost:5173' })).toEqual({
      status: 200,
      allowOrigin: 'http://localhost:5173',
    });
  });

  it('accepts the extra hosts and origins that are set', async () => {
    const { port } = await start({
      UNLATCH_ALLOWED_HOSTS: 'My.Lan, other.lan',
      UNLATCH_ALLOWED_ORIGINS: 'https://app.example',
    });
    expect((await send(port, { host: 'my.lan:4321' })).status).toBe(200);
    expect((await send(port, { host: 'third.lan' })).status).toBe(403);
    expect((await send(port, { origin: 'https://app.example' })).status).toBe(200);
  });

  it('asks for no token over stdio', async () => {
    const client = new Client({ name: 'export-security', version: '1.0.0' });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [path.join(outDir, 'server.mjs'), '--stdio'],
        env: { ...getDefaultEnvironment(), HOST: '0.0.0.0' },
        stderr: 'pipe',
      }),
    );
    await client.ping();
    await client.close();
  });
});
