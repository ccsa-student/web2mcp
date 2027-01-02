import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { FORMER_NAME } from '../../shared/formerName.js';
import type { SessionStatus } from '../../shared/types.js';
import { resolveDefaultDataDir } from './dataDir.js';

export interface PlaywrightCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
}

export interface PlaywrightOriginStorage {
  origin: string;
  localStorage: Array<{ name: string; value: string }>;
}

export interface PlaywrightStorageState {
  cookies: PlaywrightCookie[];
  origins: PlaywrightOriginStorage[];
}

export interface SessionVault {
  readonly dataDir: string;
  readonly sessionsDir: string;
  saveSession(siteId: string, storageState: PlaywrightStorageState): Promise<SessionStatus>;
  loadSession(siteId: string): Promise<PlaywrightStorageState | undefined>;
  getSessionStatus(siteId: string): Promise<SessionStatus>;
  deleteSession(siteId: string): Promise<boolean>;
  buildCookieHeaderForUrl(siteId: string, rawUrl: string): Promise<string | undefined>;
}

interface EncryptedSessionEnvelope {
  version: 1;
  alg: 'aes-256-gcm';
  salt: string;
  iv: string;
  tag: string;
  ciphertext: string;
  updatedAt: string;
}

interface DecryptedSessionPayload {
  storageState: PlaywrightStorageState;
  updatedAt: string;
}

const KEY_LENGTH = 32;
const SALT_LENGTH = 16;
const IV_LENGTH = 12;

function sanitizeSiteId(siteId: string): string {
  const cleaned = siteId.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/^_+|_+$/g, '');
  if (!cleaned) {
    throw new Error('Invalid siteId for session vault');
  }
  return cleaned;
}

function normalizeStorageState(input: PlaywrightStorageState): PlaywrightStorageState {
  const cookies: PlaywrightCookie[] = Array.isArray(input.cookies)
    ? input.cookies
        .filter(
          (c): c is PlaywrightCookie =>
            Boolean(c) &&
            typeof c.name === 'string' &&
            typeof c.value === 'string' &&
            typeof c.domain === 'string',
        )
        .map((c) => ({
          name: c.name,
          value: c.value,
          domain: c.domain,
          path: typeof c.path === 'string' && c.path.length > 0 ? c.path : '/',
          expires: typeof c.expires === 'number' && Number.isFinite(c.expires) ? c.expires : -1,
          ...(typeof c.httpOnly === 'boolean' ? { httpOnly: c.httpOnly } : {}),
          ...(typeof c.secure === 'boolean' ? { secure: c.secure } : {}),
          ...(c.sameSite === 'Strict' || c.sameSite === 'Lax' || c.sameSite === 'None'
            ? { sameSite: c.sameSite }
            : {}),
        }))
    : [];

  const origins: PlaywrightOriginStorage[] = Array.isArray(input.origins)
    ? input.origins
        .filter(
          (o): o is PlaywrightOriginStorage =>
            Boolean(o) && typeof o.origin === 'string' && Array.isArray(o.localStorage),
        )
        .map((o) => ({
          origin: o.origin,
          localStorage: o.localStorage
            .filter((entry) => Boolean(entry) && typeof entry.name === 'string' && typeof entry.value === 'string')
            .map((entry) => ({ name: entry.name, value: entry.value })),
        }))
    : [];

  return { cookies, origins };
}

function computeSessionMetadata(
  storageState: PlaywrightStorageState,
  updatedAt: string,
): SessionStatus {
  const originsSet = new Set<string>();
  const originHosts = new Set<string>();

  for (const originEntry of storageState.origins) {
    if (!originEntry.origin) continue;
    originsSet.add(originEntry.origin);
    try {
      originHosts.add(new URL(originEntry.origin).hostname.toLowerCase());
    } catch {
      void 0;
    }
  }

  const nowSec = Date.now() / 1000;
  const futureExpiries: number[] = [];
  const allPositiveExpiries: number[] = [];

  for (const cookie of storageState.cookies) {
    const bareDomain = cookie.domain.trim().replace(/^\./, '').toLowerCase();
    if (bareDomain && !originHosts.has(bareDomain)) {
      originsSet.add(bareDomain);
    }
    if (typeof cookie.expires === 'number' && Number.isFinite(cookie.expires) && cookie.expires > 0) {
      allPositiveExpiries.push(cookie.expires);
      if (cookie.expires > nowSec) {
        futureExpiries.push(cookie.expires);
      }
    }
  }

  let expiresAt: string | undefined;
  if (futureExpiries.length > 0) {
    expiresAt = new Date(Math.min(...futureExpiries) * 1000).toISOString();
  } else if (allPositiveExpiries.length > 0) {
    expiresAt = new Date(Math.max(...allPositiveExpiries) * 1000).toISOString();
  }

  const origins = Array.from(originsSet);

  return {
    hasSession: true,
    updatedAt,
    cookieCount: storageState.cookies.length,
    ...(origins.length > 0 ? { origins } : {}),
    ...(expiresAt ? { expiresAt } : {}),
  };
}

export function cookieMatchesDomain(cookieDomain: string, targetHost: string): boolean {
  const normalizedCookieDomain = cookieDomain.trim().toLowerCase();
  const normalizedTarget = targetHost.trim().toLowerCase();
  if (!normalizedCookieDomain || !normalizedTarget) {
    return false;
  }

  const isTargetIp = net.isIP(normalizedTarget.replace(/^\[|\]$/g, '')) !== 0;

  if (normalizedCookieDomain.startsWith('.')) {
    const bare = normalizedCookieDomain.slice(1);
    if (!bare) return false;
    if (isTargetIp) {
      return normalizedTarget === bare;
    }
    return normalizedTarget === bare || normalizedTarget.endsWith(`.${bare}`);
  }

  return normalizedTarget === normalizedCookieDomain;
}

function cookieMatchesPath(cookiePath: string, targetPath: string): boolean {
  const normalizedCookiePath = cookiePath && cookiePath.startsWith('/') ? cookiePath : '/';
  const normalizedTargetPath = targetPath && targetPath.startsWith('/') ? targetPath : '/';

  if (normalizedTargetPath === normalizedCookiePath) {
    return true;
  }
  if (normalizedCookiePath.endsWith('/')) {
    return normalizedTargetPath.startsWith(normalizedCookiePath);
  }
  return normalizedTargetPath.startsWith(`${normalizedCookiePath}/`);
}

async function ensureDir(dirPath: string): Promise<void> {
  await fsp.mkdir(dirPath, { recursive: true });
}

async function atomicWriteFile(
  filePath: string,
  content: string,
  mode?: number,
): Promise<void> {
  const dir = path.dirname(filePath);
  await ensureDir(dir);
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  await fsp.writeFile(tmpPath, content, {
    encoding: 'utf8',
    ...(mode !== undefined ? { mode } : {}),
  });

  let lastErr: unknown;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await fsp.rename(tmpPath, filePath);
      return;
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') {
        await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
        continue;
      }
      break;
    }
  }

  try {
    if (fs.existsSync(tmpPath)) {
      await fsp.unlink(tmpPath);
    }
  } catch {
    void 0;
  }
  throw lastErr;
}

export function createSessionVault(
  dataDir: string = resolveDefaultDataDir(),
): SessionVault {
  const resolvedDir = path.resolve(dataDir);
  const sessionsDir = path.join(resolvedDir, 'sessions');
  const keyFilePath = path.join(resolvedDir, '.session-key');

  function resolveSessionFile(siteId: string): { safeId: string; filePath: string } {
    const safeId = sanitizeSiteId(siteId);
    const filePath = path.resolve(sessionsDir, `${safeId}.enc.json`);
    const resolvedSessionsPrefix = `${path.resolve(sessionsDir)}${path.sep}`;
    if (!filePath.startsWith(resolvedSessionsPrefix)) {
      throw new Error('Resolved session file escapes sessions directory');
    }
    return { safeId, filePath };
  }

  async function resolveMasterSecret(): Promise<string> {
    const envSecret = process.env.UNLATCH_SESSION_SECRET?.trim();
    if (envSecret && envSecret.length > 0) {
      return envSecret;
    }

    try {
      const existing = (await fsp.readFile(keyFilePath, 'utf8')).trim();
      if (existing.length > 0) {
        return existing;
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT') {
        throw err;
      }
    }

    await ensureDir(resolvedDir);
    const generated = crypto.randomBytes(KEY_LENGTH).toString('hex');
    const tmpPath = `${keyFilePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    await fsp.writeFile(tmpPath, `${generated}\n`, { encoding: 'utf8', mode: 0o600 });

    try {
      await fsp.link(tmpPath, keyFilePath);
      await fsp.unlink(tmpPath).catch(() => undefined);
      await fsp.chmod(keyFilePath, 0o600).catch(() => undefined);
      return generated;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EEXIST') {
        await fsp.unlink(tmpPath).catch(() => undefined);
        const existing = (await fsp.readFile(keyFilePath, 'utf8')).trim();
        if (existing.length > 0) {
          return existing;
        }
      }
      await fsp.rename(tmpPath, keyFilePath);
      await fsp.chmod(keyFilePath, 0o600).catch(() => undefined);
      return generated;
    }
  }

  function deriveKey(masterSecret: string, salt: Buffer): Buffer {
    return crypto.scryptSync(masterSecret, salt, KEY_LENGTH);
  }

  async function readDecryptedPayload(
    siteId: string,
  ): Promise<DecryptedSessionPayload | undefined> {
    const { safeId, filePath } = resolveSessionFile(siteId);
    let raw: string;
    try {
      raw = await fsp.readFile(filePath, 'utf8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        return undefined;
      }
      throw err;
    }

    let envelope: EncryptedSessionEnvelope;
    try {
      envelope = JSON.parse(raw) as EncryptedSessionEnvelope;
    } catch {
      return undefined;
    }

    if (
      !envelope ||
      envelope.version !== 1 ||
      envelope.alg !== 'aes-256-gcm' ||
      typeof envelope.salt !== 'string' ||
      typeof envelope.iv !== 'string' ||
      typeof envelope.tag !== 'string' ||
      typeof envelope.ciphertext !== 'string'
    ) {
      return undefined;
    }

    try {
      const masterSecret = await resolveMasterSecret();
      const salt = Buffer.from(envelope.salt, 'base64');
      const iv = Buffer.from(envelope.iv, 'base64');
      const tag = Buffer.from(envelope.tag, 'base64');
      const ciphertext = Buffer.from(envelope.ciphertext, 'base64');
      const key = deriveKey(masterSecret, salt);

      const decrypt = (name: string) => {
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
        decipher.setAAD(Buffer.from(`${name}:session:v1:${safeId}`, 'utf8'));
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
      };
      let plaintext: string;
      try {
        plaintext = decrypt('unlatch');
      } catch {
        plaintext = decrypt(FORMER_NAME);
      }
      const parsed = JSON.parse(plaintext) as DecryptedSessionPayload;
      if (!parsed || !parsed.storageState) {
        return undefined;
      }
      return {
        storageState: normalizeStorageState(parsed.storageState),
        updatedAt:
          typeof parsed.updatedAt === 'string'
            ? parsed.updatedAt
            : envelope.updatedAt || new Date().toISOString(),
      };
    } catch {
      return undefined;
    }
  }

  return {
    dataDir: resolvedDir,
    sessionsDir,

    async saveSession(
      siteId: string,
      storageState: PlaywrightStorageState,
    ): Promise<SessionStatus> {
      const { safeId, filePath } = resolveSessionFile(siteId);
      const normalized = normalizeStorageState(storageState);
      const updatedAt = new Date().toISOString();
      const masterSecret = await resolveMasterSecret();
      const salt = crypto.randomBytes(SALT_LENGTH);
      const iv = crypto.randomBytes(IV_LENGTH);
      const key = deriveKey(masterSecret, salt);

      const payload: DecryptedSessionPayload = {
        storageState: normalized,
        updatedAt,
      };
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(Buffer.from(`unlatch:session:v1:${safeId}`, 'utf8'));
      const ciphertext = Buffer.concat([
        cipher.update(JSON.stringify(payload), 'utf8'),
        cipher.final(),
      ]);
      const tag = cipher.getAuthTag();

      const envelope: EncryptedSessionEnvelope = {
        version: 1,
        alg: 'aes-256-gcm',
        salt: salt.toString('base64'),
        iv: iv.toString('base64'),
        tag: tag.toString('base64'),
        ciphertext: ciphertext.toString('base64'),
        updatedAt,
      };

      await atomicWriteFile(filePath, `${JSON.stringify(envelope, null, 2)}\n`, 0o600);
      return computeSessionMetadata(normalized, updatedAt);
    },

    async loadSession(siteId: string): Promise<PlaywrightStorageState | undefined> {
      const decrypted = await readDecryptedPayload(siteId);
      return decrypted?.storageState;
    },

    async getSessionStatus(siteId: string): Promise<SessionStatus> {
      const decrypted = await readDecryptedPayload(siteId);
      if (!decrypted) {
        return { hasSession: false };
      }
      return computeSessionMetadata(decrypted.storageState, decrypted.updatedAt);
    },

    async deleteSession(siteId: string): Promise<boolean> {
      const { filePath } = resolveSessionFile(siteId);
      try {
        await fsp.unlink(filePath);
        return true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'ENOENT') {
          return false;
        }
        throw err;
      }
    },

    async buildCookieHeaderForUrl(siteId: string, rawUrl: string): Promise<string | undefined> {
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(rawUrl);
      } catch {
        return undefined;
      }

      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        return undefined;
      }

      const storageState = await this.loadSession(siteId);
      if (!storageState || storageState.cookies.length === 0) {
        return undefined;
      }

      const targetHost = parsedUrl.hostname.toLowerCase();
      const targetPath = parsedUrl.pathname || '/';
      const isHttps = parsedUrl.protocol === 'https:';
      const nowSec = Date.now() / 1000;

      const matching = storageState.cookies.filter((cookie) => {
        if (!cookie.name) return false;
        if (typeof cookie.expires === 'number' && cookie.expires > 0 && cookie.expires <= nowSec) {
          return false;
        }
        if (cookie.secure && !isHttps) {
          return false;
        }
        if (!cookieMatchesDomain(cookie.domain, targetHost)) {
          return false;
        }
        if (!cookieMatchesPath(cookie.path, targetPath)) {
          return false;
        }
        return true;
      });

      if (matching.length === 0) {
        return undefined;
      }

      matching.sort((a, b) => (b.path?.length ?? 1) - (a.path?.length ?? 1));
      return matching.map((c) => `${c.name}=${c.value}`).join('; ');
    },
  };
}

export const sessionVault: SessionVault = createSessionVault();
