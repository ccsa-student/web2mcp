import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import dns from 'node:dns';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, createDefaultToolExecutor } from '../src/server/app.js';
import { runActionTool } from '../src/server/discovery/actionRunner.js';
import { discoverSite } from '../src/server/discovery/discoverSite.js';
import { fetchBytes, fetchPage } from '../src/server/discovery/fetcher.js';
import { closeHeadlessBrowser } from '../src/server/discovery/headlessBrowser.js';
import { readPublished } from '../src/server/discovery/publishedSources.js';
import { createSessionRecorder } from '../src/server/discovery/sessionRecorder.js';
import { openVisibleBrowser } from '../src/server/discovery/visibleBrowser.js';
import { capturePickerSnapshot } from '../src/server/discovery/visualPicker.js';
import { createSiteGrower } from '../src/server/growth/siteGrower.js';
import { runTier25EndpointRediscovery } from '../src/server/healing/jsonHealer.js';
import { callLlmChatTurn } from '../src/server/healing/tier3LlmHealer.js';
import { connectsDirectly, parseProxyLines, toProxies } from '../src/server/proxy/proxyList.js';
import {
  NoProxyError,
  openRelay,
  proxyFetch,
  proxyOverview,
  throughPool,
  useProxies,
  withExits,
} from '../src/server/proxy/proxyPool.js';
import {
  noteAnswer,
  noteDrop,
  noteFailure,
  notePick,
  noteTunnel,
  rankProxies,
  type ProxyHealth,
} from '../src/server/proxy/proxyRotation.js';
import { createBlueprintStore } from '../src/server/store/blueprintStore.js';
import { sendDriftWebhook } from '../src/server/watchdog/webhookNotifier.js';
import type { AppSettings, ExecutionResult, ProxyOverview, ProxySettings, SiteBlueprint, StoredProxy } from '../src/shared/types.js';
import { startLocalProxy, type LocalProxy, type LocalProxyOptions } from './helpers/localProxy.js';

const PUBLIC = [{ address: '203.0.113.10', family: 4 }];
const HERE = [{ address: '127.0.0.1', family: 4 }];

const cleanups: (() => unknown)[] = [];
beforeEach(() => {
  const { lookup } = dns;
  const checked = dns.promises.lookup;
  vi.spyOn(dns.promises, 'lookup').mockImplementation((async (host: string, options: object) => {
    if (!host.endsWith('.example')) return checked(host, options);
    if (host === 'mixed.example') return [...PUBLIC, ...HERE];
    return 'family' in options || host === 'local.example' ? HERE : PUBLIC;
  }) as typeof checked);
  vi.spyOn(dns, 'lookup').mockImplementation(((host: string, options: dns.LookupAllOptions, done: Function) =>
    lookup(host.endsWith('.example') ? '127.0.0.1' : host, options, done as never)) as unknown as typeof lookup);
});
afterAll(closeHeadlessBrowser);
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
  vi.restoreAllMocks();
});

const quick = { retryDelayMs: 1, maxRetries: 0 };

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unlatch-proxies-'));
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

type Site = Awaited<ReturnType<typeof startSite>>;

interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  remotePort?: number;
}

type Answer = { status?: number; type?: string; body?: string; headers?: Record<string, string> };

async function startSite(answer: (req: Seen) => Answer | undefined = () => undefined): Promise<{ port: number; requests: Seen[]; upgrades: string[] }> {
  const requests: Seen[] = [];
  const upgrades: string[] = [];
  const server = http.createServer((req, res) => {
    const seen = { method: req.method!, url: req.url!, headers: req.headers, remotePort: req.socket.remotePort };
    requests.push(seen);
    const { status = 200, type = 'text/html', body = PAGE, headers } = answer(seen) ?? {};
    res.writeHead(status, { 'content-type': type, ...headers }).end(body);
  });
  server.on('upgrade', (req, socket) => {
    upgrades.push(req.headers.host!.split(':')[0] + req.url);
    socket.end();
  });
  return { port: await listen(server), requests, upgrades };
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

async function startSlowProxy(): Promise<{ url: string; waiting: net.Socket[] }> {
  const waiting: net.Socket[] = [];
  const server = http.createServer().on('connect', (_req, socket: net.Socket) => {
    waiting.push(socket.on('error', () => undefined).on('end', () => socket.destroy()).resume());
    cleanups.push(() => socket.destroy());
  });
  return { url: `http://127.0.0.1:${await listen(server)}`, waiting };
}

async function openRelayTo(proxyUrl: string) {
  const relay = await openRelay(toProxies(parsed(proxyUrl))[0], async (host) => ({
    url: new URL(`http://${host}/`),
    isLoopback: false,
  }));
  cleanups.push(relay.close);
  const ask = async (text: string) => {
    const client = net.connect(Number(new URL(relay.proxy.server).port), '127.0.0.1');
    client.on('error', () => undefined).resume().write(text);
    cleanups.push(() => client.destroy());
    await once(client, 'connect');
    return client;
  };
  return { ask, close: relay.close };
}

const tunnelTo = (port: number, host = 'shop.example') => `CONNECT ${host}:${port} HTTP/1.1\r\nhost: a\r\n\r\n`;
const established = 'HTTP/1.1 200 Connection Established\r\n\r\n';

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
      'http://[::]:1',
      'http://[::ffff:100.100.100.200]:1',
      'http://[64:ff9b::a9fe:a9fe]:1',
      'http://[::169.254.169.254]:1',
      '100.100.100.200:1',
      '168.63.129.16:1',
      '192.0.0.192:1',
    ].join('\n');
    const result = parseProxyLines(text) as { errors: { line: number; reason: string }[] };
    expect(result).not.toHaveProperty('proxies');
    expect(result.errors.map(({ line }) => line)).toEqual([1, ...Array.from({ length: 17 }, (_, at) => at + 3)]);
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

  it('pauses a proxy that drops three different hosts in a row', () => {
    const health = new Map<string, ProxyHealth>();
    const drop = (hosts: string[], now = 0) => {
      for (const host of hosts) noteDrop(health, 'a', host, { startedAt: now }, now);
      return health.get('a')!;
    };
    expect(drop(Array(20).fill('one')).pausedUntil).toBeUndefined();
    expect(drop(['two', 'one', 'two']).pausedUntil).toBeUndefined();
    noteAnswer(health, 'a', 'six');
    expect(drop(['three', 'four']).pausedUntil).toBeUndefined();
    expect(drop(['five'])).toMatchObject({ failures: 1, pausedUntil: 30_000, lastProblem: 'dropped' });
    expect(drop(['five', 'five'], 30_001)).toMatchObject({ failures: 1, pausedUntil: 30_000 });
  });

  it('puts a proxy last for a host that it drops every time', () => {
    const proxies = names('abc');
    const health = new Map<string, ProxyHealth>();
    const order = (host: string, now: number, options = {}) =>
      rankProxies(proxies, health, { now, host, startedAt: now, ...options }).map(({ key }) => key);
    const drop = (key: string, times: number, now: number) => {
      for (let at = 0; at < times; at++) noteDrop(health, key, 'one', { startedAt: now }, now);
    };
    for (const options of [{}, { loginHost: 'one' }]) {
      health.clear();
      const usual = order('one', 0, options);
      const [first, second, third] = usual;
      const repeated = { startedAt: 0 };
      for (let at = 0; at < 9; at++) noteDrop(health, first, 'one', repeated, 0);
      drop(first, 1, 0);
      expect(order('one', 0, options)).toEqual(usual);
      noteAnswer(health, first, 'one');
      drop(first, 2, 0);
      expect(order('one', 0, options)).toEqual(usual);
      drop(first, 1, 10);
      expect(order('one', 10, options)).toEqual([second, third, first]);
      expect(order('one', 10, { ...options, startedAt: 9 })).toEqual(usual);
      expect(order('two', 10, options)).toEqual(usual);
      expect(order('one', 30_009, options)).toEqual([second, third, first]);
      expect(order('one', 30_010, options)).toEqual(usual);
      drop(second, 3, 10);
      expect(order('one', 10, options)).toEqual([third, first, second]);
      drop(third, 3, 10);
      expect(order('one', 10, options)).toEqual(usual);
      expect([...health.values()].every(({ pausedUntil }) => pausedUntil === undefined)).toBe(true);
    }
    for (let at = 0; at < 500; at++) {
      noteDrop(health, 'a', `host${at}`, { startedAt: at }, at);
      noteAnswer(health, 'a', 'other');
    }
    expect(health.get('a')!.hosts!.size).toBe(100);
    expect(health.get('a')!.hosts!.has('host499')).toBe(true);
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

    it('never connects to a name that leads to a cloud metadata address', async () => {
      vi.spyOn(dns, 'lookup').mockImplementation(((_: string, options: dns.LookupAllOptions, done: Function) =>
        options.all ? done(null, [{ address: '64:ff9b::a9fe:a9fe', family: 6 }]) : done(null, '169.254.169.254', 4)) as never);
      const emit = vi.spyOn(net.Socket.prototype, 'emit');
      const attempts = () => emit.mock.calls.filter(([event]: unknown[]) => event === 'connectionAttempt');
      pool(settingsWith(parsed('metadata.example:80')));
      await expect(visit('http://shop.example/')).rejects.toThrow('No proxy works');
      expect(attempts()).toEqual([]);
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

describe('Visits through the pool', () => {
  const at = ({ port }: Site, host = 'shop.example', rest = '/') => `http://${host}:${port}${rest}`;
  const counts = (proxies: LocalProxy[]) => proxies.map(({ tunnels }) => tunnels.length);
  const stopAll = (proxies: LocalProxy[]) => Promise.all(proxies.map((proxy) => proxy.stop()));
  const ran = async (ok = true) => ({ ok }) as ExecutionResult;
  const session = { cookies: [], origins: [] };

  it('changes nothing while off', async () => {
    const site = await startSite();
    const [proxy] = await startProxies(1);
    for (const proxies of [undefined, { ...settingsWith(listOf([proxy])), enabled: false }]) {
      pool(proxies);
      const result = await withExits(async () => ran((await fetchPage(at(site), quick)).ok));
      expect(result).toEqual({ ok: true });
    }
    expect(site.requests).toHaveLength(2);
    expect(counts([proxy])).toEqual([0]);
  });

  it('spreads runs over the pool', async () => {
    const site = await startSite();
    const proxies = await startProxies(3);
    pool(settingsWith(listOf(proxies)));
    for (let run = 0; run < 6; run++) expect((await fetchPage(at(site), quick)).ok).toBe(true);
    await fetchBytes(at(site), { maxBytes: 100 });
    expect(site.requests).toHaveLength(7);
    expect(counts(proxies).every((count) => count >= 1)).toBe(true);
    const settings = settingsWith(listOf(proxies));
    expect(healthOf(settings).map(({ visits }) => visits)).toEqual([3, 2, 2]);
  });

  it('switches when a proxy fails, not when the site answers', async () => {
    let status = 200;
    const site = await startSite(() => ({ status }));
    const proxies = await startProxies(2);
    const settings = settingsWith(listOf(proxies));
    pool(settings);
    await proxies[0].stop();
    const result = await withExits(async () =>
      ran((await fetchPage(at(site), { ...quick, method: 'POST', body: 'a=1' })).ok),
    );
    expect(result).toMatchObject({
      ok: true,
      exits: [
        { proxy: `1 · 127.0.0.1:${proxies[0].port}`, problem: 'refused' },
        { proxy: `2 · 127.0.0.1:${proxies[1].port}` },
      ],
    });
    expect(site.requests.map(({ method }) => method)).toEqual(['POST']);

    await proxies[0].start();
    const fresh = await startProxies(2);
    pool(settingsWith(listOf(fresh)));
    status = 429;
    expect((await fetchPage(at(site), { retryDelayMs: 1, maxRetries: 2 })).statusCode).toBe(429);
    expect(site.requests).toHaveLength(4);
    expect(counts(fresh)[1]).toBe(0);
    status = 403;
    expect((await fetchPage(at(site), { retryDelayMs: 1, maxRetries: 2 })).statusCode).toBe(403);
    expect(site.requests).toHaveLength(5);
  });

  it('never goes out directly', async () => {
    const site = await startSite();
    const proxies = await startProxies(3);
    pool(settingsWith(listOf(proxies)));
    await stopAll(proxies);
    const url = at(site);
    const failed = await fetchPage(url, { retryDelayMs: 1 });
    expect(failed).toMatchObject({ ok: false, statusCode: 0, transientError: true });
    expect(failed.error).toMatch(/^No proxy works right now \(3 paused\)\. Next try in \d+ s\.$/);
    expect(await fetchPage(url, { useHeadless: true })).toMatchObject({ ok: false, transientError: true });
    await expect(fetchBytes(url, { maxBytes: 100 })).rejects.toThrow('No proxy works');
    await expect(discoverSite({ url })).rejects.toThrow('No proxy works');
    await expect(capturePickerSnapshot({ url })).rejects.toThrow('No proxy works');
    await expect(runActionTool({ url, steps: [] })).rejects.toThrow('No proxy works');
    const healed = await runTier25EndpointRediscovery({ siteUrl: url, tool: {} } as never);
    expect(healed.attempt.reason).toContain('No proxy works');
    await expect(readPublished(new URL(url).origin, {})).rejects.toThrow('No proxy works');
    pool({ enabled: true, direct: [], list: [] });
    expect((await fetchPage(url)).error).toBe('The list of proxies is empty.');
    expect(site.requests).toEqual([]);
  }, 30000);

  it('does not repair a tool because of a proxy', async () => {
    const site = await startSite();
    const proxies = await startProxies(2);
    const store = createBlueprintStore(tempDir());
    await store.updateProxies(() => settingsWith(listOf(proxies)));
    cleanups.push(useProxies({ store }));
    const found = await discoverSite({ url: at(site), useHeadless: false });
    const saved = await store.saveSite(found, { reason: 'test', source: 'discovery' });
    const [{ name }] = saved.tools;
    const execute = createDefaultToolExecutor(store);
    const works = await execute(saved, name, {}, { skipCache: true });
    expect(works).toMatchObject({ ok: true, exits: [{ proxy: `2 · 127.0.0.1:${proxies[1].port}` }] });
    await stopAll(proxies);
    const seen = site.requests.length;
    const result = await execute(saved, name, {}, { skipCache: true });
    expect(result).toMatchObject({ ok: false, errorKind: 'transient_http' });
    expect(result.healEvent).toBeUndefined();
    expect(result.error).toContain('No proxy works right now (2 paused)');
    for (const { port } of proxies) expect(result.error).not.toContain(String(port));
    expect(site.requests).toHaveLength(seen);
    const after = (await store.getSite(saved.id))!;
    expect(after.tools.map(({ fields }) => fields)).toEqual(saved.tools.map(({ fields }) => fields));
    expect(JSON.stringify(after)).not.toContain('exits');
  });

  it('keeps a login on its proxy', async () => {
    const site = await startSite();
    const proxies = await startProxies(3);
    pool(settingsWith(listOf(proxies)));
    const visit = () => fetchPage(at(site), { ...quick, headers: { cookie: 'sid=1' } });
    const used = () => counts(proxies).flatMap((count, index) => (count > 0 ? index : []));
    for (let run = 0; run < 5; run++) expect((await visit()).ok).toBe(true);
    const [home, ...others] = used();
    expect(others).toEqual([]);
    expect((await fetchPage(at(site), { ...quick, storageState: session })).ok).toBe(true);
    expect(used()).toEqual([home]);
    const page = await fetchPage(at(site), { storageState: session, useHeadless: true });
    expect(page.renderedWithHeadless).toBe(true);
    expect(used()).toEqual([home]);

    const seen = site.requests.length;
    proxies[home].mode = 'bad gateway';
    await proxies[home].stop();
    await proxies[home].start();
    expect((await visit()).error).toBe('1 proxy could not reach this site.');
    expect(site.requests).toHaveLength(seen);
    expect(used()).toEqual([home]);

    await proxies[home].stop();
    for (let run = 0; run < 3; run++) expect((await visit()).ok).toBe(true);
    expect(used()).toHaveLength(2);
  }, 30000);

  it('opens a page through one proxy', async () => {
    const site = await startSite(({ url }) => {
      if (url === '/data') return { type: 'application/json', body: '{"items":[]}' };
      if (url !== '/') return { type: url === '/app.js' ? 'text/javascript' : 'image/png', body: '' };
      return { body: '<img src="/a.png"><script src="/app.js"></script><script>fetch("/data")</script>' };
    });
    const proxies = await startProxies(3, { login: 'demo:50%25%é' });
    const list = parsed(proxies.map(({ port }) => `127.0.0.1:${port}:demo:50%25%é`).join('\n'));
    pool(settingsWith(list));
    const page = await fetchPage(at(site), { useHeadless: true });
    expect(page).toMatchObject({ ok: true, renderedWithHeadless: true });
    expect(site.requests.map(({ url }) => url).sort()).toEqual(expect.arrayContaining(['/', '/a.png', '/app.js', '/data']));
    expect(counts(proxies).filter((count) => count > 0)).toHaveLength(1);
  }, 30000);

  it('keeps localhost out', async () => {
    const local = await startSite();
    const here = at(local, '127.0.0.1');
    const site = await startSite(({ url }) =>
      url === '/leads' ? { status: 302, headers: { location: here } } : { body: `<p>shop</p><img src="${here}a.png">` },
    );
    const proxies = await startProxies(1);
    pool(settingsWith(listOf(proxies)));
    const leads = at(site, 'shop.example', '/leads');
    expect(await fetchPage(leads, { ...quick, allowLocalhost: true })).toMatchObject({ ok: true, url: here });
    expect(local.requests).toHaveLength(1);
    expect(proxies[0].tunnels).toEqual([`shop.example:${site.port}`]);
    const inBrowser = { useHeadless: true, allowLocalhost: true };
    await expect(fetchPage(leads, inBrowser)).rejects.toThrow('opened through a proxy');
    expect(await fetchPage(at(site), inBrowser)).toMatchObject({ ok: true, renderedWithHeadless: true });
    expect(local.requests).toHaveLength(1);
    expect((await fetchPage(at(local, 'local.example'), { ...quick, allowLocalhost: true })).ok).toBe(true);
    expect(proxies[0].tunnels.filter((target) => !target.startsWith('shop.example'))).toEqual([]);
    await fetchPage(at(local, 'mixed.example'), { ...quick, allowLocalhost: true });
    expect(proxies[0].tunnels.at(-1)).toBe(`mixed.example:${local.port}`);
  }, 30000);

  it('lets only the Lab through', async () => {
    const [proxy] = await startProxies(1);
    const store = createBlueprintStore(tempDir());
    await store.updateProxies(() => settingsWith(listOf([proxy])));
    const server = http.createServer();
    const port = await listen(server);
    const app = createApp({ store, baseUrl: `http://127.0.0.1:${port}` });
    cleanups.push(app.close);
    server.on('request', app.app);
    const visit = async (rest: string, options = {}) => {
      const before = proxy.tunnels.length;
      const page = await fetchPage(`http://127.0.0.1:${port}${rest}`, { ...quick, allowLocalhost: true, ...options });
      expect(page.ok).toBe(true);
      return page.renderedWithHeadless || proxy.tunnels.length > before;
    };
    expect(await visit('/health')).toBe(false);
    expect(await visit('/lab/shop')).toBe(true);
    const before = proxy.tunnels.length;
    expect(await visit('/lab/shop', { useHeadless: true })).toBe(true);
    expect(proxy.tunnels.length).toBeGreaterThan(before);
    const other = await startSite();
    const seen = proxy.tunnels.length;
    await fetchPage(at(other, '127.0.0.1', '/lab/shop'), { ...quick, allowLocalhost: true });
    expect(other.requests).toHaveLength(1);
    await store.updateProxies(() => settingsWith(parsed('10.0.0.5:8080')));
    await fetchPage(`http://127.0.0.1:${port}/lab/shop`, { ...quick, allowLocalhost: true });
    expect(proxy.tunnels).toHaveLength(seen);
  }, 30000);

  it('obeys the direct list', async () => {
    const site = await startSite();
    const proxies = await startProxies(1);
    pool(settingsWith(listOf(proxies), ['shop.example']));
    const exitsOf = async (host: string) =>
      (await withExits(async () => ran((await fetchPage(at(site, host), quick)).ok))).exits!.map(({ proxy }) => proxy);
    expect(await exitsOf('www.shop.example')).toEqual(['direct']);
    expect(counts(proxies)).toEqual([0]);
    expect(await exitsOf('badshop.example')).toEqual([`1 · 127.0.0.1:${proxies[0].port}`]);
    expect(counts(proxies)).toEqual([1]);
  });

  it('stops a direct page that leads to a host behind a proxy', async () => {
    const other = await startSite();
    const site = await startSite(({ url }) => {
      if (url === '/leads') return { status: 302, headers: { location: at(other, 'other.example') } };
      return { body: `<button onclick="window.open('${at(other, 'other.example')}')">Open</button><p>shop</p>` };
    });
    pool(settingsWith(listOf(await startProxies(1)), ['shop.example']));
    await expect(fetchPage(at(site, 'shop.example', '/leads'), { useHeadless: true })).rejects.toThrow(
      'This page leads to other.example, which must go through a proxy.',
    );
    const opened = await runActionTool({
      url: at(site),
      steps: [
        { type: 'click', selector: 'button' },
        { type: 'wait', timeoutMs: 1500 },
      ],
    });
    expect(opened.ok).toBe(true);
    expect(other.requests).toEqual([]);
  }, 30000);

  it('survives a proxy dying under load', async () => {
    const site = await startSite();
    const proxies = await startProxies(2);
    const settings = settingsWith(listOf(proxies));
    pool(settings);
    await proxies[0].stop();
    const startedAt = Date.now();
    const pages = await Promise.all(Array.from({ length: 10 }, () => fetchPage(at(site), quick)));
    expect(pages.map(({ statusCode }) => statusCode)).toEqual(Array(10).fill(200));
    const [dead] = healthOf(settings);
    expect(dead.lastProblem).toBe('refused');
    const pause = Date.parse(dead.pausedUntil!) - startedAt;
    expect(pause).toBeGreaterThanOrEqual(30_000);
    expect(pause).toBeLessThan(40_000);
  }, 20000);

  it('leaves webhooks and AI calls alone', async () => {
    const service = await startSite(() => ({ type: 'application/json', body: '{"choices":[{"message":{"content":"hi"}}]}' }));
    const proxies = await startProxies(1);
    pool(settingsWith(listOf(proxies)));
    await stopAll(proxies);
    const hook = { enabled: true, url: at(service, 'hooks.example', '/hook'), events: [] };
    expect((await sendDriftWebhook(hook as never, { event: 'test' } as never)).ok).toBe(true);
    const model = { provider: 'openai', model: 'm', apiKey: 'k', baseUrl: at(service, 'ai.example', '/v1') };
    await callLlmChatTurn(model as never, [{ role: 'user', content: 'hi' }] as never);
    expect(service.requests).toHaveLength(2);
  });

  it('notices changes made elsewhere', async () => {
    const site = await startSite();
    const [proxy] = await startProxies(1);
    const dir = tempDir();
    cleanups.push(useProxies({ store: createBlueprintStore(dir) }));
    await fetchPage(at(site), quick);
    expect(counts([proxy])).toEqual([0]);
    await createBlueprintStore(dir).updateProxies(() => settingsWith(listOf([proxy])));
    await fetchPage(at(site), quick);
    expect(counts([proxy])).toEqual([1]);
  });

  it('covers the command line', async () => {
    const site = await startSite();
    const [proxy] = await startProxies(1);
    const dir = tempDir();
    await createBlueprintStore(dir).updateProxies(() => settingsWith(listOf([proxy])));
    const names = path.join(dir, 'names.mjs');
    fs.writeFileSync(
      names,
      `import dns from 'node:dns';
      const { lookup } = dns;
      dns.promises.lookup = async () => [{ address: '203.0.113.10', family: 4 }];
      dns.lookup = (host, options, done) => lookup('127.0.0.1', options, done);`,
    );
    const run = (...args: string[]) =>
      new Promise<{ code: number; out: string }>((resolve) =>
        execFile(
          process.execPath,
          ['--import', 'tsx', '--import', pathToFileURL(names).href, 'src/cli/index.ts', ...args],
          { env: { ...process.env, UNLATCH_DATA_DIR: dir } },
          (err, stdout, stderr) => resolve({ code: Number(err?.code ?? 0), out: stdout + stderr }),
        ),
      );
    expect((await run('discover', at(site), '--slug', 'shop')).code).toBe(0);
    expect(proxy.tunnels.length).toBeGreaterThan(0);
    const sent = site.requests.length;
    const { tools } = (await createBlueprintStore(dir).getSite('shop'))!;
    const invoked = await run('invoke', 'shop', tools[0].name);
    expect(invoked.code).toBe(0);
    expect(site.requests.length).toBeGreaterThan(sent);
    expect(invoked.out).not.toMatch(/exits/);
    expect(invoked.out).not.toContain(String(proxy.port));
    await proxy.stop();
    const seen = site.requests.length;
    const failed = await run('discover', at(site));
    expect(failed.code).toBe(1);
    expect(failed.out).toContain('No proxy works right now (1 paused)');
    expect(failed.out).not.toContain(String(proxy.port));
    expect(site.requests).toHaveLength(seen);
  }, 60000);

  const blockedAgain = `const again = () => { fetch('/tried'); new WebSocket('ws://10.0.0.5:81/').onclose = again }; again()`;

  it("records at the login's exit", async () => {
    const site: Site = await startSite(() => ({ body: `${PAGE}<script>${openSockets(site.port, 'ws')};${blockedAgain}</script>` }));
    const proxies = await startProxies(3);
    const store = createBlueprintStore(tempDir());
    pool(undefined);
    const found = await discoverSite({ url: at(site), useHeadless: false });
    const { id } = await store.saveSite(found, { reason: 'test', source: 'discovery' });
    pool(settingsWith(listOf(proxies)));
    const seen = site.requests.length;
    const recorder = createSessionRecorder({
      store,
      openBrowser: (options) => openVisibleBrowser({ ...options, headless: true }),
    });
    cleanups.push(recorder.close);
    await recorder.start(id);
    await vi.waitFor(() => expect(site.requests.length).toBeGreaterThan(seen), 10000);
    await vi.waitFor(() => expect(site.upgrades).toEqual(['shop.example/ws']), 10000);
    await silence();
    const tried = site.requests.filter(({ url }) => url === '/tried').length;
    expect(tried).toBeGreaterThan(0);
    expect(tried).toBeLessThan(5);
    const recorded = counts(proxies);
    expect(recorded.filter((count) => count > 0)).toHaveLength(1);
    await recorder.stop(id);
    await fetchPage(at(site), { ...quick, headers: { cookie: 'sid=1' } });
    expect(counts(proxies).flatMap((count, index) => (count > 0 ? index : []))).toEqual([
      recorded.findIndex((count) => count > 0),
    ]);
    await stopAll(proxies);
    await expect(recorder.start(id)).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining('No proxy works'),
    });
  }, 40000);

  async function speakFirst(text: string): Promise<{ port: number; connections: number }> {
    const speaker = { port: 0, connections: 0 };
    const server = net.createServer((socket) => {
      speaker.connections += 1;
      socket.on('error', () => undefined).resume().end(text);
    });
    speaker.port = await listen(server);
    return speaker;
  }
  const silence = () => new Promise((resolve) => setTimeout(resolve, 700));
  const busy = 'HTTP/1.1 429 Too Many Requests\r\ncontent-length: 4\r\nconnection: close\r\n\r\nbusy';

  it('connects once to a site that speaks first', async () => {
    const proxies = await startProxies(1);
    pool(settingsWith(listOf(proxies)));
    for (const [text, statusCode] of [[busy, 429], ['220 mail ready\r\n', 0]] as const) {
      const site = await speakFirst(text);
      const page = await fetchPage(`http://shop.example:${site.port}/`, { ...quick, timeoutMs: 3000 });
      expect(page).toMatchObject({ ok: false, statusCode });
      expect(page.durationMs).toBeLessThan(1500);
      await silence();
      expect(site.connections).toBe(1);
    }
    const site = await speakFirst(busy);
    await fetchPage(`https://shop.example:${site.port}/`, quick);
    await silence();
    expect(site.connections).toBe(1);
  }, 20000);

  it('connects once to a proxy that sends its own page', async () => {
    const own = 'HTTP/1.1 200 OK\r\ncontent-type: text/html\r\ncontent-length: 5\r\n\r\nLogin';
    for (const text of [own, 'HTTP/1.1 200 OK\r\n\r\n', '220 mail ready\r\n']) {
      for (const scheme of ['http', 'https']) {
        const speaker = await speakFirst(text);
        pool(settingsWith(parsed(`127.0.0.1:${speaker.port}`)));
        expect((await fetchPage(`${scheme}://shop.example/`, { ...quick, timeoutMs: 3000 })).ok).toBe(false);
        await silence();
        expect(speaker.connections).toBe(1);
      }
    }
  }, 30000);

  it('pauses a proxy that drops every site, not one that serves a broken site', async () => {
    const site = await startSite();
    const [dropping] = await startProxies(1, { mode: 'dropping' });
    const settings = settingsWith(listOf([dropping]));
    pool(settings);
    const visit = (host: string) => fetchPage(at(site, host), quick);
    for (const host of ['one.example', 'two.example']) {
      expect((await visit(host)).ok).toBe(false);
      expect(healthOf(settings)[0].pausedUntil).toBeUndefined();
    }
    await visit('three.example');
    expect(healthOf(settings)[0]).toMatchObject({ lastProblem: 'dropped', pausedUntil: expect.any(String) });
    expect((await visit('one.example')).error).toMatch(/^No proxy works right now/);
    const other = settingsWith(listOf(await startProxies(1)));
    pool(other);
    const cut = await listen(net.createServer((socket) => socket.destroy()));
    for (let count = 0; count < 9; count++) await fetchPage(`http://broken.example:${cut}/`, quick);
    expect(healthOf(other)[0].pausedUntil).toBeUndefined();
    expect((await visit('shop.example')).ok).toBe(true);
  }, 20000);

  it('moves on from a proxy that drops a signed-in site every time, and comes back', async () => {
    const site = await startSite();
    const proxies = await startProxies(2);
    pool(settingsWith(listOf(proxies)));
    const visit = () => fetchPage(at(site), { ...quick, headers: { cookie: 'sid=1' } });
    await visit();
    const [usual, other] = [...proxies].sort((a, b) => b.tunnels.length - a.tunnels.length);
    usual.mode = 'dropping';
    const worked = [];
    for (let count = 0; count < 8; count++) worked.push((await visit()).ok);
    expect(worked).toEqual([false, false, false, true, true, true, true, true]);
    expect(counts([usual, other])).toEqual([1, 5]);
    usual.mode = 'ok';
    const { now } = Date;
    vi.spyOn(Date, 'now').mockImplementation(() => now() + 30_000);
    expect((await visit()).ok).toBe(true);
    expect(counts([usual, other])).toEqual([2, 5]);
  }, 20000);

  it('changes nothing for other sites when one site is broken for every proxy', async () => {
    const site = await startSite();
    const proxies = await startProxies(2);
    const settings = settingsWith(listOf(proxies));
    pool(settings);
    const headers = { cookie: 'sid=1' };
    let connections = 0;
    const cut = await listen(net.createServer((socket) => void (connections++, socket.destroy())));
    const usual = async () => {
      const before = counts(proxies);
      expect((await fetchPage(at(site), { ...quick, headers })).ok).toBe(true);
      return counts(proxies).map((count, index) => count - before[index]);
    };
    const first = await usual();
    const { error } = await fetchPage(`http://broken.example:${cut}/`, { ...quick, headers });
    for (let count = 0; count < 9; count++) {
      expect((await fetchPage(`http://broken.example:${cut}/`, { ...quick, headers })).error).toBe(error);
      expect(await usual()).toEqual(first);
    }
    expect(connections).toBe(10);
    expect(proxies.every(({ tunnels }) => tunnels.some((target) => target.startsWith('broken')))).toBe(true);
    expect(healthOf(settings).map(({ pausedUntil }) => pausedUntil)).toEqual([undefined, undefined]);
  }, 20000);

  it('stays with a proxy whose site refuses in between, and within one visit', async () => {
    const proxies = await startProxies(2);
    pool(settingsWith(listOf(proxies)));
    let isCut = true;
    const port = await listen(
      http.createServer((req, res) => (isCut ? req.socket.destroy() : res.writeHead(403).end('Are you a robot?'))),
    );
    const used = async (cut: boolean, maxRetries = 0) => {
      isCut = cut;
      const before = counts(proxies);
      await fetchPage(`http://shop.example:${port}/`, { retryDelayMs: 1, maxRetries, headers: { cookie: 'sid=1' } });
      return counts(proxies).map((count, index) => count - before[index]);
    };
    const usual = await used(true);
    for (const cut of [true, false, true, true]) expect(await used(cut)).toEqual(usual);
    expect(await used(true, 2)).toEqual(usual.map((count) => count * 3));
    expect(await used(false)).toEqual([...usual].reverse());
  }, 20000);

  it('survives a page that is lost while its tunnel opens', async () => {
    const { url, waiting } = await startSlowProxy();
    pool(settingsWith(parsed(url)));
    const { ask } = await openRelayTo(url);
    const lost: unknown[] = [];
    const note = (err: unknown) => void lost.push(err);
    const emitter: NodeJS.EventEmitter = process;
    for (const event of ['unhandledRejection', 'warning']) {
      emitter.prependListener(event, note);
      cleanups.push(() => emitter.off(event, note));
    }
    const client = await ask(tunnelTo(80));
    await vi.waitFor(() => expect(waiting).toHaveLength(1));
    client.resetAndDestroy();
    await silence();
    if (!waiting[0].destroyed) waiting[0].write(established);
    await vi.waitFor(() => expect(waiting[0].destroyed).toBe(true), 1000);
    for (const spoil of [(socket: net.Socket) => socket.resetAndDestroy(), (socket: net.Socket) => socket.end()]) {
      const next = await ask(tunnelTo(80));
      await vi.waitFor(() => expect(waiting).toHaveLength(2));
      const [socket] = waiting.splice(1);
      socket.write(established, () => spoil(socket));
      await vi.waitFor(() => expect(next.destroyed).toBe(true), 1000);
    }
    expect(lost).toEqual([]);
  }, 10000);

  it('closes the connections of a page with it', async () => {
    const { url, waiting } = await startSlowProxy();
    pool(settingsWith(parsed(url)));
    const { ask, close } = await openRelayTo(url);
    const clients = [await ask('CONNECT shop'), await ask(tunnelTo(80)), await ask(tunnelTo(81))];
    await vi.waitFor(() => expect(waiting).toHaveLength(2));
    waiting[0].write(established);
    await silence();
    close();
    await vi.waitFor(() => expect([...clients, ...waiting].map(({ destroyed }) => destroyed)).toEqual(Array(5).fill(true)), 1000);
  });

  it('slows down a page that keeps opening a blocked WebSocket', async () => {
    const site = await startSite(() => ({
      body: `<p id="count">0</p><p id="opened"></p><script>
        const open = () => {
          count.textContent++;
          const socket = new WebSocket('ws://10.0.0.5:81/');
          socket.onopen = () => (opened.textContent = 'yes');
          socket.onclose = open;
        };
        open();
      </script>`,
    }));
    pool(settingsWith(listOf(await startProxies(1))));
    const { html } = await fetchPage(at(site), { useHeadless: true, maxRetries: 0 });
    expect(Number(/id="count">(\d+)/.exec(html)![1])).toBeLessThan(20);
    expect(html).toContain('id="opened"></p>');
  }, 30000);

  const openSockets = (port: number, name: string) =>
    ['shop.example', '127.0.0.1', 'local.example'].map((host) => `new WebSocket('ws://${host}:${port}/${name}')`).join(';');

  it('checks the WebSockets of a page and sends them through its proxy', async () => {
    const site: Site = await startSite(({ url }) => {
      const open = openSockets(site.port, url === '/worker.js' ? 'worker' : 'page');
      return url === '/worker.js'
        ? { type: 'text/javascript', body: open }
        : { body: `<p>shop</p><script>${open};new Worker('/worker.js')</script>` };
    });
    const [proxy] = await startProxies(1, { login: 'demo:50%25%é' });
    pool(settingsWith(parsed(`127.0.0.1:${proxy.port}:demo:50%25%é`)));
    const page = await fetchPage(at(site), { useHeadless: true, allowLocalhost: true, scrollPasses: 1, maxRetries: 0 });
    expect(page).toMatchObject({ ok: true, renderedWithHeadless: true });
    expect([...site.upgrades].sort()).toEqual(['shop.example/page', 'shop.example/worker']);
  }, 40000);

  it('follows a page to a host that connects directly', async () => {
    const next = await startSite();
    const site = await startSite(() => ({ status: 302, headers: { location: at(next, 'next.example') } }));
    const proxies = await startProxies(1);
    pool(settingsWith(listOf(proxies), ['next.example']));
    const visited = await withExits(async () => {
      const page = await fetchPage(at(site), { useHeadless: true });
      expect(page).toMatchObject({ ok: true, renderedWithHeadless: true, url: at(next, 'next.example') });
      return ran(true);
    });
    expect(visited.exits!.map(({ proxy }) => proxy)).toEqual([`1 · 127.0.0.1:${proxies[0].port}`, 'direct']);
    expect(new Set(proxies[0].tunnels)).toEqual(new Set([`shop.example:${site.port}`]));
  }, 30000);

  it('says that no proxy works when a site is mapped, grown or searched', async () => {
    const site = await startSite(({ url }) => (url === '/' ? { body: PAGE.replace('<ul>', '<a href="/lamps">Lamps</a><ul>') } : undefined));
    const proxies = await startProxies(1);
    const store = createBlueprintStore(tempDir());
    const grower = createSiteGrower({
      store,
      discoverSiteFn: discoverSite,
      executeToolFn: createDefaultToolExecutor(store),
      pauseMs: 1,
    });
    pool(undefined);
    const found = await discoverSite({ url: at(site), useHeadless: false });
    const { id } = await store.saveSite({ ...found, tree: undefined }, { reason: 'test', source: 'discovery' });
    const mapped = await store.saveSite({ ...found, id: 'mapped', slug: 'mapped' }, { reason: 'test', source: 'discovery' });
    await grower.start(mapped.id);
    const before = JSON.stringify(await store.getSite(mapped.id));
    pool(settingsWith(listOf(proxies)));
    await stopAll(proxies);
    const works = /No proxy works right now \(1 paused\)/;
    await expect(grower.start(id)).rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(works) });
    await expect(grower.searchScripts(mapped.id)).rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(works) });
    await expect(grower.readPublished(mapped.id)).rejects.toThrow(works);
    expect(JSON.stringify(await store.getSite(mapped.id))).toBe(before);
    expect((await grower.grow(mapped.id, '/lamps', 'user')).branch).toMatchObject({ state: 'failed', error: expect.stringMatching(works) });
  }, 30000);

  it('counts requests for published files through a proxy too', async () => {
    let next = 0;
    const site = await startSite(() => ({ status: 302, headers: { location: `/again${next++}` } }));
    pool(settingsWith(listOf(await startProxies(1))));
    await readPublished(new URL(at(site)).origin, {});
    expect(site.requests).toHaveLength(15);
  });
});

describe('Proxies in Studio', () => {
  async function startStudio(dataDir = tempDir()) {
    const store = createBlueprintStore(dataDir);
    const server = http.createServer();
    const url = `http://127.0.0.1:${await listen(server)}`;
    const studio = createApp({ store, baseUrl: url, allowLocalhost: true });
    cleanups.push(studio.close);
    server.on('request', studio.app);
    const call = async (method: string, address: string, body?: object) => {
      const response = await fetch(url + address, {
        method,
        headers: { 'content-type': 'application/json' },
        body: body && JSON.stringify(body),
      });
      const text = await response.text();
      return { status: response.status, text, json: JSON.parse(text) };
    };
    const map = async () => {
      const { json } = await call('POST', '/api/sites/discover', { url: `${url}/lab/shop`, allowLocalhost: true });
      const site = (json.site ?? json) as SiteBlueprint;
      return { site, tool: site.tools[0].name };
    };
    return { url, store, call, map };
  }

  it('manages the list over the API', async () => {
    const { call, store } = await startStudio();
    expect((await call('GET', '/api/proxies')).json).toEqual({ enabled: false, direct: [], proxies: [] });
    expect(await call('PUT', '/api/proxies', { enabled: true })).toMatchObject({
      status: 409,
      json: { error: 'Add a proxy first.' },
    });
    const added = await call('POST', '/api/proxies', { text: 'one.example:1:account-1:old\ntwo.example:2' });
    expect(added.status).toBe(200);
    expect(added.json.proxies).toMatchObject([
      { label: '1 · one.example:1', username: 'acc***t-1', hasPassword: true, visits: 0 },
      { label: '2 · two.example:2', hasPassword: false, visits: 0 },
    ]);
    const again = await call('POST', '/api/proxies', { text: 'http://account-1:new@one.example:1' });
    expect(again.json.proxies.map(({ label }: { label: string }) => label)).toEqual([
      '1 · one.example:1',
      '2 · two.example:2',
    ]);
    expect((await store.getSettings()).proxies!.list[0].password).toBe('new');

    const wrong = await call('POST', '/api/proxies', { text: 'three.example:3\nsocks5://u:SECRET@h:1' });
    expect(wrong).toMatchObject({
      status: 400,
      json: { error: 'Nothing was added. Line 2: SOCKS is not supported.', errors: [{ line: 2 }] },
    });
    expect(wrong.text).not.toContain('SECRET');
    for (const text of ['', 5]) expect((await call('POST', '/api/proxies', { text })).status).toBe(400);
    const tooMany = Array.from({ length: 49 }, (_, at) => `h${at}.example:1`).join('\n');
    expect((await call('POST', '/api/proxies', { text: tooMany })).status).toBe(409);
    expect((await store.getSettings()).proxies!.list).toHaveLength(2);

    const on = await call('PUT', '/api/proxies', { enabled: true, direct: [' Intranet.example ', '', 'intranet.example'] });
    expect(on.json).toMatchObject({ enabled: true, direct: ['intranet.example'] });
    for (const direct of [['http://x.example/'], ['*.x.example'], ['x.example/a'], ['a'.repeat(254)], Array(51).fill('x.example')]) {
      expect((await call('PUT', '/api/proxies', { direct })).status).toBe(400);
    }
    const [first, second] = on.json.proxies.map(({ id }: { id: string }) => id);
    expect((await call('DELETE', '/api/proxies/unknown')).status).toBe(404);
    expect((await call('DELETE', `/api/proxies/${first}`)).json.proxies).toHaveLength(1);
    expect(await call('DELETE', `/api/proxies/${second}`)).toMatchObject({
      status: 409,
      json: { error: 'Switch proxies off first.' },
    });
    await call('PUT', '/api/proxies', { enabled: false });
    expect((await call('DELETE', `/api/proxies/${second}`)).json).toEqual({
      enabled: false,
      direct: ['intranet.example'],
      proxies: [],
    });
  });

  it('closes the connections of a visit that ends early and of a proxy that is no longer used', async () => {
    const open = new Set<net.Socket>();
    const port = await listen(
      net.createServer((socket) => {
        open.add(socket);
        socket.on('error', () => undefined).on('close', () => open.delete(socket));
        socket.once('data', () => socket.write('HTTP/1.1 200 OK\r\ncontent-length: 99\r\n\r\npart'));
      }),
    );
    const { call } = await startStudio();
    const [proxy] = await startProxies(1);
    const text = `127.0.0.1:${proxy.port}`;
    const { id } = (await call('POST', '/api/proxies', { text })).json.proxies[0];
    await call('PUT', '/api/proxies', { enabled: true });
    const url = `http://shop.example:${port}/`;
    const closed = () => vi.waitFor(() => expect(open.size).toBe(0), 1000);
    expect((await fetchPage(url, { ...quick, timeoutMs: 300 })).error).toContain('timed out');
    await closed();
    const leave = async (change: () => Promise<{ status: number }>) => {
      const visit = fetchPage(url, { ...quick, timeoutMs: 5000 });
      await vi.waitFor(() => expect(open.size).toBe(1));
      expect((await change()).status).toBe(200);
      await closed();
      expect((await visit).ok).toBe(false);
    };
    await leave(() => call('PUT', '/api/proxies', { enabled: false }));
    await call('PUT', '/api/proxies', { enabled: true });
    await leave(async () => {
      await call('POST', '/api/proxies', { text: 'spare.example:1' });
      return call('DELETE', `/api/proxies/${id}`);
    });
    expect(proxy.tunnels).toHaveLength(3);
  }, 20000);

  it('gives a page no connection after proxies are switched off', async () => {
    const site = await startSite();
    const { url, waiting } = await startSlowProxy();
    const { call } = await startStudio();
    await call('POST', '/api/proxies', { text: url });
    await call('PUT', '/api/proxies', { enabled: true, direct: ['direct.example'] });
    const { ask } = await openRelayTo(url);
    const started = await ask(tunnelTo(site.port));
    const half = await ask(`CONNECT direct.example:${site.port} HTTP/1.1\r\n`);
    await vi.waitFor(() => expect(waiting).toHaveLength(1));
    await call('PUT', '/api/proxies', { enabled: false });
    await vi.waitFor(() => expect([started.destroyed, half.destroyed]).toEqual([true, true]), 1000);
    const late = await ask(tunnelTo(site.port) + 'GET / HTTP/1.1\r\nhost: a\r\n\r\n');
    await vi.waitFor(() => expect(late.destroyed).toBe(true), 1000);
    expect(waiting).toHaveLength(1);
    expect(site.requests).toEqual([]);
  });

  it('never shows a secret', async () => {
    const printed: string[] = [];
    for (const method of ['log', 'info', 'warn', 'error'] as const) {
      vi.spyOn(console, method).mockImplementation((...args) => void printed.push(args.map(String).join(' ')));
    }
    const dir = tempDir();
    const { url, call, map } = await startStudio(dir);
    const [proxy] = await startProxies(1, { login: 'MARKERUSER:MARKERPASS' });
    const { site, tool } = await map();
    await call('POST', '/api/proxies', { text: `127.0.0.1:${proxy.port}:MARKERUSER:MARKERPASS` });
    await call('PUT', '/api/proxies', { enabled: true });
    const invoke = `/api/sites/${site.slug}/tools/${tool}/invoke`;
    const v1 = `/api/v1/${site.slug}/${tool}`;
    const answers: string[] = [];
    const ask = async (method: string, address: string, body?: object) => {
      const answer = await call(method, address, body);
      answers.push(answer.text);
      return answer.json;
    };
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp/${site.slug}`)));
    cleanups.push(() => client.close());
    const callAll = async () => {
      answers.push(JSON.stringify(await client.callTool({ name: tool, arguments: {} })));
      await ask('POST', v1, {});
      await ask('POST', `/api/sites/${site.slug}/check`);
      await ask('GET', `/api/sites/${site.slug}`);
      await ask('GET', '/api/settings');
      await ask('GET', `/api/sites/${site.slug}/openapi.json`);
      const { toolCalls } = await ask('POST', `/api/sites/${site.slug}/code-mode/execute`, { code: `return await site.${tool}({})` });
      expect(toolCalls).toHaveLength(1);
      await ask('GET', `/api/sites/${site.slug}/export-bundle`);
    };

    const works = await call('POST', invoke, {});
    expect(works.json).toMatchObject({ ok: true, exits: [{ proxy: `1 · 127.0.0.1:${proxy.port}` }] });
    const [listed] = (await call('GET', '/api/proxies')).json.proxies;
    expect(listed).toMatchObject({ username: 'MAR***SER', hasPassword: true });
    await callAll();
    await proxy.stop();
    const fails = await call('POST', invoke, { skipCache: true });
    expect(fails.json).toMatchObject({ ok: false, exits: [{ problem: 'refused' }] });
    await callAll();
    await ask('POST', '/api/sites/discover', { url: `${url}/lab/jobs`, allowLocalhost: true });
    expect(works.text + fails.text).not.toContain('MARKER');
    const shown = answers.concat(printed).join('\n');
    expect(shown).not.toContain('MARKER');
    expect(shown).not.toContain('exits');
    expect(shown).not.toContain(String(proxy.port));
    for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const text = fs.readFileSync(path.join(entry.parentPath, entry.name), 'utf8');
      expect(text).not.toContain('MARKER');
      if (entry.name !== 'settings.json') expect(text).not.toContain(String(proxy.port));
    }
  }, 60000);

  it('tests without a request', async () => {
    const { url, call } = await startStudio();
    const site = await startSite();
    const [works, stopped, ...others] = await startProxies(3, { login: 'demo:demo' });
    await stopped.stop();
    const text = [works, stopped].map((proxy) => proxy.url).concat(`127.0.0.1:${others[0].port}:demo:wrong`).join('\n');
    await call('POST', '/api/proxies', { text });
    const test = (address: string) => call('POST', '/api/proxies/test', { url: address });
    const target = `http://shop.example:${site.port}/`;
    const { results, overview } = (await test(target)).json as { results: { problem?: string }[]; overview: ProxyOverview };
    expect(results.map(({ problem }) => problem)).toEqual([undefined, 'refused', 'login']);
    expect(overview.proxies.map(({ pausedUntil }) => pausedUntil !== undefined)).toEqual([false, true, true]);
    await stopped.start();
    const second = (await test(target)).json;
    expect(second.results[1].problem).toBeUndefined();
    expect(second.overview.proxies[1].pausedUntil).toBeUndefined();
    expect(site.requests).toEqual([]);
    expect((await test(`${url}/lab/shop`)).json.results).toHaveLength(3);
    expect((await test('http://127.0.0.1:1/')).status).toBe(400);
    expect((await test('http://10.0.0.1/')).status).toBe(403);
    expect((await test('ftp://shop.example/')).status).toBe(403);
    expect((await call('POST', '/api/proxies/test', {})).status).toBe(400);
  });

  it('exports a direct server', async () => {
    const { call, map } = await startStudio();
    const [proxy] = await startProxies(1);
    const { site } = await map();
    await call('POST', '/api/proxies', { text: proxy.url });
    await call('PUT', '/api/proxies', { enabled: true });
    const { json, text } = await call('GET', `/api/sites/${site.slug}/export-bundle`);
    const readme = json.files.find(({ path: name }: { path: string }) => name === 'README.md').content;
    expect(readme).toContain('Requests go out directly. Proxies set in unlatch are not part of this export.');
    expect(text).not.toContain(String(proxy.port));
  });
});
