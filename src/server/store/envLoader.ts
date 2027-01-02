import fs from 'node:fs';
import path from 'node:path';
import { FORMER_NAME } from '../../shared/formerName.js';

export interface LoadDotEnvResult {
  loaded: number;
  path: string;
  exists: boolean;
}

const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

function parseEnvValue(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replace(/\\n/g, '\n')
      .replace(/\\r/g, '\r')
      .replace(/\\t/g, '\t')
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\');
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1);
  }
  return trimmed.replace(/\s+#.*$/, '').trim();
}

export function adoptFormerEnv(env: NodeJS.ProcessEnv = process.env): void {
  const prefix = `${FORMER_NAME.toUpperCase()}_`;
  for (const [key, value] of Object.entries(env)) {
    if (key.startsWith(prefix)) env[`UNLATCH_${key.slice(prefix.length)}`] ??= value;
  }
}

export function loadDotEnv(envPath?: string): LoadDotEnvResult {
  const result = readDotEnv(envPath);
  adoptFormerEnv();
  return result;
}

function readDotEnv(envPath?: string): LoadDotEnvResult {
  const resolvedPath = envPath
    ? path.resolve(envPath)
    : path.resolve(process.cwd(), '.env');

  if (!fs.existsSync(resolvedPath)) {
    return {
      loaded: 0,
      path: resolvedPath,
      exists: false,
    };
  }

  const content = fs.readFileSync(resolvedPath, 'utf8').replace(/^\uFEFF/, '');
  const lines = content.split(/\r?\n/);
  let loaded = 0;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }

    const normalized = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eqIdx = normalized.indexOf('=');
    if (eqIdx <= 0) {
      continue;
    }

    const key = normalized.slice(0, eqIdx).trim();
    if (!ENV_KEY_PATTERN.test(key)) {
      continue;
    }

    if (key in process.env) {
      continue;
    }

    const value = parseEnvValue(normalized.slice(eqIdx + 1));
    process.env[key] = value;
    loaded += 1;
  }

  return {
    loaded,
    path: resolvedPath,
    exists: true,
  };
}
