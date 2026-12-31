import { AsyncLocalStorage } from 'node:async_hooks';
import { once } from 'node:events';
import http from 'node:http';
import net, { type AddressInfo, type Socket } from 'node:net';
import { pipeline } from 'node:stream';
import { buildConnector, Client, fetch as undiciFetch } from 'undici';
import type {
  ExecutionResult,
  ExitUse,
  ProxyOverview,
  ProxyProblem,
  ProxySettings,
} from '../../shared/types.js';
import { lookupProxyHost } from '../discovery/fetcher.js';
import { maskApiKey, type BlueprintStore } from '../store/blueprintStore.js';
import { connectsDirectly, toProxies, type Proxy } from './proxyList.js';
import {
  isPaused,
  noteAnswer,
  noteDrop,
  noteFailure,
  notePick,
  noteTunnel,
  rankProxies,
  type ProxyHealth,
  type Visit,
} from './proxyRotation.js';

const TUNNEL_MS = 5_000;
const MOST_TRIES = 3;
const MOST_USES = 10;
const TESTED_AT_ONCE = 10;
const LOCAL_HOSTS = 'localhost,127.0.0.1,[::1]';

export class ProxyError extends Error {
  constructor(readonly problem: ProxyProblem) {
    super(`The proxy failed: ${problem}`);
    this.name = 'ProxyError';
  }
}

export class NoProxyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NoProxyError';
  }
}

interface Address {
  url: URL;
  isLoopback: boolean;
}

export interface Target extends Address {
  hasLogin: boolean;
}

interface ProxySource {
  store: Pick<BlueprintStore, 'getSettings'>;
  labOrigin?: string;
}

interface Run extends Visit {
  uses: ExitUse[];
  keep?: string;
}

const health = new Map<string, ProxyHealth>();
const open = new Map<string, Set<Socket>>();
const runs = new AsyncLocalStorage<Run>();
const startTls = buildConnector({});
const connectToProxy = buildConnector({
  timeout: TUNNEL_MS,
  lookup: (host, options, done) => lookupProxyHost(host, options, done),
});
let source: ProxySource | undefined;

export function useProxies(next: ProxySource): () => void {
  source = next;
  return () => {
    if (source !== next) return;
    source = undefined;
    dropUnused();
  };
}

export function inRun<T>(job: () => Promise<T>): Promise<T> {
  return runs.getStore() ? job() : runs.run({ uses: [], startedAt: Date.now() }, job);
}

export function withExits(job: () => Promise<ExecutionResult>): Promise<ExecutionResult> {
  return inRun(async () => {
    const result = await job();
    const { uses } = runs.getStore()!;
    return uses.length > 0 ? { ...result, exits: [...uses] } : result;
  });
}

function noteUse(use: ExitUse): void {
  const uses = runs.getStore()?.uses;
  const last = uses?.at(-1);
  if (!uses || uses.length >= MOST_USES || (last?.proxy === use.proxy && last.problem === use.problem)) return;
  uses.push(use);
}

function connectOnce(origin: string, connect: buildConnector.connector): Client {
  let isUsed = false;
  return new Client(origin, {
    connect: (options, callback) => {
      if (isUsed) return callback(new Error('The connection was closed before the request was sent'), null);
      isUsed = true;
      connect(options, callback);
    },
  });
}

function keepOpen(key: string, socket: Socket): void {
  const sockets = open.get(key) ?? new Set();
  open.set(key, sockets.add(socket));
  socket.once('close', () => sockets.delete(socket));
}

async function openTunnel(proxy: Proxy, target: string, signal?: AbortSignal | null): Promise<Socket> {
  const startedAt = Date.now();
  const failed = (problem: ProxyProblem) => {
    noteFailure(health, proxy.key, problem, startedAt, Date.now());
    return new ProxyError(problem);
  };
  const login = Buffer.from(`${proxy.username}:${proxy.password ?? ''}`).toString('base64');
  const timeout = AbortSignal.timeout(TUNNEL_MS);
  const client = connectOnce(proxy.server, (options, callback) =>
    connectToProxy(options, (...[err, socket]) => {
      if (socket) keepOpen(proxy.key, socket);
      callback(...([err, socket] as Parameters<typeof callback>));
    }),
  );
  const { statusCode, socket } = await client
    .connect({
      path: target,
      headers: { host: target, ...(proxy.username ? { 'proxy-authorization': `Basic ${login}` } : {}) },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
    .catch((err: Error) => {
      signal?.throwIfAborted();
      throw failed(/Timeout/.test(err.name) ? 'timeout' : 'refused');
    })
    .finally(() => void client.destroy());
  if (statusCode === 200) {
    noteTunnel(health, proxy.key);
    return socket as Socket;
  }
  discard(socket as Socket);
  throw failed(statusCode === 407 ? 'login' : 'unreachable');
}

function discard(socket: Socket): void {
  socket.on('error', () => undefined).destroy();
}

function addressOf({ protocol, hostname, port }: Pick<URL, 'protocol' | 'hostname' | 'port'>): string {
  return `${hostname}:${port || (protocol === 'https:' ? 443 : 80)}`;
}

async function readSettings({ store }: ProxySource): Promise<ProxySettings | undefined> {
  try {
    return (await store.getSettings()).proxies;
  } catch {
    throw new NoProxyError('The proxy settings could not be read.');
  }
}

export function dropUnused({ enabled, list }: Partial<ProxySettings> = {}): void {
  const listed = new Set(toProxies(list ?? []).map(({ key }) => key));
  for (const key of health.keys()) if (!listed.has(key)) health.delete(key);
  for (const [key, sockets] of open) {
    if (enabled && listed.has(key)) continue;
    open.delete(key);
    for (const socket of sockets) discard(socket);
  }
}

function isLab({ origin, pathname }: URL): boolean {
  return origin === source?.labOrigin && pathname.startsWith('/lab/');
}

function mayServe(proxy: Proxy, { url, isLoopback }: Address): boolean {
  return !isLoopback || (proxy.isLoopback && isLab(url));
}

async function proxiesFor(target: Address): Promise<Proxy[] | undefined> {
  const settings = source && (await readSettings(source));
  if (!settings?.enabled) return undefined;
  dropUnused(settings);
  const proxies = toProxies(settings.list);
  if (proxies.length === 0) throw new NoProxyError('The list of proxies is empty.');
  const usable = proxies.filter((proxy) => mayServe(proxy, target));
  if (usable.length > 0 && !connectsDirectly(target.url.hostname, settings.direct)) return usable;
  noteUse({ proxy: 'direct' });
  return [];
}

function noneWorks(proxies: Proxy[], tried: number): NoProxyError {
  const now = Date.now();
  if (proxies.every(({ key }) => isPaused(health, key, now))) {
    const next = Math.min(...proxies.map(({ key }) => health.get(key)!.pausedUntil!));
    const seconds = Math.ceil((next - now) / 1000);
    return new NoProxyError(`No proxy works right now (${proxies.length} paused). Next try in ${seconds} s.`);
  }
  return new NoProxyError(`${tried} ${tried === 1 ? 'proxy' : 'proxies'} could not reach this site.`);
}

export async function throughPool<T>(
  target: Target,
  send: (proxy: Proxy | undefined) => Promise<T>,
): Promise<T> {
  const proxies = await proxiesFor(target);
  if (!proxies?.length) return send(undefined);
  const run = runs.getStore();
  const startedAt = run?.startedAt ?? Date.now();
  const { hostname: host } = target.url;
  const tried = new Set<Proxy>();
  while (tried.size < MOST_TRIES) {
    const [proxy] = rankProxies(
      proxies.filter((other) => !tried.has(other)),
      health,
      { now: Date.now(), keep: run?.keep, host, startedAt, loginHost: target.hasLogin ? host : undefined },
    );
    if (!proxy) break;
    tried.add(proxy);
    notePick(health, proxy.key, Date.now());
    if (run) run.keep = proxy.key;
    try {
      const result = await send(proxy);
      noteUse({ proxy: proxy.label });
      return result;
    } catch (err) {
      const problem = err instanceof ProxyError ? err.problem : undefined;
      noteUse({ proxy: proxy.label, problem });
      if (!problem) throw err;
      if (problem === 'unreachable' && target.hasLogin) break;
    }
  }
  throw noneWorks(proxies, tried.size);
}

export function proxyFetch(proxy: Proxy): typeof fetch {
  return (async (address: string, init: { signal?: AbortSignal } = {}) => {
    const url = new URL(address);
    const visit = runs.getStore() ?? { startedAt: Date.now() };
    const tunnel = await openTunnel(proxy, addressOf(url), init.signal);
    const before = tunnel.bytesRead - tunnel.readableLength;
    const client = connectOnce(url.origin, (options, callback) => {
      if (url.protocol === 'https:') return startTls({ ...options, httpSocket: tunnel }, callback);
      queueMicrotask(() => {
        const early = tunnel.read();
        callback(null, tunnel);
        if (early) tunnel.unshift(early);
      });
    });
    try {
      const response = await undiciFetch(url, { ...init, dispatcher: client });
      noteAnswer(health, proxy.key, url.hostname);
      void client.close();
      return response;
    } catch (err) {
      discard(tunnel);
      void client.destroy();
      if (!init.signal?.aborted && tunnel.bytesRead === before) {
        noteDrop(health, proxy.key, url.hostname, visit, Date.now());
      }
      throw err;
    }
  }) as unknown as typeof fetch;
}

export function proxyForPage(target: Target): Promise<Proxy | undefined> {
  return throughPool(target, async (proxy) => {
    if (proxy) discard(await openTunnel(proxy, addressOf(target.url)));
    return proxy;
  });
}

export interface PlaywrightProxy {
  server: string;
  username?: string;
  password?: string;
  bypass?: string;
}

export interface PageRelay {
  proxy: PlaywrightProxy;
  close(): void;
}

async function connectFor(proxy: Proxy, target: Address, signal: AbortSignal): Promise<Socket> {
  const proxies = await proxiesFor(target);
  signal.throwIfAborted();
  if (proxies?.some(({ key }) => key === proxy.key)) return openTunnel(proxy, addressOf(target.url), signal);
  if (proxies?.length !== 0) throw new ProxyError('refused');
  const { hostname, port } = target.url;
  const socket = net.connect({ port: Number(port || 80), host: hostname.replace(/^\[|\]$/g, ''), signal });
  await once(socket, 'connect');
  return socket;
}

export async function openRelay(proxy: Proxy, check: (host: string) => Promise<Address>): Promise<PageRelay> {
  const inThisRun = AsyncLocalStorage.snapshot();
  const clients = new Set<Socket>();
  const server = http.createServer((_req, res) => res.writeHead(405).end());
  server.on('connection', (client) => {
    keepOpen(proxy.key, client);
    clients.add(client);
    client.setMaxListeners(20).once('close', () => clients.delete(client));
  });
  server.on('connect', (req, client: Socket) => {
    const left = new AbortController();
    client.on('error', () => undefined).once('close', () => left.abort());
    inThisRun(async () => connectFor(proxy, await check(req.url!), left.signal))
      .then((tunnel) => {
        tunnel.on('error', () => undefined);
        if (client.destroyed || tunnel.destroyed) return [client, tunnel].forEach(discard);
        client.write('HTTP/1.1 200 Connected\r\n\r\n');
        pipeline(client, tunnel, client, () => undefined);
      })
      .catch(() => client.destroy());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const close = () => {
    server.close();
    clients.forEach(discard);
  };
  return { proxy: { server: `http://127.0.0.1:${port}` }, close };
}

export function windowProxy({ server, username, password = '' }: Proxy, isLab: boolean): PlaywrightProxy {
  return { server, ...(username ? { username, password } : {}), ...(isLab ? {} : { bypass: LOCAL_HOSTS }) };
}

export async function mayRequest(
  proxy: Proxy | undefined,
  target: Address,
  isTopLevel: boolean,
): Promise<boolean> {
  if (proxy) return mayServe(proxy, target);
  return !isTopLevel || !(await proxiesFor(target))?.length;
}

export async function testProxies(
  target: Address,
): Promise<{ id: string; ms: number; problem?: ProxyProblem }[]> {
  const settings = source && (await readSettings(source));
  const queue = toProxies(settings?.list ?? []).filter((proxy) => mayServe(proxy, target));
  const test = async (proxy: Proxy) => {
    const startedAt = Date.now();
    const problem = await openTunnel(proxy, addressOf(target.url)).then(
      (tunnel) => discard(tunnel),
      (err: ProxyError) => err.problem,
    );
    return { id: proxy.id, ms: Date.now() - startedAt, ...(problem ? { problem } : {}) };
  };
  const results = [];
  while (queue.length > 0) results.push(...(await Promise.all(queue.splice(0, TESTED_AT_ONCE).map(test))));
  return results;
}

export function proxyOverview({ enabled, direct, list }: ProxySettings = { enabled: false, direct: [], list: [] }): ProxyOverview {
  const now = Date.now();
  const iso = (time?: number) => (time === undefined ? undefined : new Date(time).toISOString());
  return {
    enabled,
    direct,
    proxies: toProxies(list).map(({ id, key, label, username, password }) => {
      const { visits = 0, lastUsedAt, pausedUntil, lastProblem } = health.get(key) ?? {};
      return {
        id,
        label,
        username: maskApiKey(username),
        hasPassword: Boolean(password),
        visits,
        lastUsedAt: iso(lastUsedAt),
        pausedUntil: isPaused(health, key, now) ? iso(pausedUntil) : undefined,
        lastProblem,
      };
    }),
  };
}
