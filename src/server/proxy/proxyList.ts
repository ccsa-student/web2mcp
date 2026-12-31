import crypto from 'node:crypto';
import type { StoredProxy } from '../../shared/types.js';
import { assertSafeProxyHost } from '../discovery/fetcher.js';

export const MOST_PROXIES = 50;
const MOST_CHARACTERS = 500;
const COLON_FORM = /^([^\s:/?#@[\]]+|\[[\da-f:.]+\]):(\d{1,5})(?::([^:]*):(.*))?$/i;

export interface Proxy {
  id: string;
  key: string;
  label: string;
  server: string;
  username?: string;
  password?: string;
  isLoopback: boolean;
}

interface LineError {
  line: number;
  reason: string;
}

export function sha256(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function readLine(line: string): StoredProxy | string {
  if (line.length > MOST_CHARACTERS) return `Longer than ${MOST_CHARACTERS} characters`;
  const scheme = /^([a-z][a-z\d+.-]*):\/\//i.exec(line)?.[1].toLowerCase();
  if (scheme?.startsWith('socks')) return 'SOCKS is not supported';
  if (scheme && !/^https?$/.test(scheme)) return 'Only http:// and https:// proxies are supported';

  const [, host, givenPort, ...givenLogin] = (!scheme && COLON_FORM.exec(line)) || [];
  const address = scheme ? line : `http://${host}:${givenPort}`;
  if ((!scheme && !host) || !URL.canParse(address)) {
    return 'Write http://user:password@host:port, host:port or host:port:user:password';
  }
  const url = new URL(address);
  if (url.pathname !== '/' || url.search || url.hash) return 'Nothing may follow the port';
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  if (port === '0') return 'The port must be between 1 and 65535';
  try {
    assertSafeProxyHost(url.hostname);
  } catch {
    return 'This address is not allowed for a proxy';
  }

  let [username, password] = givenLogin;
  if (scheme) {
    try {
      [username, password] = [url.username, url.password].map(decodeURIComponent);
    } catch {
      return 'Write % in a user name or password as %25';
    }
  }
  if (password && !username) return 'A password needs a user name';
  const server = `${url.protocol}//${url.hostname}:${port}`;
  return {
    id: sha256(`${server}\n${username ?? ''}`).slice(0, 12),
    server,
    ...(username ? { username } : {}),
    ...(password ? { password } : {}),
  };
}

export function parseProxyLines(text: string): { proxies: StoredProxy[] } | { errors: LineError[] } {
  const proxies: StoredProxy[] = [];
  const errors: LineError[] = [];
  for (const [at, raw] of text.split('\n').entries()) {
    const line = raw.trim();
    if (!line) continue;
    if (proxies.length + errors.length >= MOST_PROXIES) {
      errors.push({ line: at + 1, reason: `More than ${MOST_PROXIES} proxies` });
      break;
    }
    const read = readLine(line);
    if (typeof read === 'string') errors.push({ line: at + 1, reason: read });
    else proxies.push(read);
  }
  return errors.length > 0 ? { errors } : { proxies };
}

export function toProxies(list: StoredProxy[]): Proxy[] {
  return list.map((stored, at) => ({
    ...stored,
    key: sha256(JSON.stringify([stored.server, stored.username, stored.password])),
    label: `${at + 1} · ${stored.server.replace(/^https?:\/\//, '')}`,
    isLoopback: /^https?:\/\/(localhost|127(\.\d+){3}|\[::1\]):/.test(stored.server),
  }));
}

export function readDirectHost(text: string): string | undefined {
  const address = `http://${text.trim()}`;
  if (!URL.canParse(address)) return undefined;
  const { href, hostname } = new URL(address);
  const isHost = hostname.length <= 253 && href === `http://${hostname}/` && /^([a-z\d.-]+|\[[\da-f:]+\])$/.test(hostname);
  return isHost ? hostname.replace(/\.$/, '') : undefined;
}

export function connectsDirectly(hostname: string, direct: string[]): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  return direct.some((listed) => host === listed || host.endsWith(`.${listed}`));
}
