import { AsyncLocalStorage } from 'node:async_hooks';
import type { Duplex } from 'node:stream';
import type { Socket } from 'node:net';
import { Agent, buildConnector, fetch as undiciFetch, Pool } from 'undici';
import type {
  ExecutionResult,
  ExitUse,
  ProxyOverview,
  ProxyProblem,
  ProxySettings,
} from '../../shared/types.js';
import { maskApiKey, type BlueprintStore } from '../store/blueprintStore.js';
import { connectsDirectly, toProxies, type Proxy } from './proxyList.js';
import {
  isPaused,
  noteFailure,
  notePick,
  noteTunnel,
  rankProxies,
  type ProxyHealth,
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

interface Run {
  uses: ExitUse[];
  keep?: string;
}

const health = new Map<string, ProxyHealth>();
const exits = new Map<string, { pool: Pool; agent: Agent }>();
const runs = new AsyncLocalStorage<Run>();
const startTls = buildConnector({});
let source: ProxySource | undefined;

export function useProxies(next: ProxySource): () => Promise<void> {
  source = next;
  return async () => {
    if (source !== next) return;
    source = undefined;
    const open = [...exits.values()];
    exits.clear();
    await Promise.all(open.flatMap(({ pool, agent }) => [pool.destroy(), agent.destroy()]));
  };
}

export function inRun<T>(job: () => Promise<T>): Promise<T> {
  return runs.getStore() ? job() : runs.run({ uses: [] }, job);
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

async function openTunnel(proxy: Proxy, target: string): Promise<Duplex> {
  const startedAt = Date.now();
  const failed = (problem: ProxyProblem) => {
    noteFailure(health, proxy.key, problem, startedAt, Date.now());
    return new ProxyError(problem);
  };
  const login = Buffer.from(`${proxy.username}:${proxy.password ?? ''}`).toString('base64');
  const answer = await exitOf(proxy)
    .pool.connect({
      path: target,
      headers: { host: target, ...(proxy.username ? { 'proxy-authorization': `Basic ${login}` } : {}) },
      signal: AbortSignal.timeout(TUNNEL_MS),
    })
    .catch((err: Error) => {
      throw failed(err.name === 'TimeoutError' ? 'timeout' : 'refused');
    });
  if (answer.statusCode === 200) {
    noteTunnel(health, proxy.key);
    return answer.socket;
  }
  discard(answer.socket);
  throw failed(answer.statusCode === 407 ? 'login' : 'unreachable');
}

function discard(socket: Duplex): void {
  socket.on('error', () => undefined).destroy();
}

function exitOf(proxy: Proxy) {
  const known = exits.get(proxy.key);
  if (known) return known;
  const connect: buildConnector.connector = (options, callback) => {
    const { protocol, hostname, port } = options;
    openTunnel(proxy, addressOf({ protocol, hostname, port })).then(
      (tunnel) => {
        const socket = tunnel as Socket;
        if (protocol === 'https:') startTls({ ...options, httpSocket: socket }, callback);
        else callback(null, socket);
      },
      (err: Error) => callback(err, null),
    );
  };
  const exit = {
    pool: new Pool(proxy.server, { connect: { timeout: TUNNEL_MS } }),
    agent: new Agent({ connect }),
  };
  exits.set(proxy.key, exit);
  return exit;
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

function dropUnlisted(proxies: Proxy[]): void {
  const listed = new Set(proxies.map(({ key }) => key));
  for (const key of health.keys()) if (!listed.has(key)) health.delete(key);
  for (const [key, { pool, agent }] of exits) {
    if (listed.has(key)) continue;
    exits.delete(key);
    void Promise.all([pool.close(), agent.close()]).catch(() => undefined);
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
  if (!settings) return undefined;
  const proxies = toProxies(settings.list);
  dropUnlisted(proxies);
  if (!settings.enabled) return undefined;
  if (proxies.length === 0) throw new NoProxyError('The list of proxies is empty.');
  const usable = proxies.filter((proxy) => mayServe(proxy, target));
  if (usable.length > 0 && !connectsDirectly(target.url.hostname, settings.direct)) return usable;
  noteUse({ proxy: 'direct' });
  return undefined;
}

function proxyProblem(err: unknown): ProxyProblem | undefined {
  for (let at = err; at instanceof Error; at = at.cause) if (at instanceof ProxyError) return at.problem;
  return undefined;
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
  if (!proxies) return send(undefined);
  const run = runs.getStore();
  const tried = new Set<Proxy>();
  while (tried.size < MOST_TRIES) {
    const [proxy] = rankProxies(
      proxies.filter((other) => !tried.has(other)),
      health,
      { now: Date.now(), keep: run?.keep, loginHost: target.hasLogin ? target.url.hostname : undefined },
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
      const problem = proxyProblem(err);
      noteUse({ proxy: proxy.label, problem });
      if (!problem) throw err;
      if (problem === 'unreachable' && target.hasLogin) break;
    }
  }
  throw noneWorks(proxies, tried.size);
}

export function proxyFetch(proxy: Proxy): typeof fetch {
  const { agent } = exitOf(proxy);
  return ((url: string, init: object) => undiciFetch(url, { ...init, dispatcher: agent })) as unknown as typeof fetch;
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

export function pageProxy({ server, username, password = '' }: Proxy): PlaywrightProxy {
  const escaped = (text: string) => text.replaceAll('%', '%25');
  return { server, ...(username ? { username: escaped(username), password: escaped(password) } : {}) };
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
  return !isTopLevel || (await proxiesFor(target)) === undefined;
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
