import type { CheerioAPI } from 'cheerio';
import type {
  ExecutionResult,
  SiteBlueprint,
  ToolSourceMode,
} from '../../shared/types.js';
import type {
  PlaywrightStorageState,
  SessionVault,
} from '../store/sessionVault.js';

export const AUTH_EXPIRED_ERROR = 'Session expired — re-authenticate via web2mcp login';
export const BOT_BLOCKED_ERROR =
  'Blocked by anti-bot challenge — manual access or browser session required';

export const AUTH_PATH_RE = /(?:^|\/)(?:login|signin|sign-in|log-in|auth)(?:\/|$)/i;
const PASSWORD_INPUT_RE = /<input\b[^>]*\btype\s*=\s*(?:"password"|'password'|password\b)/i;
const BOT_CHALLENGE_STATUS_CODES = new Set([403, 429, 503]);
const BOT_CHALLENGE_MAX_HTML_CHARS = 60_000;
const CLOUDFLARE_CHALLENGE_RE =
  /cf-browser-verification|cf-turnstile|_cf_chl_|<title>\s*Just a moment\.\.\.\s*<\/title>/i;
const DATADOME_CHALLENGE_RE = /geo\.captcha-delivery\.com|\/dd\.js/i;
const PERIMETERX_CHALLENGE_RE = /_pxCaptcha/i;
const AKAMAI_DENIED_RE = /Access Denied/i;
const AKAMAI_REFERENCE_RE = /Reference\s+#/i;

export function isBotChallengePage(statusCode: number, html: string): boolean {
  if (!html) return false;
  const isChallengeStatus = BOT_CHALLENGE_STATUS_CODES.has(statusCode);
  if (!isChallengeStatus && html.length >= BOT_CHALLENGE_MAX_HTML_CHARS) {
    return false;
  }
  if (CLOUDFLARE_CHALLENGE_RE.test(html)) return true;
  if (DATADOME_CHALLENGE_RE.test(html)) return true;
  if (PERIMETERX_CHALLENGE_RE.test(html)) return true;
  if (AKAMAI_DENIED_RE.test(html) && AKAMAI_REFERENCE_RE.test(html)) return true;
  return false;
}

export interface SessionContext {
  sessionKey?: string;
  storageState?: PlaywrightStorageState;
  hasSession: boolean;
}

export async function resolveSessionContext(
  sessionVault: SessionVault | undefined,
  blueprint: SiteBlueprint,
): Promise<SessionContext> {
  if (!sessionVault) {
    return { hasSession: false };
  }
  const byId = await sessionVault.loadSession(blueprint.id);
  if (byId) {
    return {
      sessionKey: blueprint.id,
      storageState: byId,
      hasSession: true,
    };
  }
  if (blueprint.slug && blueprint.slug !== blueprint.id) {
    const bySlug = await sessionVault.loadSession(blueprint.slug);
    if (bySlug) {
      return {
        sessionKey: blueprint.slug,
        storageState: bySlug,
        hasSession: true,
      };
    }
  }
  return { hasSession: false };
}

export async function buildSameOriginSessionCookie(
  sessionVault: SessionVault | undefined,
  sessionKey: string | undefined,
  targetUrl: string,
  allowedOrigin: string,
): Promise<string | undefined> {
  if (!sessionVault || !sessionKey) return undefined;
  try {
    if (new URL(targetUrl).origin !== allowedOrigin) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  return sessionVault.buildCookieHeaderForUrl(sessionKey, targetUrl);
}

export function attachCookieHeader(
  headers: Record<string, string>,
  sessionCookie: string | undefined,
): Record<string, string> {
  if (!sessionCookie) return headers;
  const result = { ...headers };
  const existingKey = Object.keys(result).find((k) => k.toLowerCase() === 'cookie');
  if (existingKey) {
    const existingVal = result[existingKey].trim();
    result[existingKey] = existingVal ? `${existingVal}; ${sessionCookie}` : sessionCookie;
  } else {
    result.cookie = sessionCookie;
  }
  return result;
}

export function isRedirectedToAuthUrl(
  requestedUrl: string,
  finalUrl: string,
): boolean {
  try {
    const reqParsed = new URL(requestedUrl);
    const finalParsed = new URL(finalUrl);
    if (reqParsed.pathname === finalParsed.pathname) {
      return false;
    }
    return AUTH_PATH_RE.test(finalParsed.pathname);
  } catch {
    return false;
  }
}

export function hasPasswordLoginWall(html: string, $?: CheerioAPI): boolean {
  if ($) {
    return $('input[type="password"]').length > 0;
  }
  if (!html) return false;
  return PASSWORD_INPUT_RE.test(html);
}

export function isAuthProtectedSite(
  blueprint: SiteBlueprint,
  sessionCtx: SessionContext,
): boolean {
  return Boolean(blueprint.requiresAuth || sessionCtx.hasSession);
}

export function buildAuthExpiredResult(params: {
  blueprint: SiteBlueprint;
  toolName: string;
  url: string;
  sourceMode: ToolSourceMode;
  statusCode?: number;
  startedAt: number;
  now: string;
}): ExecutionResult {
  return {
    ok: false,
    siteId: params.blueprint.id,
    toolName: params.toolName,
    url: params.url,
    sourceMode: params.sourceMode,
    ...(params.statusCode !== undefined ? { statusCode: params.statusCode } : {}),
    blueprintVersion: params.blueprint.version,
    data: null,
    itemCount: 0,
    healed: false,
    validation: {
      valid: false,
      failureKind: 'empty_page',
      itemCount: 0,
      requiredCoverage: 0,
      typeAccuracy: 0,
      issues: [AUTH_EXPIRED_ERROR],
    },
    error: AUTH_EXPIRED_ERROR,
    errorKind: 'auth_expired',
    durationMs: Date.now() - params.startedAt,
    executedAt: params.now,
  };
}

export function buildBotBlockedResult(params: {
  blueprint: SiteBlueprint;
  toolName: string;
  url: string;
  sourceMode: ToolSourceMode;
  statusCode?: number;
  startedAt: number;
  now: string;
}): ExecutionResult {
  return {
    ok: false,
    siteId: params.blueprint.id,
    toolName: params.toolName,
    url: params.url,
    sourceMode: params.sourceMode,
    ...(params.statusCode !== undefined ? { statusCode: params.statusCode } : {}),
    blueprintVersion: params.blueprint.version,
    data: null,
    itemCount: 0,
    healed: false,
    validation: {
      valid: false,
      failureKind: 'empty_page',
      itemCount: 0,
      requiredCoverage: 0,
      typeAccuracy: 0,
      issues: [BOT_BLOCKED_ERROR],
    },
    error: BOT_BLOCKED_ERROR,
    errorKind: 'bot_blocked',
    durationMs: Date.now() - params.startedAt,
    executedAt: params.now,
  };
}
