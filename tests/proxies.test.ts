import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { connectsDirectly, parseProxyLines, toProxies } from '../src/server/proxy/proxyList.js';
import {
  NoProxyError,
  proxyFetch,
  proxyOverview,
  throughPool,
  useProxies,
} from '../src/server/proxy/proxyPool.js';
import {
  noteFailure,
  notePick,
  noteTunnel,
  rankProxies,
  type ProxyHealth,
} from '../src/server/proxy/proxyRotation.js';
import { createBlueprintStore } from '../src/server/store/blueprintStore.js';
import type { AppSettings, ProxySettings, StoredProxy } from '../src/shared/types.js';
import { startLocalProxy, type LocalProxy, type LocalProxyOptions } from './helpers/localProxy.js';

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'web2mcp-proxies-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

async function listen(server: net.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => {
    if (server instanceof http.Server) server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return (server.address() as net.AddressInfo).port;
}

interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  remotePort?: number;
}

type Answer = { status?: number; type?: string; body?: string; headers?: Record<string, string> };

async function startSite(answer: (req: Seen) => Answer = () => ({})): Promise<{ port: number; requests: Seen[] }> {
  const requests: Seen[] = [];
  const server = http.createServer((req, res) => {
    const seen = { method: req.method!, url: req.url!, headers: req.headers, remotePort: req.socket.remotePort };
    requests.push(seen);
    const { status = 200, type = 'text/html', body = PAGE, headers } = answer(seen);
    res.writeHead(status, { 'content-type': type, ...headers }).end(body);
  });
  return { port: await listen(server), requests };
}

const PAGE = `<html><head><title>Lamp shop</title></head><body><ul>${['Lamp', 'Desk', 'Chair', 'Shelf']
  .map((name, at) => `<li class="item"><a class="name" href="/items/${at}">${name}</a><span class="price">$${at + 4}.00</span></li>`)
  .join('')}</ul></body></html>`;

async function startProxies(count: number, options: LocalProxyOptions = {}): Promise<LocalProxy[]> {
  const proxies = await Promise.all(Array.from({ length: count }, () => startLocalProxy(options)));
  for (const proxy of proxies) cleanups.push(() => proxy.close());
  return proxies;
}

function parsed(text: string): StoredProxy[] {
  const result = parseProxyLines(text);
  if ('errors' in result) throw new Error(JSON.stringify(result.errors));
  return result.proxies;
}

const listOf = (proxies: LocalProxy[]) => parsed(proxies.map(({ url }) => url).join('\n'));
const settingsWith = (list: StoredProxy[], direct: string[] = []): ProxySettings => ({ enabled: true, direct, list });

function pool(proxies: ProxySettings | undefined, labOrigin?: string): void {
  cleanups.push(useProxies({ store: { getSettings: async () => ({ proxies }) as AppSettings }, labOrigin }));
}

const healthOf = (proxies: ProxySettings) => proxyOverview(proxies).proxies;
const names = (letters: string) => toProxies(parsed([...letters].map((letter) => `${letter}.example:80`).join('\n')));

describe('Proxy pool', () => {
  it('reads the usual ways to write a proxy', () => {
    const lines = [
      'http://u:p%40x@h.example:8000',
      '',
      '  h.example:8000  ',
      'h.example:8000:u:a:b@%',
      'https://h.example',
      '127.0.0.1:8901\r',
      'http://KEY:@h.example:1',
      '[::1]:8901',
    ];
    const proxies = parsed(lines.join('\n'));
    expect(proxies.map(({ id: _, ...rest }) => rest)).toEqual([
      { server: 'http://h.example:8000', username: 'u', password: 'p@x' },
      { server: 'http://h.example:8000' },
      { server: 'http://h.example:8000', username: 'u', password: 'a:b@%' },
      { server: 'https://h.example:443' },
      { server: 'http://127.0.0.1:8901' },
      { server: 'http://h.example:1', username: 'KEY' },
      { server: 'http://[::1]:8901' },
    ]);
    const expected = crypto.createHash('sha256').update('http://h.example:8000\nu').digest('hex').slice(0, 12);
    expect([proxies[0].id, proxies[2].id]).toEqual([expected, expected]);
    expect(toProxies(proxies).map(({ label, isLoopback }) => `${label} ${isLoopback}`)).toEqual([
      '1 · h.example:8000 false',
      '2 · h.example:8000 false',
      '3 · h.example:8000 false',
      '4 · h.example:443 false',
      '5 · 127.0.0.1:8901 true',
      '6 · h.example:1 false',
      '7 · [::1]:8901 true',
    ]);
  });

  it('names wrong lines without repeating them', () => {
    const text = [
      'socks5://u:SECRET1@h:1',
      'good.example:80',
      'http://169.254.169.254:80',
      'http://h:1/path?SECRET2',
      'http://u:SECRET%@h:1',
      'u:SECRET@h.example:99999',
      'http://:SECRET@h:1',
      'http://[::ffff:169.254.1.1]:80',
      'http://2852039166:80',
      'http://h:0',
      `h:1:u:${'SECRET'.repeat(90)}`,
      'ftp://SECRET:1',
    ].join('\n');
    const result = parseProxyLines(text) as { errors: { line: number; reason: string }[] };
    expect(result).not.toHaveProperty('proxies');
    expect(result.errors.map(({ line }) => line)).toEqual([1, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(result.errors[0].reason).toBe('SOCKS is not supported');
    expect(result.errors.every(({ reason }) => reason.length > 0)).toBe(true);
    expect(JSON.stringify(result)).not.toContain('SECRET');
    const tooMany = Array.from({ length: 51 }, (_, at) => `h${at}.example:80`).join('\n\n');
    expect(parseProxyLines(tooMany)).toEqual({ errors: [{ line: 101, reason: 'More than 50 proxies' }] });
    const startedAt = Date.now();
    const flood = parseProxyLines('x\n'.repeat(1_000_000)) as { errors: unknown[] };
    expect(flood.errors).toHaveLength(51);
    expect(Date.now() - startedAt).toBeLessThan(1000);
  });

  it('matches hosts that connect directly', () => {
    const direct = ['shop.example'];
    const hosts = ['shop.example', 'WWW.shop.example', 'shop.example.', 'badshop.example', 'shop.example.org'];
    expect(hosts.map((host) => connectsDirectly(host, direct))).toEqual([true, true, true, false, false]);
  });

  it('takes turns', () => {
    const proxies = names('abc');
    const health = new Map<string, ProxyHealth>();
    const pick = (keep?: string) => {
      const [first] = rankProxies(proxies, health, { now: 1000, keep });
      notePick(health, first.key, 1000);
      return first.label;
    };
    const picks = Array.from({ length: 6 }, () => pick());
    expect(picks).toEqual([...proxies, ...proxies].map(({ label }) => label));
    expect(pick(proxies[2].key)).toBe(proxies[2].label);
    expect(health.get(proxies[2].key)).toMatchObject({ visits: 3, lastUsedAt: 1000 });
  });

  it('keeps a login on one proxy', () => {
    const proxies = names('abcd');
    const hosts = Array.from({ length: 20 }, (_, at) => `shop${at}.example`);
    const first = (list: typeof proxies, loginHost: string, health = new Map<string, ProxyHealth>(), now = 0) =>
      rankProxies(list, health, { now, loginHost })[0].id;
    const chosen = hosts.map((host) => first(proxies, host));
    expect(new Set(chosen).size).toBeGreaterThan(1);
    expect(hosts.map((host) => first([...proxies].reverse(), `www.${host}`))).toEqual(chosen);
    const left = proxies.filter(({ id }) => id !== chosen[0]);
    hosts.forEach((host, at) => {
      if (chosen[at] !== chosen[0]) expect(first(left, host)).toBe(chosen[at]);
    });
    const health = new Map<string, ProxyHealth>();
    const { key } = proxies.find(({ id }) => id === chosen[0])!;
    const [, second] = rankProxies(proxies, health, { now: 0, loginHost: hosts[0] });
    noteFailure(health, key, 'refused', 0, 0);
    expect(first(proxies, hosts[0], health, 29_999)).toBe(second.id);
    expect(first(proxies, hosts[0], health, 30_000)).toBe(chosen[0]);
  });

  it('pauses longer each time', () => {
    const health = new Map<string, ProxyHealth>();
    let now = 0;
    const pauses = Array.from({ length: 7 }, () => {
      noteFailure(health, 'a', 'timeout', now, now);
      const seconds = (health.get('a')!.pausedUntil! - now) / 1000;
      now = health.get('a')!.pausedUntil!;
      return seconds;
    });
    expect(pauses).toEqual([30, 60, 120, 240, 480, 600, 600]);
    noteTunnel(health, 'a');
    expect(health.get('a')).toMatchObject({ failures: 0 });
    expect(health.get('a')!.lastProblem).toBeUndefined();
    for (let at = 0; at < 10; at++) noteFailure(health, 'a', 'refused', now, now + at);
    expect(health.get('a')).toMatchObject({ failures: 1, pausedUntil: now + 30_000, lastProblem: 'refused' });
    noteFailure(health, 'b', 'unreachable', now, now);
    expect(health.get('b')).toMatchObject({ failures: 0, lastProblem: 'unreachable' });
    expect(health.get('b')!.pausedUntil).toBeUndefined();
    const [old, renewed] = ['one', 'two'].map((password) => toProxies(parsed(`h.example:1:u:${password}`))[0]);
    expect(renewed.id).toBe(old.id);
    expect(renewed.key).not.toBe(old.key);
    expect(old.key).not.toContain('one');
  });

  it('stores secrets encrypted', async () => {
    const dir = tempDir();
    const store = createBlueprintStore(dir);
    const add = (line: string) =>
      store.updateProxies((current) => ({ ...current, enabled: true, list: [...current.list, ...parsed(line)] }));
    await Promise.all([add('h.example:1:MARKERUSER:MARKER:é@%'), add('other.example:2')]);
    await store.updateSettings({ maxRetries: 1 });
    const { proxies, maxRetries } = await store.getSettings();
    expect(maxRetries).toBe(1);
    expect(proxies).toMatchObject({ enabled: true, direct: [] });
    expect(proxies!.list).toHaveLength(2);
    expect(proxies!.list).toContainEqual({
      id: expect.any(String),
      server: 'http://h.example:1',
      username: 'MARKERUSER',
      password: 'MARKER:é@%',
    });
    for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
      if (entry.isFile()) expect(fs.readFileSync(path.join(entry.parentPath, entry.name), 'utf8')).not.toContain('MARKER');
    }
    expect(await store.getPublicSettings()).not.toHaveProperty('proxies');
    expect((await createBlueprintStore(tempDir()).getSettings()).proxies).toBeUndefined();
  });

  it('encrypts a login written into the file by hand', async () => {
    const dir = tempDir();
    const file = path.join(dir, 'settings.json');
    const list = [{ id: 'x', server: 'http://h.example:1', username: 'MARKERUSER', password: 'MARKERPASS' }];
    fs.writeFileSync(file, JSON.stringify({ proxies: { enabled: true, direct: [], list } }));
    expect((await createBlueprintStore(dir).getSettings()).proxies!.list).toEqual(list);
    expect(fs.readFileSync(file, 'utf8')).not.toContain('MARKER');
  });

  describe('Tunnels', () => {
    const visit = (url: string) =>
      throughPool({ url: new URL(url), isLoopback: false, hasLogin: false }, (proxy) => proxyFetch(proxy!)(url));

    it('opens a tunnel or says why not', async () => {
      const site = await startSite();
      const [proxy] = await startProxies(1, { login: 'demo:p@:%é', routes: { 'shop.example:80': site.port } });
      const line = `127.0.0.1:${proxy.port}:demo:p@:%é`;
      pool(settingsWith(parsed(line)));
      const response = await visit('http://shop.example/');
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(PAGE);
      expect(proxy.tunnels).toEqual(['shop.example:80']);
      expect(site.requests).toHaveLength(1);
      expect(site.requests[0].headers).not.toHaveProperty('proxy-authorization');

      const failure = async (text: string) => {
        const own = settingsWith(parsed(text));
        pool(own);
        const startedAt = Date.now();
        const err = await visit('http://shop.example/').catch((caught: unknown) => caught);
        expect(err).toBeInstanceOf(NoProxyError);
        expect((err as Error).cause).toBeUndefined();
        expect((err as Error).message).not.toMatch(/127\.0\.0\.1|:\d/);
        return { problem: healthOf(own)[0].lastProblem, ms: Date.now() - startedAt, message: (err as Error).message };
      };
      expect(await failure(line.replace('demo:p', 'demo:wrong'))).toMatchObject({ problem: 'login' });
      proxy.mode = 'bad gateway';
      expect(await failure(line)).toMatchObject({
        problem: 'unreachable',
        message: '1 proxy could not reach this site.',
      });
      proxy.mode = 'silent';
      const silent = await failure(line);
      expect(silent.problem).toBe('timeout');
      expect(silent.ms).toBeLessThan(7000);
      const [stopped] = await startProxies(1);
      await stopped.stop();
      const refused = await failure(`127.0.0.1:${stopped.port}`);
      expect(refused.problem).toBe('refused');
      expect(refused.message).toMatch(/^No proxy works right now \(1 paused\)\. Next try in \d+ s\.$/);
      expect(site.requests).toHaveLength(1);
    }, 30000);

    it('starts encryption inside the tunnel', async () => {
      const received: Buffer[] = [];
      const port = await listen(
        net.createServer((socket) => {
          socket.on('error', () => undefined);
          socket.once('data', (data: Buffer) => {
            received.push(data);
            socket.destroy();
          });
        }),
      );
      const proxies = await startProxies(1, { routes: { 'shop.example:443': port } });
      pool(settingsWith(listOf(proxies)));
      await expect(visit('https://shop.example/private-path')).rejects.toThrow();
      expect(received[0][0]).toBe(0x16);
      const text = Buffer.concat(received).toString('latin1');
      expect(text).toContain('shop.example');
      expect(text).not.toContain('private-path');
    });

    it('never goes out when the settings cannot be read', async () => {
      cleanups.push(
        useProxies({
          store: {
            getSettings: async () => {
              throw new Error('MARKER');
            },
          },
        }),
      );
      const err = await visit('http://shop.example/').catch((caught: unknown) => caught);
      expect(err).toBeInstanceOf(NoProxyError);
      expect((err as Error).message).toBe('The proxy settings could not be read.');
      pool({ enabled: true, direct: [], list: [] });
      await expect(visit('http://shop.example/')).rejects.toThrow('The list of proxies is empty.');
    });
  });
});
