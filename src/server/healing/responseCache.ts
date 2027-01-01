import type { ExecutionResult } from '../../shared/types.js';

export const DEFAULT_RESPONSE_CACHE_MAX_ENTRIES = 200;

export interface ResponseCacheKeyInput {
  siteId: string;
  siteVersion: number;
  toolName: string;
  params?: Record<string, unknown>;
  hasSession?: boolean;
}

export interface CachedResponseHit {
  result: ExecutionResult;
  ageMs: number;
}

interface CacheEntry {
  siteId: string;
  result: ExecutionResult;
  storedAt: number;
  expiresAt: number;
}

function deepClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function stableSerialize(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableSerialize(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableSerialize(obj[k])}`).join(',')}}`;
}

export function buildResponseCacheKey(input: ResponseCacheKeyInput): string {
  const serializedParams = stableSerialize(input.params ?? {});
  const sessionSegment = input.hasSession ? 'session' : 'anon';
  return `${input.siteId}::v${input.siteVersion}::${input.toolName}::${sessionSegment}::${serializedParams}`;
}

export class ToolResponseCache {
  private readonly maxEntries: number;
  private readonly entries = new Map<string, CacheEntry>();

  constructor(maxEntries: number = DEFAULT_RESPONSE_CACHE_MAX_ENTRIES) {
    this.maxEntries = Math.max(1, Math.floor(maxEntries));
  }

  get(key: string): CachedResponseHit | undefined {
    const entry = this.entries.get(key);
    if (!entry) {
      return undefined;
    }
    const now = Date.now();
    if (now >= entry.expiresAt) {
      this.entries.delete(key);
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return {
      result: deepClone(entry.result),
      ageMs: Math.max(0, now - entry.storedAt),
    };
  }

  set(key: string, result: ExecutionResult, ttlSeconds: number): void {
    if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
      this.entries.delete(key);
      return;
    }
    const now = Date.now();
    if (this.entries.has(key)) {
      this.entries.delete(key);
    }
    if (this.entries.size >= this.maxEntries) {
      this.pruneExpired(now);
    }
    while (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }
    const siteIdFromKey = key.includes('::') ? key.slice(0, key.indexOf('::')) : '';
    this.entries.set(key, {
      siteId: result.siteId || siteIdFromKey,
      result: deepClone(result),
      storedAt: now,
      expiresAt: now + ttlSeconds * 1000,
    });
  }

  invalidateSite(siteId: string): void {
    const prefix = `${siteId}::`;
    for (const [key, entry] of this.entries.entries()) {
      if (entry.siteId === siteId || key.startsWith(prefix)) {
        this.entries.delete(key);
      }
    }
  }

  clear(): void {
    this.entries.clear();
  }

  size(): number {
    this.pruneExpired(Date.now());
    return this.entries.size;
  }

  private pruneExpired(now: number): void {
    for (const [key, entry] of this.entries.entries()) {
      if (now >= entry.expiresAt) {
        this.entries.delete(key);
      }
    }
  }
}

export function createToolResponseCache(
  maxEntries: number = DEFAULT_RESPONSE_CACHE_MAX_ENTRIES,
): ToolResponseCache {
  return new ToolResponseCache(maxEntries);
}

export const toolResponseCache: ToolResponseCache = createToolResponseCache(
  DEFAULT_RESPONSE_CACHE_MAX_ENTRIES,
);
