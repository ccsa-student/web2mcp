import type { ProxyProblem } from '../../shared/types.js';
import { sha256, type Proxy } from './proxyList.js';

const FIRST_PAUSE_MS = 30_000;
const LONGEST_PAUSE_MS = 600_000;
const MOST_DROPS = 3;

export interface ProxyHealth {
  visits: number;
  failures: number;
  lastPick: number;
  lastUsedAt?: number;
  pausedAt?: number;
  pausedUntil?: number;
  lastProblem?: ProxyProblem;
  drops?: number;
  lastDrop?: object;
}

type HealthMap = Map<string, ProxyHealth>;

function healthOf(health: HealthMap, key: string): ProxyHealth {
  const known = health.get(key) ?? { visits: 0, failures: 0, lastPick: 0 };
  health.set(key, known);
  return known;
}

export function isPaused(health: HealthMap, key: string, now: number): boolean {
  return (health.get(key)?.pausedUntil ?? 0) > now;
}

export function rankProxies(
  proxies: Proxy[],
  health: HealthMap,
  { now, loginHost, keep }: { now: number; loginHost?: string; keep?: string },
): Proxy[] {
  const ready = proxies.filter(({ key }) => !isPaused(health, key, now));
  if (loginHost) {
    const host = loginHost.replace(/^www\./, '');
    const rank = new Map(ready.map((proxy) => [proxy, sha256(`${host}\n${proxy.id}`)]));
    return ready.sort((a, b) => (rank.get(a)! < rank.get(b)! ? 1 : -1));
  }
  const lastPick = ({ key }: Proxy) => (key === keep ? -1 : (health.get(key)?.lastPick ?? 0));
  return ready.sort((a, b) => lastPick(a) - lastPick(b));
}

export function notePick(health: HealthMap, key: string, now: number): void {
  const picked = healthOf(health, key);
  picked.lastPick = 1 + Math.max(...[...health.values()].map(({ lastPick }) => lastPick));
  picked.lastUsedAt = now;
  picked.visits += 1;
}

export function noteTunnel(health: HealthMap, key: string): void {
  Object.assign(healthOf(health, key), {
    failures: 0,
    pausedAt: undefined,
    pausedUntil: undefined,
    lastProblem: undefined,
  });
}

export function noteFailure(
  health: HealthMap,
  key: string,
  problem: ProxyProblem,
  startedAt: number,
  now: number,
): void {
  const failed = healthOf(health, key);
  if (failed.pausedAt !== undefined && startedAt <= failed.pausedAt) return;
  failed.lastProblem = problem;
  if (problem === 'unreachable') return;
  failed.failures += 1;
  failed.pausedAt = now;
  failed.pausedUntil = now + Math.min(LONGEST_PAUSE_MS, FIRST_PAUSE_MS * 2 ** (failed.failures - 1));
}

export function noteAnswer(health: HealthMap, key: string): void {
  healthOf(health, key).drops = 0;
}

export function noteDrop(health: HealthMap, key: string, visit: object, now: number): void {
  const dropped = healthOf(health, key);
  if (dropped.lastDrop === visit) return;
  dropped.lastDrop = visit;
  dropped.drops = (dropped.drops ?? 0) + 1;
  if (dropped.drops >= MOST_DROPS) noteFailure(health, key, 'dropped', now, now);
}
