import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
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
import { runTier25EndpointRediscovery } from '../src/server/healing/jsonHealer.js';
import { callLlmChatTurn } from '../src/server/healing/tier3LlmHealer.js';
import { connectsDirectly, parseProxyLines, toProxies } from '../src/server/proxy/proxyList.js';
import {
  NoProxyError,
  proxyFetch,
  proxyOverview,
  throughPool,
  useProxies,
  withExits,
} from '../src/server/proxy/proxyPool.js';
import {
  noteFailure,
  notePick,
  noteTunnel,
  rankProxies,
  type ProxyHealth,
} from '../src/server/proxy/proxyRotation.js';
import { createBlueprintStore } from '../src/server/store/blueprintStore.js';
import { sendDriftWebhook } from '../src/server/watchdog/webhookNotifier.js';
import type { AppSettings, ExecutionResult, ProxySettings, StoredProxy } from '../src/shared/types.js';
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

type Site = Awaited<ReturnType<typeof startSite>>;

interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  remotePort?: number;
}

type Answer = { status?: number; type?: string; body?: string; headers?: Record<string, string> };

async function startSite(answer: (req: Seen) => Answer | undefined = () => undefined): Promise<{ port: number; requests: Seen[] }> {
  const requests: Seen[] = [];
  const server = http.createServer((req, res) => {
    const seen = { method: req.method!, url: req.url!, headers: req.headers, remotePort: req.socket.remotePort };
    requests.push(seen);
    const { status = 200, type = 'text/html', body = PAGE, headers } = answer(seen) ?? {};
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

describe('Visits through the pool', () => {
  const at = ({ port }: Site, host = 'shop.example', rest = '/') => `http://${host}:${port}${rest}`;
  const counts = (proxies: LocalProxy[]) => proxies.map(({ tunnels }) => tunnels.length);
  const stopAll = (proxies: LocalProxy[]) => Promise.all(proxies.map((proxy) => proxy.stop()));
  const quick = { retryDelayMs: 1, maxRetries: 0 };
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
    expect(await readPublished(new URL(url).origin, {})).toMatchObject({ pages: [] });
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
          { env: { ...process.env, WEB2MCP_DATA_DIR: dir } },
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

  it("records at the login's exit", async () => {
    const site = await startSite();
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

  it('counts requests for published files through a proxy too', async () => {
    let next = 0;
    const site = await startSite(() => ({ status: 302, headers: { location: `/again${next++}` } }));
    pool(settingsWith(listOf(await startProxies(1))));
    await readPublished(new URL(at(site)).origin, {});
    expect(site.requests).toHaveLength(15);
  });
});
