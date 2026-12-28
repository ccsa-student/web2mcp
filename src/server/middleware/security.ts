import crypto from 'node:crypto';
import type { NextFunction, Request, RequestHandler, Response } from 'express';

export type CorsPolicy = 'loopback' | 'custom';

export interface SecurityStatus {
  authRequired: boolean;
  corsPolicy: CorsPolicy;
  hostGuardEnabled: boolean;
}

export interface SecurityMiddlewareOptions {
  apiToken?: string;
  allowedOrigins?: string[];
  allowedHosts?: string[];
  bindHost?: string;
  hostGuardEnabled?: boolean;
}

export interface SecurityBundle {
  status: SecurityStatus;
  authEnabled: boolean;
  middleware: RequestHandler;
  authMiddleware: RequestHandler;
}

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function parseCommaList(raw?: string): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function normalizeHostname(raw: string): string {
  return raw.trim().toLowerCase().replace(/^\[|\]$/g, '');
}

export function isLoopbackHost(host?: string): boolean {
  if (!host) return false;
  return LOOPBACK_HOSTNAMES.has(host.trim().toLowerCase());
}

function parseHostHeaderHostname(hostHeader?: string): string | null {
  if (!hostHeader || typeof hostHeader !== 'string') return null;
  const trimmed = hostHeader.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  try {
    const parsed = new URL(`http://${trimmed}`);
    return parsed.hostname.toLowerCase();
  } catch {
    return null;
  }
}

function isProtectedPath(pathname: string): boolean {
  const normalized = pathname.toLowerCase();
  return (
    normalized === '/api' ||
    normalized.startsWith('/api/') ||
    normalized === '/mcp' ||
    normalized.startsWith('/mcp/')
  );
}

function timingSafeTokenMatch(candidate: string, expected: string): boolean {
  const candidateDigest = crypto.createHash('sha256').update(candidate, 'utf8').digest();
  const expectedDigest = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(candidateDigest, expectedDigest);
}

function extractRequestToken(req: Request): string | null {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string') {
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (match && match[1].trim().length > 0) {
      return match[1].trim();
    }
  }

  const apiKeyHeader = req.headers['x-api-key'];
  if (typeof apiKeyHeader === 'string' && apiKeyHeader.trim().length > 0) {
    return apiKeyHeader.trim();
  }

  return null;
}

function isOriginAllowed(origin: string, customAllowedOrigins: Set<string>): boolean {
  if (customAllowedOrigins.has('*') || customAllowedOrigins.has(origin.toLowerCase())) {
    return true;
  }

  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:') {
      return false;
    }
    return LOOPBACK_HOSTNAMES.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function isHostAllowed(hostname: string, customAllowedHosts: Set<string>): boolean {
  const normalized = normalizeHostname(hostname);
  if (normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '::1') {
    return true;
  }
  return customAllowedHosts.has(normalized);
}

export function assertSafeBindConfig(
  host: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (isLoopbackHost(host)) {
    return;
  }
  const hasToken = typeof env.WEB2MCP_API_TOKEN === 'string' && env.WEB2MCP_API_TOKEN.trim().length > 0;
  const allowUnauthenticated = env.WEB2MCP_ALLOW_UNAUTHENTICATED_REMOTE === 'true';
  if (!hasToken && !allowUnauthenticated) {
    throw new Error(
      `Refusing to bind web2mcp to non-loopback host "${host}" without authentication. ` +
        'Set WEB2MCP_API_TOKEN to protect /api and /mcp routes, or explicitly set WEB2MCP_ALLOW_UNAUTHENTICATED_REMOTE=true to override.',
    );
  }
}

export function createSecurityBundle(options: SecurityMiddlewareOptions = {}): SecurityBundle {
  const rawToken = options.apiToken !== undefined ? options.apiToken : process.env.WEB2MCP_API_TOKEN;
  const apiToken = typeof rawToken === 'string' ? rawToken.trim() : '';
  const authRequired = apiToken.length > 0;

  const envOrigins = parseCommaList(process.env.WEB2MCP_ALLOWED_ORIGINS);
  const configuredOrigins = options.allowedOrigins ?? envOrigins;
  const customAllowedOrigins = new Set(configuredOrigins.map((origin) => origin.trim().toLowerCase()).filter(Boolean));
  const corsPolicy: CorsPolicy = customAllowedOrigins.size > 0 ? 'custom' : 'loopback';

  const envHosts = parseCommaList(process.env.WEB2MCP_ALLOWED_HOSTS);
  const configuredHosts = options.allowedHosts ?? envHosts;
  const customAllowedHosts = new Set(configuredHosts.map(normalizeHostname).filter(Boolean));

  const bindHost = options.bindHost ?? process.env.HOST ?? '127.0.0.1';
  const hostGuardEnabled =
    options.hostGuardEnabled !== undefined ? options.hostGuardEnabled : isLoopbackHost(bindHost);

  const status: SecurityStatus = {
    authRequired,
    corsPolicy,
    hostGuardEnabled,
  };

  const middleware: RequestHandler = (req: Request, res: Response, next: NextFunction) => {
    if (hostGuardEnabled) {
      const hostname = parseHostHeaderHostname(req.headers.host);
      if (!hostname || !isHostAllowed(hostname, customAllowedHosts)) {
        res.status(403).json({ error: 'Forbidden Host header' });
        return;
      }
    }

    const originHeader = req.headers.origin;
    const hasOrigin = typeof originHeader === 'string' && originHeader.trim().length > 0;
    const protectedPath = isProtectedPath(req.path);

    if (hasOrigin) {
      const origin = originHeader.trim();
      if (isOriginAllowed(origin, customAllowedOrigins)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
        res.setHeader(
          'Access-Control-Allow-Headers',
          'Content-Type, Authorization, X-API-Key, Mcp-Session-Id, Last-Event-ID, Accept',
        );
        res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');
        if (req.method === 'OPTIONS') {
          res.status(204).end();
          return;
        }
      } else if (req.method === 'OPTIONS' || protectedPath) {
        res.status(403).json({ error: 'Forbidden Origin header' });
        return;
      }
    } else if (req.method === 'OPTIONS' && protectedPath) {
      res.status(204).end();
      return;
    }

    if (authRequired && protectedPath) {
      const candidate = extractRequestToken(req);
      if (!candidate || !timingSafeTokenMatch(candidate, apiToken)) {
        res.status(401).json({ error: 'Unauthorized', authRequired: true });
        return;
      }
    }

    next();
  };

  const authMiddleware: RequestHandler = (req: Request, res: Response, next: NextFunction) => {
    if (authRequired) {
      const candidate = extractRequestToken(req);
      if (!candidate || !timingSafeTokenMatch(candidate, apiToken)) {
        res.status(401).json({ error: 'Unauthorized', authRequired: true });
        return;
      }
    }
    next();
  };

  return {
    status,
    authEnabled: authRequired,
    middleware,
    authMiddleware,
  };
}
