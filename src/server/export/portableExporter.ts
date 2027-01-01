import fsp from 'node:fs/promises';
import path from 'node:path';
import { findApiTool } from '../../shared/capturedApis.js';
import { effectOf } from '../../shared/requests.js';
import { liveTools } from '../../shared/siteTree.js';
import type { ExportedFile, PortableExportBundle, SiteBlueprint, ToolSpec } from '../../shared/types.js';
import { DATE_WITHIN_RE } from '../discovery/fingerprint.js';
import { PREFERRED_COLLECTION_KEYS } from '../discovery/apiPromoter.js';
import {
  ACTION_KEY,
  JOINED_VERB,
  NOT_JOINED,
  NOUNS,
  READ_WORDS,
  SEARCH_KEY,
  WORD_ENDING,
  WRITE_WORDS,
} from '../discovery/apiPatterns.js';
import { BARE_ACTION } from '../growth/linkPatterns.js';
import { AUTH_PATH_RE } from '../healing/authGuard.js';
import { MAINTENANCE_PATTERNS } from '../healing/contractValidator.js';
import { COMMON_ITEMS_PATHS } from '../healing/jsonPathMapper.js';
import {
  CSS_MODULE_INFIX_HASH_RE,
  DOUBLE_UNDERSCORE_HASH_RE,
  HASHED_CLASS_PATTERNS,
  HASHED_SUFFIX_RE,
  MAX_TOLD_APART,
  UTILITY_CLASS_PATTERNS,
  VITE_CSS_MODULE_RE,
} from '../healing/selectorUtils.js';
import {
  SEMANTIC_SYNONYM_GROUPS,
  STRICT_CURRENCY_SYMBOL_RE,
  STRICT_PRICE_SYMBOL_RE,
} from '../healing/sharedScoring.js';
import { JSONLD_FIELD_PATHS, OG_FIELD_KEYS } from '../healing/tier1Fallback.js';
import { GENERIC_STRUCTURAL_TAG_TOKENS, SKIP_LANDMARKS } from '../healing/tier2Synthesizer.js';
import { PAGINATION_AND_SORT_PARAMS } from '../healing/toolUrlBuilder.js';
import { HIDDEN, hideHeaders, shareableApis } from '../store/headerPrivacy.js';

export interface PortableExportOptions {
  includeDocker?: boolean;
}

const ENV_PLACEHOLDER_RE = /^\$\{(WEB2MCP_HEADER_[A-Z0-9_]+)\}$/;

function envVarOf(value: string): string | undefined {
  return ENV_PLACEHOLDER_RE.exec(value.trim())?.[1];
}

function toHeaderEnvVarName(headerName: string): string {
  const normalized = headerName
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return `WEB2MCP_HEADER_${normalized || 'CUSTOM'}`;
}

function sanitizePackageSlug(slug: string): string {
  const cleaned = slug
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'site';
}

function toEnvPlaceholders(headers: Record<string, string>): Record<string, string> {
  const used = new Set(Object.values(headers).map(envVarOf));
  return Object.fromEntries(
    Object.entries(headers).map(([name, value]) => {
      if (envVarOf(value)) return [name, value.trim()];
      const base = toHeaderEnvVarName(name);
      let envVar = base;
      for (let n = 2; used.has(envVar); n++) envVar = `${base}_${n}`;
      used.add(envVar);
      return [name, `\${${envVar}}`];
    }),
  );
}

function buildExportPackageJson(blueprint: SiteBlueprint): string {
  const safeSlug = sanitizePackageSlug(blueprint.slug);
  const pkg = {
    name: `web2mcp-export-${safeSlug}`,
    version: `${Math.max(1, blueprint.version)}.0.0`,
    description: `Standalone self-healing MCP server for ${blueprint.name}`,
    type: 'module',
    engines: {
      node: '>=20.12.0',
    },
    scripts: {
      start: 'node server.mjs',
      'start:stdio': 'node server.mjs --stdio',
      'start:http': 'node server.mjs --http',
    },
    dependencies: {
      '@modelcontextprotocol/sdk': '^1.12.0',
      cheerio: '^1.0.0',
      express: '^4.21.2',
      zod: '^4.6.7',
    },
  };
  return `${JSON.stringify(pkg, null, 2)}\n`;
}

function buildEnvExample(envVars: string[]): string {
  const lines = ['PORT=4321', 'WEB2MCP_API_TOKEN=', 'WEB2MCP_ALLOW_LOCALHOST='];
  for (const envVar of envVars) {
    lines.push(`${envVar}=`);
  }
  return `${lines.join('\n')}\n`;
}

function buildDockerfile(): string {
  return [
    'FROM node:22-alpine',
    'WORKDIR /app',
    'COPY package.json ./',
    'RUN npm install --omit=dev',
    'COPY blueprint.json server.mjs ./',
    'ENV HOST=0.0.0.0',
    'ENV PORT=4321',
    'USER node',
    'EXPOSE 4321',
    'CMD ["node", "server.mjs", "--http"]',
    '',
  ].join('\n');
}

function isIncomplete({ urlTemplate, requestBodyTemplate, params }: ToolSpec): boolean {
  const defaults = params.map((param) => param.defaultValue);
  return JSON.stringify([urlTemplate, requestBodyTemplate, defaults]).includes(HIDDEN);
}

function buildExportReadme(
  blueprint: SiteBlueprint,
  envVars: string[],
  includeDocker: boolean,
  leftOut: ToolSpec[],
): string {
  const safeSlug = sanitizePackageSlug(blueprint.slug);
  const toolRows =
    blueprint.tools.length > 0
      ? blueprint.tools
          .map(
            (tool) =>
              `| \`${tool.name}\` | ${tool.kind} | ${tool.sourceMode ?? 'html'} | ${tool.description.replace(/\|/g, '\\|')} |`,
          )
          .join('\n')
      : '| _(none)_ | - | - | - |';

  const redactedSection =
    envVars.length > 0
      ? [
          '## Required Environment Variables',
          '',
          'Saved headers were redacted during export and replaced with environment variable placeholders scoped strictly to `' +
            blueprint.origin +
            '`:',
          '',
          ...Object.entries(blueprint.headers!).map(
            ([name, value]) => `- \`${name}\` -> \`${envVarOf(value)}\``,
          ),
          '',
          'A header whose variable is not set is left out of the requests.',
          '',
        ].join('\n')
      : '';

  const incompleteTools = blueprint.tools.filter(isIncomplete);
  const incompleteSection =
    incompleteTools.length > 0
      ? [
          '## Tools to Complete',
          '',
          `The address, request body or a default value of these tools contained a saved header value, which was left out. They refuse to run until you replace \`${HIDDEN}\` in their entries in \`blueprint.json\`:`,
          '',
          ...incompleteTools.map(({ name }) => `- \`${name}\``),
          '',
        ].join('\n')
      : '';

  const leftOutSection =
    leftOut.length > 0
      ? [
          '## Left Out',
          '',
          'These tools can change the website. web2mcp asks the user before each run, and an exported server cannot ask, so they are not included:',
          '',
          ...leftOut.map(({ name }) => `- \`${name}\``),
          '',
        ].join('\n')
      : '';

  const dockerSection = includeDocker
    ? [
        '## Docker',
        '',
        '```bash',
        `docker build -t web2mcp-${safeSlug} .`,
        `docker run --rm -p 4321:4321 --env-file .env web2mcp-${safeSlug}`,
        '```',
        '',
      ].join('\n')
    : '';

  const claudeConfig = JSON.stringify(
    {
      mcpServers: {
        [`web2mcp-${safeSlug}`]: {
          command: 'node',
          args: ['/ABSOLUTE/PATH/TO/server.mjs', '--stdio'],
        },
      },
    },
    null,
    2,
  );

  const cursorConfig = JSON.stringify(
    {
      mcpServers: {
        [`web2mcp-${safeSlug}`]: {
          url: 'http://127.0.0.1:4321/mcp',
        },
      },
    },
    null,
    2,
  );

  const antigravityConfig = JSON.stringify(
    {
      mcpServers: {
        [`web2mcp-${safeSlug}`]: {
          serverUrl: 'http://127.0.0.1:4321/mcp',
          httpUrl: 'http://127.0.0.1:4321/mcp',
        },
      },
    },
    null,
    2,
  );

  return [
    `# ${blueprint.name} — Standalone MCP Server`,
    '',
    `Exported from **web2mcp** for \`${blueprint.url}\` (blueprint v${blueprint.version}).`,
    '',
    '## Included Tools',
    '',
    '| Tool | Kind | Mode | Description |',
    '| --- | --- | --- | --- |',
    toolRows,
    '',
    leftOutSection,
    redactedSection,
    incompleteSection,
    '## Quickstart',
    '',
    '```bash',
    'npm install',
    'cp .env.example .env',
    'npm run start:stdio',
    'npm run start:http',
    '```',
    '',
    'Needs Node.js 20.12 or newer. The server reads the `.env` file in its own folder; variables already set in the environment win.',
    'In that file, put quotes around a value that contains `#`. For `docker --env-file`, leave the quotes out.',
    '',
    'Requests go out directly. Proxies set in web2mcp are not part of this export. With Node 24 or newer, `NODE_USE_ENV_PROXY=1` and `HTTPS_PROXY` send them through one proxy.',
    '',
    'HTTP mode exposes:',
    '- `GET http://127.0.0.1:4321/health`',
    '- `POST/GET http://127.0.0.1:4321/mcp` (Streamable HTTP MCP transport; optionally guarded by `WEB2MCP_API_TOKEN`)',
    '',
    dockerSection,
    '## Client Configuration',
    '',
    '### Claude Desktop (stdio)',
    '',
    '```json',
    claudeConfig,
    '```',
    '',
    '### Cursor (Streamable HTTP)',
    '',
    '```json',
    cursorConfig,
    '```',
    '',
    '### Antigravity (Streamable HTTP)',
    '',
    '```json',
    antigravityConfig,
    '```',
    '',
  ]
    .filter((section, idx, arr) => !(section === '' && arr[idx - 1] === ''))
    .join('\n');
}

function buildStandaloneServerMjs(): string {
  return `#!/usr/bin/env node
import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import querystring from 'node:querystring';
import { fileURLToPath } from 'node:url';
import * as cheerio from 'cheerio';
import express from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BLUEPRINT_PATH = path.join(__dirname, 'blueprint.json');
const blueprint = JSON.parse(fs.readFileSync(BLUEPRINT_PATH, 'utf8'));
const ENV_PATH = path.join(__dirname, '.env');
if (fs.existsSync(ENV_PATH)) process.loadEnvFile(ENV_PATH);

const MAX_REDIRECT_HOPS = 5;
const DEFAULT_TIMEOUT_MS = 12000;
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const ALWAYS_BLOCKED_HOSTS = new Set([
  '169.254.169.254',
  'metadata.google.internal',
  'metadata.goog',
  '169.254.170.2',
  'fd00:ec2::254',
  '[fd00:ec2::254]',
  '0.0.0.0',
]);
const SENSITIVE_HEADER_NAMES = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'x-api-key',
]);

const PRICE_RE =
  /^(?:[£$€¥₹]\\s*\\d{1,3}(?:,\\d{3})*(?:\\.\\d{1,2})?|\\d{1,3}(?:,\\d{3})*(?:\\.\\d{1,2})?\\s*(?:USD|EUR|GBP|CAD|AUD|JPY|CHF|£|\\$|€))$/i;
const CURRENCY_RE = /^(?:USD|EUR|GBP|CAD|AUD|JPY|CHF|\\$|€|£|¥)$/i;
const EMAIL_RE = /^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/;
const URL_RE = /^(?:https?:\\/\\/|\\/[^\\s]*|\\.{1,2}\\/[^\\s]*)/i;
const IMAGE_URL_RE = /\\.(?:png|jpe?g|gif|webp|avif|svg)(?:\\?.*)?$/i;
const DATE_WITHIN_RE = ${DATE_WITHIN_RE};
const DATE_RE =
  /^(?:\\d{4}-\\d{2}-\\d{2}(?:[T\\s]\\d{2}:\\d{2}(?::\\d{2})?(?:\\.\\d+)?(?:Z|[+-]\\d{2}:?\\d{2})?)?|\\d{1,2}[/-]\\d{1,2}[/-]\\d{2,4}|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\\.?\\s+\\d{1,2},?\\s+\\d{2,4}|\\d{1,2}\\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\\.?\\s+\\d{2,4})$/i;
const NUMBER_RE = /^[+-]?\\d{1,3}(?:,\\d{3})*(?:\\.\\d+)?(?:\\s*\\/\\s*\\d+(?:\\.\\d+)?)?%?$/;
const BOOLEAN_RE = /^(?:true|false|yes|no)$/i;
const PLAIN_NUMBER_RE = /^[+-]?\\d+(?:\\.\\d+)?$/;

const MAINTENANCE_PATTERNS = [${MAINTENANCE_PATTERNS.join(', ')}];
const UTILITY_CLASS_PATTERNS = [${UTILITY_CLASS_PATTERNS.join(', ')}];
const HASHED_CLASS_PATTERNS = [${HASHED_CLASS_PATTERNS.join(', ')}];
const CSS_MODULE_INFIX_HASH_RE = ${CSS_MODULE_INFIX_HASH_RE};
const VITE_CSS_MODULE_RE = ${VITE_CSS_MODULE_RE};
const DOUBLE_UNDERSCORE_HASH_RE = ${DOUBLE_UNDERSCORE_HASH_RE};
const HASHED_SUFFIX_RE = ${HASHED_SUFFIX_RE};
const STRICT_PRICE_SYMBOL_RE = ${STRICT_PRICE_SYMBOL_RE};
const STRICT_CURRENCY_SYMBOL_RE = ${STRICT_CURRENCY_SYMBOL_RE};
const AUTH_PATH_RE = ${AUTH_PATH_RE};
const BARE_ACTION = ${BARE_ACTION};
const ACTION_KEY = ${ACTION_KEY};
const SEARCH_KEY = ${SEARCH_KEY};
const JOINED_VERB = ${JOINED_VERB};
const NOT_JOINED = ${NOT_JOINED};
const WORD_ENDING = ${WORD_ENDING};
const NOUNS = ${JSON.stringify(NOUNS)};
const READ_WORDS = ${JSON.stringify(READ_WORDS)};
const WRITE_WORDS = new Set(${JSON.stringify([...WRITE_WORDS])});
const SKIP_LANDMARKS = new Set(${JSON.stringify([...SKIP_LANDMARKS])});
const GENERIC_TAG_TOKENS = new Set(${JSON.stringify([...GENERIC_STRUCTURAL_TAG_TOKENS])});
const PREFERRED_COLLECTION_KEYS = new Set(${JSON.stringify([...PREFERRED_COLLECTION_KEYS])});
const PAGINATION_AND_SORT_PARAMS = new Set(${JSON.stringify([...PAGINATION_AND_SORT_PARAMS])});
const COMMON_ITEMS_PATHS = ${JSON.stringify(COMMON_ITEMS_PATHS)};
const JSONLD_FIELD_PATHS = ${JSON.stringify(JSONLD_FIELD_PATHS)};
const OG_FIELD_KEYS = ${JSON.stringify(OG_FIELD_KEYS)};
const SYNONYMS = new Map(
  ${JSON.stringify(SEMANTIC_SYNONYM_GROUPS)}.flatMap((group) => group.map((word) => [word, group])),
);

function logStderr(message) {
  process.stderr.write(\`[web2mcp-\${blueprint.slug}] \${message}\\n\`);
}

function isLocalhostAllowed() {
  return Boolean(blueprint.allowLocalhost) || process.env.WEB2MCP_ALLOW_LOCALHOST === 'true';
}

function isIpv4InPrivateOrLinkLocalRange(host) {
  const match = /^(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$/.exec(host);
  if (!match) return { isPrivate: false, isLoopback: false, isLinkLocal: false };
  const octets = match.slice(1).map((n) => Number.parseInt(n, 10));
  if (octets.some((o) => o < 0 || o > 255)) {
    return { isPrivate: true, isLoopback: false, isLinkLocal: false };
  }
  const [a, b] = octets;
  const isLoopback = a === 127;
  const isLinkLocal = a === 169 && b === 254;
  const isPrivate =
    a === 0 ||
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127);
  return { isPrivate, isLoopback, isLinkLocal };
}

function extractIpv4FromMappedIpv6(host) {
  const clean = host.replace(/^\\[|\\]$/g, '').toLowerCase();
  const dotted = /^(?:::ffff:|0:0:0:0:0:ffff:)(\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3})$/.exec(clean);
  if (dotted) return dotted[1];
  const hexPair = /^(?:::ffff:|0:0:0:0:0:ffff:)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(clean);
  if (hexPair) {
    const hi = Number.parseInt(hexPair[1], 16);
    const lo = Number.parseInt(hexPair[2], 16);
    if (!Number.isNaN(hi) && !Number.isNaN(lo)) {
      return \`\${(hi >> 8) & 0xff}.\${hi & 0xff}.\${(lo >> 8) & 0xff}.\${lo & 0xff}\`;
    }
  }
  return null;
}

function isIpv6PrivateOrLinkLocal(host) {
  const clean = host.replace(/^\\[|\\]$/g, '').toLowerCase();
  if (net.isIP(clean) !== 6) return { isPrivate: false, isLoopback: false };
  if (clean === '::1' || clean === '0:0:0:0:0:0:0:1') {
    return { isPrivate: false, isLoopback: true };
  }
  if (
    clean === '::' ||
    clean === '0:0:0:0:0:0:0:0' ||
    clean.startsWith('fc') ||
    clean.startsWith('fd') ||
    /^fe[89ab]/.test(clean) ||
    clean.startsWith('::ffff:')
  ) {
    return { isPrivate: true, isLoopback: false };
  }
  return { isPrivate: false, isLoopback: false };
}

function assertSafeHostOrIp(candidate, label, allowLocalhost) {
  const host = candidate.toLowerCase();
  const bareHost = host.replace(/^\\[|\\]$/g, '');
  if (ALWAYS_BLOCKED_HOSTS.has(host) || ALWAYS_BLOCKED_HOSTS.has(bareHost)) {
    throw new Error(\`Blocked metadata or unspecified host: "\${label}"\`);
  }
  const mappedIpv4 = extractIpv4FromMappedIpv6(host);
  if (mappedIpv4) {
    if (ALWAYS_BLOCKED_HOSTS.has(mappedIpv4)) {
      throw new Error(\`Blocked IPv4-mapped metadata host: "\${label}"\`);
    }
    const mappedCheck = isIpv4InPrivateOrLinkLocalRange(mappedIpv4);
    if (mappedCheck.isLinkLocal) {
      throw new Error(\`Blocked IPv4-mapped link-local address: "\${label}"\`);
    }
    if (mappedCheck.isLoopback) {
      if (!allowLocalhost) {
        throw new Error(\`Localhost access is blocked for "\${label}"\`);
      }
      return;
    }
    if (mappedCheck.isPrivate) {
      throw new Error(\`Blocked IPv4-mapped private network address: "\${label}"\`);
    }
  }
  const ipv4 = isIpv4InPrivateOrLinkLocalRange(bareHost);
  if (ipv4.isLinkLocal) {
    throw new Error(\`Blocked link-local address: "\${label}"\`);
  }
  const ipv6 = isIpv6PrivateOrLinkLocal(bareHost);
  const isLoopback =
    LOOPBACK_HOSTS.has(host) ||
    LOOPBACK_HOSTS.has(bareHost) ||
    bareHost.endsWith('.localhost') ||
    ipv4.isLoopback ||
    ipv6.isLoopback;
  if (isLoopback) {
    if (!allowLocalhost) {
      throw new Error(\`Localhost access is blocked for "\${label}"\`);
    }
    return;
  }
  if (ipv4.isPrivate || ipv6.isPrivate) {
    throw new Error(\`Blocked private network address: "\${label}"\`);
  }
}

async function assertSafeResolvedUrl(rawUrl, allowLocalhost) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(\`Invalid URL: "\${rawUrl}"\`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(\`Unsupported protocol "\${parsed.protocol}"\`);
  }
  const host = parsed.hostname.toLowerCase();
  if (!host) throw new Error('URL hostname is required');
  assertSafeHostOrIp(host, host, allowLocalhost);

  const cleanHost = host.replace(/^\\[|\\]$/g, '');
  const isLiteralIp = net.isIP(cleanHost) !== 0;
  const isAllowedLoopbackName = cleanHost === 'localhost' || cleanHost.endsWith('.localhost');
  if (isLiteralIp || (isAllowedLoopbackName && allowLocalhost)) {
    return parsed;
  }

  const records = await dns.promises.lookup(cleanHost, { all: true, verbatim: true });
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error(\`DNS lookup returned no addresses for "\${cleanHost}"\`);
  }
  for (const record of records) {
    assertSafeHostOrIp(record.address, \`\${cleanHost} -> \${record.address}\`, allowLocalhost);
  }
  return parsed;
}

function resolveScopedBlueprintHeaders(targetUrl) {
  const result = {};
  if (!blueprint.headers || typeof blueprint.headers !== 'object') {
    return result;
  }
  let targetOrigin = '';
  try {
    targetOrigin = new URL(targetUrl).origin;
  } catch {
    return result;
  }
  if (targetOrigin !== blueprint.origin) {
    return result;
  }
  for (const [key, rawValue] of Object.entries(blueprint.headers)) {
    if (typeof rawValue !== 'string') continue;
    let missingEnv = false;
    const expanded = rawValue.replace(/\\$\\{(WEB2MCP_HEADER_[A-Z0-9_]+)\\}/g, (_, envName) => {
      const val = process.env[envName];
      if (typeof val !== 'string' || val.length === 0) {
        missingEnv = true;
        return '';
      }
      return val;
    });
    if (!missingEnv && expanded.length > 0) {
      result[key] = expanded;
    }
  }
  return result;
}

function errorMessage(err) {
  return Object.values(resolveScopedBlueprintHeaders(blueprint.origin))
    .flatMap((value) => [value, value.replace(/^\\S+\\s+/, ''), ...value.split(';').map((part) => part.slice(part.indexOf('=') + 1))])
    .map((value) => value.trim().replace(/^"([^]*)"$/, '$1'))
    .filter((value) => value.length >= 5)
    .sort((a, b) => b.length - a.length)
    .reduce((text, value) => text.replaceAll(value, '[hidden header]'), err instanceof Error ? err.message : String(err))
    .replace(/"[^]*" is an invalid header value/, '[hidden header] is an invalid header value');
}

function stripCrossOriginHeaders(headers, customKeys) {
  const cleaned = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (customKeys.has(lower) || SENSITIVE_HEADER_NAMES.has(lower)) continue;
    cleaned[key] = value;
  }
  return cleaned;
}

async function safeFetch(rawUrl, options = {}) {
  const allowLocalhost = isLocalhostAllowed();
  const initialParsed = await assertSafeResolvedUrl(rawUrl, allowLocalhost);
  const initialOrigin = initialParsed.origin;
  const scopedHeaders = resolveScopedBlueprintHeaders(initialParsed.toString());
  const customKeys = new Set(Object.keys(scopedHeaders).map((k) => k.toLowerCase()));
  let currentUrl = initialParsed.toString();
  let currentMethod = options.method === 'POST' ? 'POST' : 'GET';
  let currentBody = currentMethod === 'POST' ? options.body : undefined;
  let currentHeaders = {
    'user-agent': \`web2mcp-export/\${blueprint.version}.0\`,
    accept:
      options.accept || 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    ...scopedHeaders,
    ...(options.headers || {}),
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs || DEFAULT_TIMEOUT_MS);

  try {
    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
      await assertSafeResolvedUrl(currentUrl, allowLocalhost);
      if (new URL(currentUrl).origin !== initialOrigin) {
        currentHeaders = stripCrossOriginHeaders(currentHeaders, customKeys);
        if (currentMethod === 'POST') {
          currentMethod = 'GET';
          currentBody = undefined;
        }
      }
      const response = await fetch(currentUrl, {
        method: currentMethod,
        headers: currentHeaders,
        ...(currentMethod === 'POST' && currentBody !== undefined ? { body: currentBody } : {}),
        redirect: 'manual',
        signal: controller.signal,
      });
      const location = response.headers.get('location');
      if (REDIRECT_STATUS_CODES.has(response.status) && location) {
        if (hop >= MAX_REDIRECT_HOPS) {
          throw new Error(\`Too many redirects (exceeded \${MAX_REDIRECT_HOPS} hops)\`);
        }
        const nextUrl = new URL(location, currentUrl).toString();
        await assertSafeResolvedUrl(nextUrl, allowLocalhost);
        const crossOrigin = new URL(nextUrl).origin !== initialOrigin;
        if (crossOrigin) {
          currentHeaders = stripCrossOriginHeaders(currentHeaders, customKeys);
        }
        if (
          response.status === 301 ||
          response.status === 302 ||
          response.status === 303 ||
          crossOrigin
        ) {
          currentMethod = 'GET';
          currentBody = undefined;
        }
        currentUrl = nextUrl;
        continue;
      }
      const finalUrl = response.url || currentUrl;
      await assertSafeResolvedUrl(finalUrl, allowLocalhost);
      const body = await response.text();
      return {
        ok: response.ok,
        statusCode: response.status,
        url: finalUrl,
        contentType: response.headers.get('content-type') || '',
        body,
      };
    }
    throw new Error(\`Too many redirects (exceeded \${MAX_REDIRECT_HOPS} hops)\`);
  } finally {
    clearTimeout(timer);
  }
}

function resolveJsonPath(source, pathExpr) {
  const segments = (pathExpr || '')
    .trim()
    .replace(/^\\$/, '')
    .replace(/\\[(\\d+)\\]/g, '.$1')
    .split('.')
    .filter(Boolean);
  let curr = source ?? undefined;
  for (const seg of segments) {
    if (typeof curr !== 'object' || curr === null) return undefined;
    if (Array.isArray(curr) && !/^\\d+$/.test(seg)) {
      const values = curr.map((item) => (Object(item) === item ? item[seg] : undefined)).filter((v) => v !== undefined);
      curr = values.length > 0 ? values : undefined;
    } else {
      curr = curr[seg];
    }
  }
  return curr;
}

function matchesValueType(rawValue, valueType) {
  const value = String(rawValue || '').trim();
  if (!value) return false;
  switch (valueType) {
    case 'price':
      return PRICE_RE.test(value) || /[£$€¥₹]\\s*\\d+(?:[.,]\\d+)?/.test(value);
    case 'currency':
      return CURRENCY_RE.test(value);
    case 'email':
      return EMAIL_RE.test(value);
    case 'url':
      return URL_RE.test(value);
    case 'image':
      return IMAGE_URL_RE.test(value) || URL_RE.test(value) || value.startsWith('data:image/');
    case 'date':
      return DATE_RE.test(value) || /\\b\\d{4}-\\d{2}-\\d{2}\\b/.test(value);
    case 'number':
      return NUMBER_RE.test(value) || /^\\d+(?:\\.\\d+)?\\s*(?:stars?|pts?|points?|reviews?|views?)$/i.test(value);
    case 'boolean':
      return BOOLEAN_RE.test(value);
    case 'text':
    default:
      return value.length > 0;
  }
}

function resolveUrlMaybe(val, baseUrl) {
  const trimmed = String(val || '').trim();
  if (!trimmed) return '';
  if (/^https?:\\/\\//i.test(trimmed) || trimmed.startsWith('data:')) return trimmed;
  try {
    return new URL(trimmed, baseUrl).toString();
  } catch {
    return trimmed;
  }
}

function normalizeDate(raw) {
  const within = DATE_WITHIN_RE.exec(raw)?.[0];
  if (/^\\d{4}$/.test(within)) return within;
  const text = within ?? raw;
  const iso = /^\\d{4}-\\d{2}-\\d{2}/.exec(text);
  if (iso) return iso[0];
  const candidate = text.split(/\\s*[·|•—–]\\s*/)[0].replace(/(\\b[A-Za-z]{3})\\./g, '$1').trim();
  const date = new Date(candidate);
  const year = date.getFullYear();
  if (!/\\b\\d{4}\\b/.test(candidate) || !(year >= 1990 && year <= 2100)) return text;
  return [year, date.getMonth() + 1, date.getDate()].map((part) => String(part).padStart(2, '0')).join('-');
}

function applyTransform(raw, field, baseUrl) {
  const trimmed = String(raw || '').replace(/\\s+/g, ' ').trim();
  if (!trimmed) return undefined;
  if (field.transform === 'url' || field.valueType === 'url' || field.valueType === 'image') {
    return resolveUrlMaybe(trimmed, baseUrl);
  }
  if (field.valueType === 'email') return trimmed.replace(/^mailto:/i, '').split('?')[0].trim();
  if (field.transform === 'date') return normalizeDate(trimmed);
  if (field.transform === 'lowercase') return trimmed.toLowerCase();
  if (field.transform === 'uppercase') return trimmed.toUpperCase();
  if (field.transform === 'number') {
    const parsed = Number.parseFloat(trimmed.replace(/[^0-9.+-]/g, ''));
    return Number.isNaN(parsed) ? trimmed : parsed;
  }
  return trimmed;
}

function buildToolRequestUrl(tool, params = {}) {
  const urlParam = (tool.params || []).find((p) => p.in === 'url');
  if (urlParam && typeof params[urlParam.name] === 'string' && params[urlParam.name]) {
    return String(params[urlParam.name]);
  }
  let template = tool.urlTemplate;
  for (const param of tool.params || []) {
    if (param.in === 'path') {
      const val = params[param.name] ?? param.defaultValue;
      if (val === '') throw new Error(\`"\${param.name}" must not be empty\`);
      if (val !== undefined && val !== null) {
        template = template.replace(
          new RegExp(\`\\\\{\${param.name}\\\\}\`, 'g'),
          encodeURIComponent(String(val)),
        );
      }
    }
  }
  if (template.split(/[?#]/)[0].split('/').some((segment) => segment === '.' || segment === '..')) {
    throw new Error('A value must stay inside the address of its tool');
  }
  let parsed;
  try {
    parsed = new URL(template);
  } catch {
    return template;
  }
  for (const param of tool.params || []) {
    if (param.in === 'query') {
      const val = params[param.name] ?? param.defaultValue;
      if (val !== undefined && val !== null && String(val).trim() !== '') {
        parsed.searchParams.set(param.queryParamName || param.name, String(val));
      }
    }
  }
  return parsed.toString();
}

function buildToolRequestBody(tool, params = {}) {
  const isPost = tool.method === 'POST' || Boolean(tool.isGraphql);
  if (!isPost && !tool.requestBodyTemplate) return {};
  const baseBody =
    tool.requestBodyTemplate && typeof tool.requestBodyTemplate === 'object'
      ? JSON.parse(JSON.stringify(tool.requestBodyTemplate))
      : {};
  const isGraphql =
    Boolean(tool.isGraphql) ||
    (typeof baseBody.query === 'string' && baseBody.query.trim().length > 0);
  if (isGraphql) {
    const variables =
      baseBody.variables && typeof baseBody.variables === 'object'
        ? JSON.parse(JSON.stringify(baseBody.variables))
        : {};
    for (const param of tool.params || []) {
      const val = params[param.name] !== undefined ? params[param.name] : param.defaultValue;
      if (val === undefined || val === null || val === '') continue;
      if (param.in === 'variable') {
        variables[param.queryParamName || param.name] = val;
      } else if (param.in === 'body') {
        baseBody[param.queryParamName || param.name] = val;
      }
    }
    baseBody.variables = variables;
  } else {
    for (const param of tool.params || []) {
      if (param.in !== 'body' && param.in !== 'variable') continue;
      const val = params[param.name] !== undefined ? params[param.name] : param.defaultValue;
      if (val === undefined || val === null || val === '') continue;
      baseBody[param.queryParamName || param.name] = val;
    }
  }
  return {
    body: JSON.stringify(baseBody),
    contentType: 'application/json',
  };
}

function applyClientFilters(items, tool, params = {}) {
  let filtered = items;
  const isSent = (name) =>
    (tool.params || []).some((param) => param.name === name && (param.in === 'query' || param.in === 'path'));
  const [rawQuery] = ['query', 'q', 'search']
    .filter((name) => tool.kind === 'search' || !isSent(name))
    .flatMap((name) => params[name] ?? []);
  if (typeof rawQuery === 'string' && rawQuery.trim().length > 0) {
    const q = rawQuery.trim().toLowerCase();
    const queryParam = (tool.params || []).find((p) => p.name === 'query' || p.name === 'q');
    if (!queryParam || queryParam.in === 'filter' || tool.kind === 'search') {
      filtered = filtered.filter((item) =>
        Object.values(item).some(
          (v) => v !== undefined && v !== null && String(v).toLowerCase().includes(q),
        ),
      );
    }
  }
  for (const param of tool.params || []) {
    if (param.in !== 'filter') continue;
    if (['query', 'q', 'search', 'limit', 'offset', 'maxPages'].includes(param.name)) continue;
    const val = params[param.name];
    if (val === undefined || val === null || val === '') continue;
    const needle = String(val).toLowerCase();
    filtered = filtered.filter((item) => {
      const fieldVal = item[param.name];
      return fieldVal !== undefined && fieldVal !== null && String(fieldVal).toLowerCase().includes(needle);
    });
  }
  const rawOffset = isSent('offset') ? undefined : params.offset;
  const rawLimit = params.limit;
  const offset = typeof rawOffset === 'number' && rawOffset > 0 ? Math.floor(rawOffset) : 0;
  const limit = typeof rawLimit === 'number' && rawLimit > 0 ? Math.floor(rawLimit) : undefined;
  if (offset > 0 || limit !== undefined) {
    filtered = filtered.slice(offset, limit !== undefined ? offset + limit : undefined);
  }
  return filtered;
}

const JSON_LD_ORDER = [
  ['newsarticle', 'blogposting', 'techarticle', 'article', 'pressrelease', 'report'],
  ['person', 'profilepage', 'product', 'softwareapplication'],
  [],
  ['webpage', 'collectionpage', 'organization', 'corporation', 'website', 'breadcrumblist', 'searchaction'],
];

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJsonText(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function jsonLdRank(block) {
  const types = [block['@type']].flat().map((type) => String(type).toLowerCase().trim());
  const rank = JSON_LD_ORDER.findIndex((names) => types.some((type) => names.includes(type)));
  return rank < 0 ? 2 : rank;
}

function collectJsonLd(parsed) {
  if (Array.isArray(parsed)) return parsed.flatMap(collectJsonLd);
  if (!isObject(parsed)) return [];
  const graph = parsed['@graph'];
  return [...(Array.isArray(graph) ? collectJsonLd(graph) : []), parsed];
}

function linkJsonLd(blocks) {
  const byId = new Map(
    blocks.filter((block) => typeof block['@id'] === 'string').map((block) => [block['@id'].trim(), block]),
  );
  const follow = (value) => {
    if (Array.isArray(value)) return value.map(follow);
    const isReference = isObject(value) && Object.keys(value).join() === '@id';
    return (isReference && byId.get(String(value['@id']).trim())) || value;
  };
  for (const block of blocks) {
    for (const key of ['author', 'publisher', 'creator', 'mainEntity', 'image']) {
      if (block[key] !== undefined) block[key] = follow(block[key]);
    }
  }
  for (const { mainEntity } of [...blocks]) {
    if (isObject(mainEntity) && jsonLdRank(mainEntity) <= 1 && !blocks.includes(mainEntity)) {
      blocks.unshift(mainEntity);
    }
  }
  return blocks.sort((a, b) => jsonLdRank(a) - jsonLdRank(b));
}

function readPageData($) {
  const textOf = (selector) => $(selector).first().text().trim();
  const inertia = parseJsonText($('[data-page]').first().attr('data-page'));
  const nuxtText =
    textOf('script#__NUXT_DATA__') ||
    $('script')
      .toArray()
      .map((el) => /window\\.__NUXT__\\s*=\\s*(\\{[\\s\\S]*?\\});?/.exec($(el).text())?.[1])
      .find((text) => parseJsonText(text) !== undefined);
  return inertia ?? parseJsonText(textOf('script#__NEXT_DATA__')) ?? parseJsonText(nuxtText);
}

function extractStructured($, baseUrl) {
  const jsonLdBlocks = linkJsonLd(
    $('script[type="application/ld+json"]')
      .toArray()
      .flatMap((el) => collectJsonLd(parseJsonText($(el).text()))),
  );
  const openGraph = {};
  const metaTags = {};
  $('meta').each((_, el) => {
    const [prop, name, content] = ['property', 'name', 'content'].map((key) => $(el).attr(key)?.trim());
    if (!content) return;
    if (prop?.startsWith('og:')) openGraph[prop] = content;
    else if (/^(?:twitter|article):/.test(prop)) metaTags[prop.toLowerCase()] = content;
    else if (name) metaTags[name.toLowerCase()] = content;
  });
  const feeds = $('link[rel="alternate"][href]')
    .toArray()
    .map((el) => ({
      title: $(el).attr('title')?.trim() || undefined,
      type: ($(el).attr('type') ?? '').toLowerCase(),
      href: $(el).attr('href').trim(),
    }))
    .filter(({ type, href }) => href && /rss|atom|feed\\+json|xml/.test(type))
    .map((feed) => ({ ...feed, href: resolveUrlMaybe(feed.href, baseUrl) }));
  return { jsonLdBlocks, openGraph, metaTags, feeds, pageData: readPageData($) };
}

const BLOCK_TAGS =
  'address, article, aside, blockquote, br, dd, div, dl, dt, figcaption, figure, footer, h1, h2, h3, h4, h5, h6, header, hr, li, main, nav, ol, p, pre, section, table, tbody, td, tfoot, th, thead, tr, ul';
const JOIN_TEXT_NOISE_RE =
  /^(?:cookie|cookies|we use cookies|subscribe|sign up|all rights reserved|privacy policy|terms of service|share this|follow us)\\b/i;

function readableText($el) {
  const $copy = $el.clone();
  $copy.find('script, style, noscript, template').remove();
  $copy.find('switch').each((_, el) => {
    const $options = $copy.find(el).children();
    const options = $options.toArray();
    const languageOf = ({ attribs }) => (attribs.systemLanguage ?? attribs.systemlanguage ?? '').trim().toLowerCase();
    const shown =
      options.find((option) => /^en(?:-|$)/.test(languageOf(option))) ??
      options.find((option) => !languageOf(option)) ??
      options.at(-1);
    $options.not(shown).remove();
  });
  $copy.find(BLOCK_TAGS).before(' ').after(' ');
  return $copy.text();
}

function joinTextParts(parts) {
  const useful = parts.filter((text) => !JOIN_TEXT_NOISE_RE.test(text));
  const [kept = []] = [25, 15]
    .map((minLength) => useful.filter((text) => text.length >= minLength))
    .filter((texts) => texts.length > 0);
  const joined = kept
    .filter((text, at) => text.toLowerCase() !== kept[at - 1]?.toLowerCase())
    .join('\\n\\n');
  return joined.slice(0, 5000).trimEnd() || undefined;
}

function headingAbove($scope, selector) {
  let $curr = $scope.parent();
  for (let depth = 0; depth < 5 && $curr.length > 0 && !$curr.is('body, html'); depth++) {
    const $found = [
      $curr.prevAll(selector).first(),
      $curr.prevAll().find(selector).last(),
      $curr.children(selector).first().not($scope),
      $curr.find(selector).not($scope).not($scope.find(selector)).first(),
    ].find(($match) => $match.length > 0);
    if ($found) return $found;
    $curr = $curr.parent();
  }
  return $scope.slice(0, 0);
}

function extractCssValues($scope, selector, attribute, multiple, isDate) {
  if (!selector) return [];
  let $matches;
  try {
    if (selector === ':scope' || selector === '.') {
      $matches = $scope;
    } else if (selector.startsWith('^ ')) {
      $matches = headingAbove($scope, selector.slice(2).trim());
    } else {
      $matches = $scope.find(selector);
      if ($matches.length === 0 && $scope.is(selector)) {
        $matches = $scope;
      }
    }
  } catch {
    return [];
  }
  if ($matches.length === 0) return [];
  const results = [];
  const limit = multiple ? $matches.length : 1;
  for (let i = 0; i < $matches.length && results.length < limit; i++) {
    const $el = $matches.eq(i);
    const source = attribute ?? (isDate && $el.is('time[datetime]') ? 'datetime' : undefined);
    const val = source ? $el.attr(source) || '' : readableText($el);
    const whole = val.replace(/\\s+/g, ' ').trim();
    const lead = source ? '' : $el.children().first().text().replace(/\\s+/g, ' ').trim();
    const rest = whole.slice(lead.length).trim();
    const cleaned = lead.length <= 40 && lead.endsWith(':') && whole.startsWith(lead) && rest ? rest : whole;
    if (cleaned) results.push(cleaned);
  }
  return results;
}

function holdersOf(nodes) {
  const holders = new Set();
  for (const node of nodes) {
    for (let at = node; at && !holders.has(at); at = at.parent) holders.add(at);
  }
  return holders;
}

function nearbyReader($, items) {
  const itemHolders = holdersOf(items);
  const known = new Map();
  return (selector, item) => {
    if (!known.has(selector)) {
      let signs = [];
      try {
        signs = $(selector).toArray();
      } catch {
        void 0;
      }
      known.set(selector, { signs, isSign: new Set(signs), holders: holdersOf(signs) });
    }
    const { signs, isSign, holders } = known.get(selector);
    const beside = (from, step) => {
      for (let at = from[step]; at; at = at[step]) {
        if (holders.has(at) && !itemHolders.has(at)) return signs.filter((sign) => at === sign || $.contains(at, sign));
      }
      return [];
    };
    for (let at = item; at; at = at.parent) {
      if (at !== item && isSign.has(at)) return $(at);
      const before = beside(at, 'prev').at(-1);
      if (before) return $(before);
      const isShared = at.parent?.children.some((child) => child !== at && itemHolders.has(child));
      const after = isShared ? undefined : beside(at, 'next')[0];
      if (after) return $(after);
    }
    return undefined;
  };
}

function formatJsonLdValue(value) {
  if (typeof value === 'string') return value.replace(/\\s+/g, ' ').trim() || undefined;
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value.map(formatJsonLdValue).filter((part) => part !== undefined).join(', ') || undefined;
  }
  const label = ['name', 'headline', 'title', 'url', 'contentUrl', 'value']
    .map((key) => value?.[key])
    .find((text) => typeof text === 'string' && text.trim());
  return label?.replace(/\\s+/g, ' ').trim();
}

function formatPageValue(value, field, baseUrl) {
  if (typeof value === 'string') return applyTransform(value, field, baseUrl);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    const texts = value
      .map((item) => {
        if (!isObject(item)) return typeof item === 'object' ? '' : String(item ?? '').trim();
        const name = item.full_name ?? item.name ?? item.title ?? item.label;
        if (typeof name !== 'string' || !name.trim()) return '';
        const role = typeof item.title === 'string' && name !== item.title ? item.title.trim() : '';
        return role ? \`\${name.trim()} (\${role})\` : name.trim();
      })
      .filter(Boolean);
    if (texts.length === 0) return undefined;
    return field.multiple ? texts : texts.join(', ');
  }
  const label = value?.full_name ?? value?.name ?? value?.title ?? value?.label;
  return typeof label === 'string' ? applyTransform(label, field, baseUrl) : undefined;
}

function extractFieldFromScope($scope, field, structured, baseUrl, readNearby) {
  if (field.strategy === 'nearby') {
    const $sign = readNearby?.(field.selector, $scope[0]);
    const [value] = $sign ? extractCssValues($sign, ':scope', field.attribute, false) : [];
    return value ? applyTransform(value, field, baseUrl) : undefined;
  }
  const path = field.jsonPath || field.selector;
  const isDate = field.valueType === 'date';
  const readBackup = () => {
    const [text] = (field.fallbackSelectors || []).flatMap((selector) =>
      extractCssValues($scope, selector, field.attribute, false, isDate),
    );
    return text && applyTransform(text, field, baseUrl);
  };
  if (field.strategy === 'jsonld') {
    for (const block of structured.jsonLdBlocks) {
      const val = resolveJsonPath(block, path);
      if (Array.isArray(val) && field.multiple && field.transform !== 'join_text') {
        const texts = val.map(formatJsonLdValue).filter((text) => text !== undefined);
        if (texts.length > 0) return texts;
        continue;
      }
      const formatted = formatJsonLdValue(val);
      if (formatted === undefined) continue;
      return typeof formatted === 'string' ? applyTransform(formatted, field, baseUrl) : formatted;
    }
    return readBackup();
  }
  if (field.strategy === 'opengraph') {
    const val = structured.openGraph[path] ?? structured.metaTags[path];
    return val ? applyTransform(val, field, baseUrl) : readBackup();
  }
  if (field.strategy === 'hydration') {
    return formatPageValue(resolveJsonPath(structured.pageData, path), field, baseUrl);
  }
  if (field.strategy === 'regex') {
    try {
      const m = new RegExp(field.selector, 'i').exec($scope.text());
      const raw = m?.[1] ?? m?.[0];
      return raw ? applyTransform(raw, field, baseUrl) : undefined;
    } catch {
      return undefined;
    }
  }
  const rawValues = extractCssValues($scope, field.selector, field.attribute, field.multiple, isDate);
  if (rawValues.length === 0) return undefined;
  if (field.transform === 'join_text') return joinTextParts(rawValues);
  if (field.multiple) {
    return rawValues.map((v) => applyTransform(v, field, baseUrl)).filter((v) => v !== undefined);
  }
  return applyTransform(rawValues[0], field, baseUrl);
}

function dedupeItems(items, params) {
  if (params.dedupe === false) return items;
  const clean = (text) => text.replace(/\\s+/g, ' ').trim().toLowerCase();
  const byKey = new Map();
  const titled = new Map(items.filter(({ url, title }) => url && title).map((item) => [item.url, item]));
  for (const item of items) {
    const twin = item.title ? undefined : titled.get(item.url);
    if (twin && Object.entries(item).every(([key, value]) => twin[key] === value)) continue;
    const url = typeof item.url === 'string' ? item.url.trim().toLowerCase() : '';
    const label = [item.title, item.name, item.headline].find((text) => typeof text === 'string') ?? '';
    const key = JSON.stringify(url ? [url, clean(label)] : item);
    if (!byKey.has(key)) byKey.set(key, item);
  }
  return [...byKey.values()];
}

function extractHtmlToolData($, tool, baseUrl, params = {}) {
  const structured = extractStructured($, baseUrl);
  if (tool.kind === 'structured') {
    const record = {};
    for (const field of tool.fields || []) {
      const val = extractFieldFromScope($.root(), field, structured, baseUrl);
      if (val !== undefined) record[field.name] = val;
    }
    const payload = {
      ...record,
      openGraph: structured.openGraph,
      metaTags: structured.metaTags,
      jsonLd: structured.jsonLdBlocks,
      feeds: structured.feeds,
    };
    const hasContent =
      Object.keys(record).length > 0 ||
      Object.keys(structured.openGraph).length > 0 ||
      Object.keys(structured.metaTags).length > 0 ||
      structured.jsonLdBlocks.length > 0;
    return { data: payload, items: hasContent ? [record] : [], rawItemCount: hasContent ? 1 : 0 };
  }
  if (tool.kind === 'detail') {
    let $scope = $.root();
    if (tool.containerSelector) {
      try {
        const $found = $(tool.containerSelector).first();
        if ($found.length > 0) $scope = $found;
      } catch {
        void 0;
      }
    }
    const record = {};
    let count = 0;
    for (const field of tool.fields || []) {
      const val = extractFieldFromScope($scope, field, structured, baseUrl);
      if (val !== undefined && val !== '') {
        record[field.name] = val;
        count++;
      }
    }
    return { data: count > 0 ? record : null, items: count > 0 ? [record] : [], rawItemCount: count > 0 ? 1 : 0 };
  }

  const rawItems = [];
  if (tool.containerSelector) {
    $('template:not([shadowrootmode]), [hidden]').remove();
    let $containers;
    try {
      $containers = $(tool.containerSelector);
    } catch {
      $containers = $([]);
    }
    const readNearby = nearbyReader($, $containers.toArray());
    $containers.each((_, el) => {
      const $item = $(el);
      const record = {};
      let hasAny = false;
      const isAbove = (field) => field.selector.startsWith('^ ');
      const hasOnlyAbove = (tool.fields || []).every(isAbove);
      for (const field of tool.fields || []) {
        const val = extractFieldFromScope($item, field, structured, baseUrl, readNearby);
        if (val !== undefined && val !== '') {
          record[field.name] = val;
          hasAny ||= hasOnlyAbove || !(isAbove(field) || field.strategy === 'nearby');
        }
      }
      if (hasAny) rawItems.push(record);
    });
  } else {
    const record = {};
    let hasAny = false;
    for (const field of tool.fields || []) {
      const val = extractFieldFromScope($.root(), field, structured, baseUrl);
      if (val !== undefined && val !== '') {
        record[field.name] = val;
        hasAny = true;
      }
    }
    if (hasAny) rawItems.push(record);
  }
  const items = dedupeItems(rawItems, params);
  return { data: applyClientFilters(items, tool, params), items, rawItemCount: items.length };
}

function isLikelyMaintenanceHtml(html, $) {
  if (!html || html.trim().length < 60) return true;
  const clone = $('body').clone();
  clone.find('script, style, noscript').remove();
  const visible = clone.text().replace(/\\s+/g, ' ').trim();
  if (visible.length < 25) return true;
  if (visible.length < 600 && MAINTENANCE_PATTERNS.some((re) => re.test(visible))) return true;
  return false;
}

function checkedFields({ fields }) {
  const required = fields.filter((field) => field.required);
  return required.length > 0 ? required : fields;
}

function validateItems(tool, items) {
  const itemCount = items.length;
  if (tool.kind === 'structured') {
    return { valid: itemCount > 0, itemCount, requiredCoverage: itemCount > 0 ? 1 : 0, typeAccuracy: 1 };
  }
  if (itemCount < (tool.kind === 'detail' ? 1 : tool.minItems ?? 1)) {
    return { valid: false, itemCount, requiredCoverage: 0, typeAccuracy: 0 };
  }
  const textsOf = ({ name }) => items.map((item) => String([item[name] ?? ''].flat().join(' ')).trim()).filter(Boolean);
  const hits = checkedFields(tool).map((field) => textsOf(field).length);
  const requiredCoverage =
    hits.length > 0 ? hits.reduce((sum, count) => sum + count, 0) / (hits.length * itemCount) : 1;
  const checks = tool.fields.flatMap((field) => {
    const { valueType, transform, fingerprint } = field;
    const longest = fingerprint.lengthMax > 0 ? Math.max(400, fingerprint.lengthMax * 8) : 2000;
    const maxLength = transform === 'join_text' ? 6000 : longest;
    const allowsPlainNumber = valueType === 'number' || (tool.sourceMode === 'json_api' && valueType === 'price');
    return textsOf(field).map(
      (text) =>
        text.length <= maxLength &&
        (matchesValueType(text, valueType) || (allowsPlainNumber && PLAIN_NUMBER_RE.test(text))),
    );
  });
  const typeAccuracy = checks.length > 0 ? checks.filter(Boolean).length / checks.length : 1;
  return {
    valid: !hits.includes(0) && requiredCoverage >= 0.7 && typeAccuracy >= 0.7,
    itemCount,
    requiredCoverage: round(requiredCoverage),
    typeAccuracy: round(typeAccuracy),
  };
}

function looksLikeRandomHash(token) {
  if (!token || token.length < 4) return false;
  const hasDigit = /\\d/.test(token);
  const hasLetter = /[a-zA-Z]/.test(token);
  const isHex = /^[0-9a-fA-F]{5,}$/.test(token);
  const hasMixedCase = /[a-z]/.test(token) && /[A-Z]/.test(token);
  if (!hasDigit && !hasMixedCase) return false;
  return isHex || (hasDigit && hasLetter) || (hasMixedCase && token.length >= 6);
}

function cssModuleParts(cls) {
  const match = CSS_MODULE_INFIX_HASH_RE.exec(cls.trim());
  return match && looksLikeRandomHash(match[2]) ? [match[1], match[3]] : undefined;
}

function stripHashedSuffix(cls) {
  const name = cls.trim();
  if (HASHED_CLASS_PATTERNS.some((re) => re.test(name))) return null;
  const parts = cssModuleParts(name);
  if (parts) return parts.join('__');
  const vite = VITE_CSS_MODULE_RE.exec(name);
  if (vite && (vite[3] || looksLikeRandomHash(vite[2]))) return \`\${vite[1]}_\`;
  const suffixed = [DOUBLE_UNDERSCORE_HASH_RE, HASHED_SUFFIX_RE, /^([a-zA-Z][a-zA-Z0-9-]{2,40})-([a-zA-Z0-9]{5,12})$/]
    .map((re) => re.exec(name))
    .find((match) => match && looksLikeRandomHash(match[2]));
  return suffixed ? suffixed[1] : name;
}

function isHashedClass(cls) {
  return stripHashedSuffix(cls) !== cls.trim();
}

function isUtilityClass(cls) {
  return UTILITY_CLASS_PATTERNS.some((re) => re.test(cls.trim()));
}

function splitTokens(raw) {
  if (!raw) return [];
  return String(raw)
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[^a-zA-Z0-9]+/g, ' ')
    .toLowerCase()
    .trim()
    .split(/\\s+/)
    .filter((tok) => tok.length >= 2 && !looksLikeRandomHash(tok) && !/^\\d+$/.test(tok));
}

function jaccard(a, b) {
  if (a.length === 0 || b.length === 0) return 0;
  const setA = new Set(a);
  const setB = new Set(b);
  let inter = 0;
  for (const item of setA) {
    if (setB.has(item)) inter++;
  }
  const union = setA.size + setB.size - inter;
  return union === 0 ? 0 : inter / union;
}

function getElTag(el) {
  return (el?.tagName || el?.name || '').toLowerCase();
}

function getElClasses(el) {
  const raw = el?.attribs?.class;
  if (!raw) return [];
  return raw.split(/\\s+/).map((c) => c.trim()).filter(Boolean);
}

function cssEscape(value) {
  return String(value).replace(/([^a-zA-Z0-9_-])/g, '\\\\$1');
}

function expandSynonyms(tokens) {
  const words = tokens.map((token) => token.toLowerCase());
  return [...new Set([...words, ...words.flatMap((word) => SYNONYMS.get(word) ?? [])])];
}

function tokenSimilarity(tokens, known, synonymWeight) {
  return Math.max(jaccard(tokens, known), jaccard(expandSynonyms(tokens), expandSynonyms(known)) * synonymWeight);
}

function lengthSimilarity(values, { lengthMin, lengthMax, lengthAvg }, minScale, maxScale) {
  if (lengthAvg <= 0) return 0.5;
  const average = values.reduce((sum, value) => sum + value.length, 0) / values.length;
  const ratio = Math.min(average, lengthAvg) / Math.max(average, lengthAvg);
  const isInBounds = average >= lengthMin * minScale && average <= Math.max(lengthMax * maxScale, lengthMax + 40);
  return isInBounds ? Math.min(1, ratio * 0.8 + 0.2) : ratio * 0.7;
}

function sampleOverlap(values, sampleValues, wordWeight = 0.85) {
  const clean = (list) => list.map((text) => text.toLowerCase().trim()).filter(Boolean);
  const samples = clean(sampleValues);
  const found = clean(values);
  if (samples.length === 0 || found.length === 0) return 0;
  const exact = found.filter((value) => samples.includes(value)).length;
  if (exact > 0) return Math.min(1, exact / Math.min(samples.length, found.length));
  return jaccard(samples.flatMap(splitTokens), found.flatMap(splitTokens)) * wordWeight;
}

function hasEvidence({ valueType, fingerprint }, tokens, known, values) {
  const synonyms = new Set(expandSynonyms(known));
  if (tokens.some((token) => token.length >= 2 && synonyms.has(token.toLowerCase()))) return true;
  if (sampleOverlap(values, fingerprint.sampleValues) >= 0.3) return true;
  const symbol = { price: STRICT_PRICE_SYMBOL_RE, currency: STRICT_CURRENCY_SYMBOL_RE }[valueType];
  return Boolean(symbol) && values.filter((value) => symbol.test(value.trim())).length / values.length >= 0.6;
}

function inferValueType(values, attribute, tag) {
  if (tag === 'img' || attribute === 'src' || values.every((value) => IMAGE_URL_RE.test(value))) return 'image';
  if (attribute === 'href') return 'url';
  if (tag === 'time' || attribute === 'datetime') return 'date';
  const shares = { email: 0.8, price: 0.7, date: 0.7, boolean: 0.85, currency: 0.85, number: 0.8, url: 0.85 };
  const fits = ([type, share]) => values.filter((value) => matchesValueType(value, type)).length / values.length >= share;
  return Object.entries(shares).find(fits)?.[0] ?? 'text';
}

function scoreAsText(inferred, known, misfits, misfitScore, numberScore) {
  if (misfits.includes(inferred)) return misfitScore;
  if (inferred !== 'number' && inferred !== 'date') return 1;
  const numeric = ['rating', 'score', 'stars', 'count', 'year', 'date', 'sku', 'id', 'stock', 'rank'];
  return known.some((token) => numeric.includes(token)) ? 0.85 : numberScore;
}

function assignFields(fields, candidates, score, minScore, keysOf) {
  const pairs = fields
    .flatMap((field, index) => candidates.map((candidate) => ({ index, candidate, score: score(field, candidate) })))
    .filter((pair) => pair.score >= minScore)
    .sort((a, b) => b.score - a.score);
  const matches = new Map();
  const used = new Set();
  for (const pair of pairs) {
    const keys = keysOf(pair.candidate);
    if (matches.has(pair.index) || keys.some((key) => used.has(key))) continue;
    matches.set(pair.index, pair);
    for (const key of keys) used.add(key);
  }
  const indexes = [...fields.keys()];
  const required = indexes.filter((index) => fields[index].required);
  const counted = required.length > 0 ? required : indexes;
  const average = counted.reduce((sum, index) => sum + (matches.get(index)?.score ?? 0), 0) / Math.max(1, counted.length);
  return { matches, average };
}

function countBonus({ baselineSampleCount: baseline = 0 }, count) {
  return baseline > 0 ? (0.08 * Math.min(count, baseline)) / Math.max(count, baseline) : 0.04;
}

function round(value) {
  return Math.round(value * 1000) / 1000;
}

function checkRepair(tool, repaired, { items }, rate) {
  const check = validateItems(repaired, items);
  if (!check.valid || computeDiffs(tool, repaired).length === 0) return undefined;
  return { tool: repaired, items, confidence: rate(check) };
}

function pickBestRepair(repairs) {
  return repairs.filter(Boolean).sort((a, b) => b.confidence - a.confidence)[0];
}

function keepsShape(tool, { items, confidence }, isFiltered) {
  const baseline = tool.baselineSampleCount ?? 0;
  const isList = tool.kind !== 'detail' && tool.kind !== 'structured';
  const isCollapsed =
    (baseline >= 10 && items.length <= 1 && confidence < 0.9) || (baseline >= 8 && items.length / baseline < 0.15);
  if (isList && !isFiltered && isCollapsed) return false;
  if (items.length < 4) return true;
  const clean = (value) => String(value).replace(/\\s+/g, ' ').trim().toLowerCase();
  return checkedFields(tool).every(({ name, valueType, fingerprint }) => {
    if (valueType === 'boolean' || valueType === 'currency') return true;
    const samples = new Set(fingerprint.sampleValues.map(clean).filter(Boolean));
    const values = items.map((item) => clean([item[name] ?? ''].flat().join(', '))).filter(Boolean);
    return samples.size < 2 || values.length < 4 || new Set(values).size > 1;
  });
}

function findRepair(tool, attempts, isFiltered) {
  for (const [index, attempt] of attempts.entries()) {
    const repair = attempt();
    if (repair && keepsShape(tool, repair, isFiltered)) return { tool: repair.tool, tier: index + 1 };
  }
  return undefined;
}

function extractElTokens($, el) {
  const tag = getElTag(el);
  const attrs = el.attribs ?? {};
  const classTokens = (node) =>
    getElClasses(node)
      .filter((cls) => !isUtilityClass(cls))
      .flatMap((cls) => splitTokens(stripHashedSuffix(cls)));
  const texts = ['id', 'itemprop', 'role', 'aria-label', 'name', 'title', 'alt', 'placeholder'].map((key) => attrs[key]);
  for (const [key, value] of Object.entries(attrs)) {
    if (key.startsWith('data-')) texts.push(key.slice(5), value.length <= 60 ? value : '');
  }
  const parent = el.parent;
  const isOnlyChild = ['div', 'span', 'p', 'dd', 'li'].includes(getElTag(parent)) && $(parent).children().length === 1;
  const hasOwnClass = getElClasses(el).some((cls) => !isUtilityClass(cls) && !isHashedClass(cls));
  if (tag === 'td') {
    const column = $(el).index();
    const $table = $(el).closest('table');
    const $head = $table.children('thead').find('th').eq(column);
    const $header =
      $head.length > 0 ? $head : $table.children('tbody').children('tr').first().children('th').eq(column);
    texts.push($header.text(), $header.attr('data-field'), $header.attr('data-col'));
  }
  if (tag === 'dd') texts.push($(el).prev('dt').text());
  const $prev = $(el).prev();
  const label = $prev.text().trim();
  if (label.length <= 32 && ($prev.is('label, dt') || $prev.attr('class')?.toLowerCase().includes('label'))) {
    texts.push(label);
  }
  return [
    ...new Set([
      ...(['div', 'span', 'p'].includes(tag) ? [] : [tag]),
      ...classTokens(el),
      ...(isOnlyChild && !hasOwnClass ? classTokens(parent) : []),
      ...texts.flatMap(splitTokens),
    ]),
  ];
}

function selectAll($, selector, rootEl) {
  try {
    return (rootEl ? $(rootEl).find(selector) : $(selector)).toArray();
  } catch {
    return [];
  }
}

function markerSelectors({ attribs = {} }) {
  return ['data-testid', 'itemprop', 'data-field']
    .filter((name) => attribs[name])
    .map((name) => \`[\${name}="\${attribs[name]}"]\`);
}

function preferredClass(el) {
  const names = getElClasses(el).filter((cls) => !isHashedClass(cls) && !isUtilityClass(cls));
  const isMeaningful = (cls) =>
    !/^(?:heading|display|text|title|body|caption|label)-\\d+$/i.test(cls) &&
    /__|title|headline|name|date|time|author|category|summary|desc|excerpt|price|meta|role|byline/i.test(cls);
  return names.find(isMeaningful) ?? names[0];
}

function stablePrefix(el) {
  return getElClasses(el)
    .filter((cls) => !isUtilityClass(cls) && isHashedClass(cls))
    .map(stripHashedSuffix)
    .find((name) => name?.length >= 3);
}

function modulePartsSelector([start, end]) {
  return \`[class*="\${start}__"][class*="__\${end}"]\`;
}

function stableClassSelector(el) {
  const parts = getElClasses(el).filter((cls) => !isUtilityClass(cls)).map(cssModuleParts).find(Boolean);
  if (parts) return modulePartsSelector(parts);
  const prefix = stablePrefix(el);
  return prefix && \`[class*="\${prefix}"]\`;
}

function buildElementSelector($, el, rootEl) {
  const tag = getElTag(el) || '*';
  const { id, role, 'aria-label': label } = el.attribs ?? {};
  const cls = preferredClass(el);
  const stable = stableClassSelector(el);
  const candidates = [
    ...markerSelectors(el),
    !rootEl && id && !isHashedClass(id) && \`#\${cssEscape(id)}\`,
    cls && \`\${tag}.\${cssEscape(cls)}\`,
    cls && \`.\${cssEscape(cls)}\`,
    stable && \`\${tag}\${stable}\`,
    stable,
    role && \`\${tag}[role="\${role}"]\`,
    !rootEl && label && label.length <= 24 && \`\${tag}[aria-label="\${label}"]\`,
    tag === 'td' && \`td:nth-child(\${$(el).index() + 1})\`,
    ['h1', 'h2', 'h3', 'h4', 'time', 'img', 'a', 'p', 'strong', 'em'].includes(tag) && tag,
  ].filter(Boolean);
  const countMatches = (selector) => {
    const nodes = selectAll($, selector, rootEl);
    return nodes.includes(el) ? nodes.length : 0;
  };
  const isUnique = (selector) => countMatches(selector) === 1;
  const nested = [];
  if (el.parent?.type === 'tag' && el.parent !== rootEl) {
    const parentClass = preferredClass(el.parent);
    const parentPrefix = stablePrefix(el.parent);
    const suffix = parentClass ? \`.\${cssEscape(parentClass)}\` : parentPrefix ? \`[class*="\${parentPrefix}"]\` : '';
    nested.push(...candidates.slice(0, 5).map((selector) => \`\${getElTag(el.parent)}\${suffix} > \${selector}\`));
  }
  const leadsItsRun = (node) =>
    node === rootEl || !node?.parent || ($(node.parent).children(getElTag(node))[0] === node && leadsItsRun(node.parent));
  const isTellable = (selector) => {
    const count = countMatches(selector);
    return rootEl && selectAll($, selector, rootEl)[0] !== el && (count <= ${MAX_TOLD_APART} || leadsItsRun(el));
  };
  const unclassed = \`\${tag}:not([class])\`;
  const best =
    candidates.find(isUnique) ??
    nested.find(isUnique) ??
    candidates.find((selector) => countMatches(selector) > 0 && !isTellable(selector)) ??
    (rootEl && tag === 'p' && !el.attribs.class && isUnique(unclassed) ? unclassed : undefined);
  if (best) return best;
  const steps = [];
  let node = el;
  for (; node?.type === 'tag' && node !== rootEl && steps.length < 6; node = node.parent) {
    const name = getElTag(node);
    const siblings = $(node.parent).children(name).toArray();
    steps.unshift(siblings.length > 1 ? \`\${name}:nth-of-type(\${siblings.indexOf(node) + 1})\` : name);
  }
  const path = steps.join(' > ');
  return rootEl && node === rootEl ? \`> \${path}\` : path;
}

function buildFallbackSelectors($, el, primary, rootEl) {
  const tag = getElTag(el);
  const classSelectors = getElClasses(el)
    .filter((cls) => !isUtilityClass(cls))
    .flatMap((cls) => {
      if (!isHashedClass(cls)) return [\`.\${cssEscape(cls)}\`, \`\${tag}.\${cssEscape(cls)}\`];
      const parts = cssModuleParts(cls);
      if (parts) return [\`\${tag}\${modulePartsSelector(parts)}\`, modulePartsSelector(parts)];
      const prefix = stripHashedSuffix(cls);
      return prefix?.length >= 3 ? [\`[class*="\${prefix}"]\`, \`\${tag}[class*="\${prefix}"]\`] : [];
    });
  const candidates = [
    ...markerSelectors(el),
    ...classSelectors,
    tag === 'td' && \`td:nth-child(\${$(el).index() + 1})\`,
    ['h1', 'h2', 'h3', 'h4', 'time', 'img', 'a'].includes(tag) && tag,
  ];
  const isUsable = (selector) => selector && selector !== primary && selectAll($, selector, rootEl).includes(el);
  return [...new Set(candidates.filter(isUsable))].slice(0, 5);
}

function tryTier1HtmlHeal($, tool, baseUrl) {
  const structured = extractStructured($, baseUrl);
  const minItems = tool.minItems ?? 1;
  const isList = tool.kind === 'collection' || tool.kind === 'search';
  let { containerSelector } = tool;
  if (isList && selectAll($, containerSelector).length < minItems) {
    containerSelector =
      (tool.containerFallbackSelectors ?? []).find((selector) => selectAll($, selector).length >= minItems) ??
      containerSelector;
  }
  const containers = selectAll($, containerSelector);
  const scopes = isList ? containers : tool.kind === 'detail' ? [containers[0] ?? $.root()[0]] : [];
  const readNearby = nearbyReader($, scopes);
  const isReadable = (field) => {
    const texts = scopes
      .map((scope) => String(extractFieldFromScope($(scope), field, structured, baseUrl, readNearby) ?? '').trim())
      .filter(Boolean);
    const fitting = texts.filter((text) => matchesValueType(text, field.valueType));
    return texts.length > 0 && texts.length / scopes.length >= 0.7 && fitting.length / texts.length >= 0.7;
  };
  const fits = (value, { valueType }) => matchesValueType(String([value].flat()[0] ?? ''), valueType);
  const findPublished = (field) => {
    const path = [field.jsonPath, ...(JSONLD_FIELD_PATHS[field.name] ?? [field.name])].find(
      (candidate) =>
        candidate && structured.jsonLdBlocks.some((block) => fits(resolveJsonPath(block, candidate), field)),
    );
    if (path) return { ...field, strategy: 'jsonld', selector: path, jsonPath: path };
    const key = (OG_FIELD_KEYS[field.name] ?? []).find((candidate) =>
      fits(structured.openGraph[candidate] ?? structured.metaTags[candidate], field),
    );
    return key && { ...field, strategy: 'opengraph', selector: key, jsonPath: key };
  };
  let usesPublished = false;
  const fields = tool.fields.map((field) => {
    if (isReadable(field)) return field;
    const fallback = field.fallbackSelectors.map((selector) => ({ ...field, selector })).find(isReadable);
    if (fallback || !['detail', 'structured'].includes(tool.kind)) return fallback ?? field;
    const published = findPublished(field);
    usesPublished ||= Boolean(published);
    return published ?? field;
  });
  const repaired = { ...tool, containerSelector, fields };
  const extraction = extractHtmlToolData($, repaired, baseUrl);
  return checkRepair(tool, repaired, extraction, () => (usesPublished ? 0.86 : 0.93));
}

function isInSkippedLandmark({ parent }) {
  if (!parent) return false;
  const isSkipped =
    SKIP_LANDMARKS.has(getElTag(parent)) ||
    ['navigation', 'banner', 'contentinfo'].includes(parent.attribs?.role?.toLowerCase());
  return isSkipped || isInSkippedLandmark(parent);
}

function buildGroupSelector($, elements) {
  const [first] = elements;
  const tag = getElTag(first);
  const names = getElClasses(first).filter((cls) => !isUtilityClass(cls));
  const shared = names.filter(
    (cls) => !isHashedClass(cls) && elements.every((el) => getElClasses(el).includes(cls)),
  );
  let candidates;
  if (tag === 'tr') {
    const table = buildElementSelector($, $(first).closest('table')[0]);
    const isInBody = getElTag(first.parent) === 'tbody';
    candidates = [
      ...shared.slice(0, 1).map((cls) => \`tr.\${cssEscape(cls)}\`),
      isInBody ? \`\${table} > tbody > tr\` : \`\${table} > tr\`,
      isInBody ? \`\${table} tbody tr\` : \`\${table} tr\`,
    ];
  } else {
    const prefixes = names
      .filter(isHashedClass)
      .map(stripHashedSuffix)
      .filter(
        (prefix) =>
          prefix?.length >= 3 &&
          elements.every((el) => getElClasses(el).some((cls) => stripHashedSuffix(cls) === prefix)),
      );
    const markers = ['data-testid', 'data-role', 'data-type', 'itemtype', 'role'].filter(
      (name) => first.attribs[name] && elements.every((el) => el.attribs[name] === first.attribs[name]),
    );
    candidates = [
      ...shared.map((cls) => \`.\${cssEscape(cls)}\`),
      ...prefixes.map((prefix) => \`[class*="\${prefix}"]\`),
      ...markers.map((name) => \`[\${name}="\${first.attribs[name]}"]\`),
    ].flatMap((selector) => [\`\${tag}\${selector}\`, selector]);
    if (first.parent?.type === 'tag') candidates.push(\`\${buildElementSelector($, first.parent)} > \${tag}\`);
    candidates.push(tag);
  }
  const covering = candidates
    .map((selector) => ({ selector, nodes: selectAll($, selector) }))
    .filter(({ nodes }) => elements.every((el) => nodes.includes(el)))
    .sort((a, b) => a.nodes.length - b.nodes.length);
  return covering[0]?.selector ?? candidates[0];
}

function collectContainerGroups($) {
  const groups = new Map();
  const register = (elements) => {
    const selector = buildGroupSelector($, elements);
    if (!groups.has(selector)) groups.set(selector, { selector, elements });
  };
  const bucketsOf = (elements, extra) => {
    const buckets = new Map();
    for (const el of elements) {
      const names = getElClasses(el)
        .filter((cls) => !isUtilityClass(cls))
        .map(stripHashedSuffix)
        .filter(Boolean);
      const key = \`\${extra(el)}|\${names.sort().slice(0, 2).join('.')}\`;
      buckets.set(key, [...(buckets.get(key) ?? []), el]);
    }
    return [...buckets.values()].filter((bucket) => bucket.length >= 2);
  };

  for (const table of $('table').toArray()) {
    if (isInSkippedLandmark(table)) continue;
    const bodyRows = $(table).children('tbody').children('tr').toArray();
    const rows = bodyRows.length >= 2 ? bodyRows : $(table).children('tr').toArray();
    const dataRows = rows.filter((row) => {
      const $cells = $(row).children('td');
      return $cells.length >= 2 && $cells.find('table').length === 0;
    });
    bucketsOf(dataRows, (row) => $(row).children('td').length).forEach(register);
  }

  for (const parent of $('body, main, section, div, ul, ol').toArray()) {
    if (isInSkippedLandmark(parent)) continue;
    const children = $(parent)
      .children('article, li, div, section')
      .toArray()
      .filter((child) => $(child).text().replace(/\\s+/g, ' ').trim().length >= 8);
    for (const elements of bucketsOf(children, getElTag)) {
      const isThinLink = (el) =>
        $(el).children().length === 1 && $(el).children('a').length === 1 && $(el).text().trim().length < 35;
      if (elements.every(isThinLink)) continue;
      register(elements);
      let inner = elements;
      const childrenOf = (el) => $(el).children().not('script, style');
      for (let depth = 0; depth < 3 && inner.every((el) => childrenOf(el).length === 1); depth++) {
        inner = inner.map((el) => childrenOf(el)[0]);
        register(inner);
      }
    }
  }
  return [...groups.values()];
}

function collectElementCandidates($, scopes, isList) {
  const candidates = new Map();
  const add = (el, attribute) => {
    const selector = buildElementSelector($, el, isList ? scopes[0] : undefined);
    const key = \`\${selector}|\${attribute ?? 'text'}\`;
    if (candidates.has(key)) return;
    const values = scopes
      .map((scope) => $(selectAll($, selector, isList ? scope : undefined)[0]))
      .map(($match) => (attribute ? $match.attr(attribute) ?? '' : $match.text()).replace(/\\s+/g, ' ').trim())
      .filter(Boolean);
    const sample = \`\${attribute ?? 'text'}::\${values.slice(0, 3).join('||')}\`;
    candidates.set(key, { el, selector, attribute, values, coverage: values.length / scopes.length, keys: [key, sample] });
  };
  const inline = 'strong, em, b, i, small, mark, abbr, br, script, style';
  const $all = $(scopes[0]).find('h1, h2, h3, h4, h5, h6, a[href], img[src], time, td, dd, p, span, strong, em, small, div');
  for (const el of $all.toArray()) {
    const { src, href, datetime } = el.attribs;
    const isLeaf = $(el).is('img, time, a, h1, h2, h3, h4, h5, h6, td, dd') || $(el).children().not(inline).length === 0;
    if (!isLeaf) continue;
    if (getElTag(el) === 'img') {
      if (src) add(el, 'src');
      continue;
    }
    if (getElTag(el) === 'a' && href && !/^(?:#|javascript:)/.test(href)) add(el, 'href');
    if (getElTag(el) === 'time' && datetime) add(el, 'datetime');
    add(el);
  }
  return [...candidates.values()].filter(({ values }) => values.length > 0);
}

function scoreTag(tag, preferred) {
  const families = {
    heading: ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'],
    block: ['p', 'div', 'section', 'article', 'blockquote'],
    inline: ['span', 'strong', 'em', 'b', 'i', 'small', 'mark', 'label'],
    cell: ['td', 'th', 'dd'],
  };
  const familyOf = (name) => Object.keys(families).find((family) => families[family].includes(name)) ?? name;
  const family = familyOf(tag);
  const known = preferred.map(familyOf);
  if (preferred.length === 0) return 0.5;
  if (preferred.includes(tag)) return 1;
  if (family === 'cell' || known.includes('cell')) return 0.65;
  if (known.includes(family)) return 0.75;
  if ((family === 'heading' && known.includes('a')) || (tag === 'a' && known.includes('heading'))) return 0.7;
  return 0.25;
}

function depthOf(el, rootEl) {
  let depth = 0;
  for (let node = el.parent; node && depth < 32; node = node.parent) {
    if (node === rootEl) return depth + 1;
    if (node.type === 'tag') depth++;
  }
  return depth;
}

function scoreElement($, field, { el, attribute, values, coverage }, rootEl) {
  if (field.strategy === 'nearby') return 0;
  const { valueType, fingerprint } = field;
  const isText = valueType === 'text';
  const isLinkValue = attribute === 'href' || attribute === 'src';
  const linkAttribute = { url: 'href', image: 'src' }[valueType];
  if (linkAttribute ? attribute !== linkAttribute : isLinkValue) return 0;
  const typeRatio = values.filter((value) => matchesValueType(value, valueType)).length / values.length;
  if (coverage < 0.4 || (!isText && typeRatio < 0.6)) return 0;

  const tokens = extractElTokens($, el);
  const known = [...new Set([...fingerprint.semanticTokens, ...splitTokens(field.name)])];
  const semantic = (list) => list.filter((token) => !GENERIC_TAG_TOKENS.has(token));
  if (!hasEvidence(field, semantic(tokens), semantic(known), values)) return 0;

  const tag = getElTag(el);
  const typeScore = isText
    ? scoreAsText(inferValueType(values, attribute, tag), known, ['price', 'url', 'image', 'email'], 0.15, 0.35)
    : typeRatio;
  let tagScore = scoreTag(tag, fingerprint.preferredTags);
  if (field.attribute) tagScore = attribute === field.attribute ? Math.min(1, tagScore + 0.2) : tagScore * 0.4;
  const base =
    typeScore * 0.35 +
    tokenSimilarity(tokens, known, 0.92) * 0.3 +
    lengthSimilarity(values, fingerprint, 0.5, 2) * 0.15 +
    tagScore * 0.12 +
    (1 / (1 + Math.abs(depthOf(el, rootEl) - fingerprint.structuralDepth))) * 0.08;
  return Math.min(1, base * (0.75 + 0.25 * coverage) + sampleOverlap(values, fingerprint.sampleValues, 0.8) * 0.18);
}

function matchFields($, tool, scopes, isList) {
  const rootEl = isList ? scopes[0] : undefined;
  const { matches, average } = assignFields(
    tool.fields,
    collectElementCandidates($, scopes, isList),
    (field, candidate) => scoreElement($, field, candidate, rootEl),
    0.35,
    ({ keys }) => keys,
  );
  const fields = tool.fields.map((field, index) => {
    const match = matches.get(index)?.candidate;
    if (!match) return field;
    const { el, selector, attribute } = match;
    const fallbacks = [...buildFallbackSelectors($, el, selector, rootEl), ...field.fallbackSelectors];
    return {
      ...field,
      strategy: attribute ? 'attribute' : 'css',
      selector,
      ...(attribute ? { attribute } : {}),
      fallbackSelectors: [...new Set(fallbacks)].slice(0, 5),
    };
  });
  return { fields, average };
}

function tryTier2HtmlHeal($, html, tool, baseUrl) {
  if (isLikelyMaintenanceHtml(html, $)) return undefined;
  const check = (repaired, rate) => checkRepair(tool, repaired, extractHtmlToolData($, repaired, baseUrl), rate);
  let repair;
  if (tool.kind === 'detail') {
    const scope = $('main')[0] ?? $('article')[0] ?? $('body')[0];
    const { fields, average } = matchFields($, tool, [scope], false);
    if (average < 0.45) return undefined;
    repair = check({ ...tool, fields }, ({ requiredCoverage, typeAccuracy }) =>
      Math.min(0.95, round(average * 0.6 + requiredCoverage * 0.25 + typeAccuracy * 0.15)),
    );
  } else if (tool.kind === 'collection' || tool.kind === 'search') {
    const baseline = tool.baselineSampleCount ?? 0;
    const closeness = ({ elements: { length } }) =>
      baseline > 0 ? Math.min(length, baseline) / Math.max(length, baseline) : Math.min(1, length / 5);
    const groups = collectContainerGroups($)
      .sort((a, b) => closeness(b) - closeness(a))
      .slice(0, 12);
    repair = pickBestRepair(
      groups.map(({ selector, elements }) => {
        const { fields, average } = matchFields($, tool, elements, true);
        if (average < 0.42) return undefined;
        const repaired = { ...tool, containerSelector: selector, fields };
        return check(repaired, ({ requiredCoverage, typeAccuracy, itemCount }) =>
          Math.min(
            0.97,
            round(average * 0.58 + requiredCoverage * 0.22 + typeAccuracy * 0.12 + countBonus(tool, itemCount)),
          ),
        );
      }),
    );
  }
  return repair?.confidence >= 0.45 ? repair : undefined;
}

function extractJsonToolData(jsonPayload, tool, baseUrl, params = {}) {
  const root = resolveJsonPath(jsonPayload, tool.itemsJsonPath || '$');
  let rawNodes = [];
  if (Array.isArray(root)) {
    rawNodes = root.filter((x) => x && typeof x === 'object' && !Array.isArray(x));
  } else if (root && typeof root === 'object' && !Array.isArray(root) && tool.kind === 'detail') {
    rawNodes = [root];
  }
  const rawItems = [];
  for (const node of rawNodes) {
    const record = {};
    let hasAny = false;
    for (const field of tool.fields || []) {
      const expr = field.jsonPath || field.selector;
      if (!expr) continue;
      const val = resolveJsonPath(node, expr);
      const values = [val]
        .flat()
        .filter((entry) => ['string', 'number', 'boolean'].includes(typeof entry))
        .map((entry) => (typeof entry === 'string' ? applyTransform(entry, field, baseUrl) : entry))
        .filter((entry) => entry !== undefined && entry !== '');
      const extracted = Array.isArray(val) && field.multiple && values.length > 0 ? values : values[0];
      if (extracted !== undefined) {
        record[field.name] = extracted;
        hasAny = true;
      }
    }
    if (hasAny) rawItems.push(record);
  }
  if (tool.kind === 'detail') {
    return { data: rawItems[0] ?? null, items: rawItems.slice(0, 1), rawItemCount: rawItems.length > 0 ? 1 : 0 };
  }
  const items = dedupeItems(rawItems, params);
  return { data: applyClientFilters(items, tool, params), items, rawItemCount: items.length };
}

function findObjectArrays(payload) {
  const found = [];
  const walk = (node, path, depth) => {
    if (depth > 6 || typeof node !== 'object' || node === null) return;
    if (!Array.isArray(node)) {
      for (const [key, value] of Object.entries(node)) walk(value, path ? \`\${path}.\${key}\` : key, depth + 1);
      return;
    }
    const items = node.filter(isObject);
    if (items.length > 0 && items.length >= Math.ceil(node.length * 0.5)) found.push({ path: path || '$', items });
  };
  walk(payload, '', 0);
  const rank = ({ path, items }) => {
    const keys = path === '$' ? [] : path.split('.');
    const sample = items.slice(0, 5);
    const averageKeys = sample.reduce((sum, item) => sum + Object.keys(item).length, 0) / sample.length;
    return (
      (items.length >= 2 ? 100 : 20) +
      (path === '$' ? 35 : 0) +
      (PREFERRED_COLLECTION_KEYS.has(keys.at(-1)?.toLowerCase()) ? 45 : 0) +
      Math.min(40, items.length * 3) +
      Math.min(30, averageKeys * 4) -
      keys.length * 8
    );
  };
  return found.sort((a, b) => rank(b) - rank(a));
}

function hasRows(payload, depth = 0) {
  if (depth > 6 || typeof payload !== 'object' || payload === null) return false;
  if (Array.isArray(payload)) return payload.some((entry) => isObject(entry) && Object.keys(entry).length > 0);
  return Object.values(payload).some((value) => hasRows(value, depth + 1));
}

function isMaintenanceJson(payload) {
  if (Array.isArray(payload)) return false;
  if (!isObject(payload) || [payload.maintenance, payload.offline, payload.unavailable].includes(true)) return true;
  const isDown = (text) =>
    typeof text === 'string' &&
    [/\\b(?:maintenance|unavailable|offline|down)\\b/i, ...MAINTENANCE_PATTERNS].some((re) => re.test(text));
  const { errors, data } = payload;
  if (Array.isArray(errors) && (data ?? null) === null && errors.some((entry) => isDown(entry?.message))) return true;
  const notices = ['status', 'state', 'message', 'error', 'detail', 'notice'];
  return notices.some((key) => isDown(payload[key])) && !hasRows(payload);
}

function isEmptyJson(payload) {
  return isMaintenanceJson(payload) || !hasRows(payload);
}

function matchesJsonType(text, valueType) {
  return (
    matchesValueType(text, valueType) ||
    ((valueType === 'number' || valueType === 'price') && PLAIN_NUMBER_RE.test(text.trim()))
  );
}

function tryTier1JsonHeal(payload, tool, baseUrl) {
  if (isEmptyJson(payload)) return undefined;
  const paths = [tool.itemsJsonPath, ...(tool.containerFallbackSelectors ?? []), ...COMMON_ITEMS_PATHS];
  for (const itemsJsonPath of new Set(paths.filter(Boolean))) {
    const rows = resolveJsonPath(payload, itemsJsonPath);
    const items = Array.isArray(rows) ? rows.filter(isObject) : [];
    if (items.length < Math.max(1, tool.minItems ?? 1)) continue;
    const isReadable = (path, { valueType }) => {
      const texts = items
        .map((item) => String([resolveJsonPath(item, path) ?? ''].flat().join(' ')).trim())
        .filter(Boolean);
      const fitting = texts.filter((text) => matchesJsonType(text, valueType));
      return texts.length > 0 && texts.length / items.length >= 0.6 && fitting.length / texts.length >= 0.7;
    };
    const fields = tool.fields.map((field) => {
      const current = field.jsonPath || field.selector;
      const path = [current, ...field.fallbackSelectors].find((option) => option && isReadable(option, field));
      if (!path) return field;
      const others = field.fallbackSelectors.filter((option) => option !== path);
      const fallbackSelectors =
        path === current ? field.fallbackSelectors : [...new Set([current, ...others])].slice(0, 5);
      return { ...field, strategy: 'json_api', jsonPath: path, selector: path, fallbackSelectors };
    });
    const repaired = { ...tool, itemsJsonPath, fields };
    const extraction = extractJsonToolData(payload, repaired, baseUrl);
    const repair = checkRepair(tool, repaired, extraction, ({ requiredCoverage, typeAccuracy }) =>
      Math.min(0.95, round(0.6 + requiredCoverage * 0.25 + typeAccuracy * 0.1)),
    );
    if (repair) return repair;
  }
  return undefined;
}

function keyTokens(path) {
  const last = path.split('.').at(-1).toLowerCase().trim();
  return [...new Set([...splitTokens(path), ...(last.length >= 2 ? [last] : [])])];
}

function collectLeaves(items) {
  const leaves = new Map();
  const isPlain = (value) => ['string', 'number', 'boolean'].includes(typeof value);
  const walk = (node, prefix, depth) => {
    for (const [key, value] of Object.entries(node)) {
      const path = prefix ? \`\${prefix}.\${key}\` : key;
      const isList = Array.isArray(value) && value.length > 0 && value.every(isPlain);
      if (isObject(value) && depth < 4) walk(value, path, depth + 1);
      if (!isPlain(value) && !isList) continue;
      const text = isList ? value.join(', ') : String(value).replace(/\\s+/g, ' ').trim();
      if (!text && !isList) continue;
      const leaf = leaves.get(path) ?? { path, raw: [], values: [], tokens: keyTokens(path) };
      leaf.raw.push(value);
      leaf.values.push(text);
      leaves.set(path, leaf);
    }
  };
  const sample = items.slice(0, 30);
  for (const item of sample) walk(item, '', 0);
  return [...leaves.values()].map((leaf) => ({ ...leaf, coverage: leaf.values.length / sample.length }));
}

function scoreLeaf(field, { raw, values, tokens, coverage }) {
  const { valueType, fingerprint } = field;
  const isText = valueType === 'text';
  const shareOf = (test) => values.filter(test).length / values.length;
  const typeRatio = shareOf((value) => matchesJsonType(value, valueType));
  if (coverage < 0.4 || (!isText && typeRatio < 0.6)) return 0;

  const known = [
    ...new Set([
      ...fingerprint.semanticTokens,
      ...keyTokens(field.name),
      ...keyTokens(field.jsonPath || field.selector),
    ]),
  ];
  if (!hasEvidence(field, tokens, known, values)) return 0;

  const inferred = ['boolean', 'number'].find((type) => raw.every((value) => typeof value === type));
  const misfits = ['price', 'url', 'image', 'email', 'boolean'];
  const typeScore = isText
    ? scoreAsText(inferred ?? inferValueType(values), known, misfits, 0.12, 0.3)
    : typeRatio;
  let hintBonus = 0;
  try {
    const hint = fingerprint.regexHint && new RegExp(fingerprint.regexHint, 'i');
    if (hint) hintBonus = shareOf((value) => hint.test(value)) * 0.08;
  } catch {
    void 0;
  }
  const base =
    typeScore * 0.34 +
    tokenSimilarity(tokens, known, 0.94) * 0.36 +
    lengthSimilarity(values, fingerprint, 0.45, 2.2) * 0.14 +
    sampleOverlap(values, fingerprint.sampleValues) * 0.16 +
    hintBonus;
  return Math.min(1, base * (0.72 + 0.28 * coverage));
}

function tryTier2JsonHeal(payload, tool, baseUrl) {
  if (isEmptyJson(payload)) return undefined;
  const repairs = findObjectArrays(payload)
    .slice(0, 10)
    .filter(({ items }) => items.length >= (tool.minItems ?? 1))
    .map(({ path: itemsJsonPath, items }) => {
      const { matches, average } = assignFields(tool.fields, collectLeaves(items), scoreLeaf, 0.34, ({ path }) => [path]);
      if (average < 0.38) return undefined;
      const fields = tool.fields.map((field, index) => {
        const path = matches.get(index)?.candidate.path;
        if (!path) return field;
        const previous = field.jsonPath || field.selector;
        const fallbackSelectors =
          previous && previous !== path
            ? [...new Set([previous, ...field.fallbackSelectors])].slice(0, 5)
            : field.fallbackSelectors;
        return { ...field, strategy: 'json_api', jsonPath: path, selector: path, fallbackSelectors };
      });
      const repaired = { ...tool, itemsJsonPath, fields };
      const extraction = extractJsonToolData(payload, repaired, baseUrl);
      return checkRepair(tool, repaired, extraction, ({ requiredCoverage, typeAccuracy, itemCount }) =>
        Math.min(
          0.97,
          round(average * 0.56 + requiredCoverage * 0.24 + typeAccuracy * 0.12 + countBonus(tool, itemCount)),
        ),
      );
    });
  return pickBestRepair(repairs);
}

function computeDiffs(before, after) {
  const isJson = after.sourceMode === 'json_api';
  const containerOf = (tool) => (isJson ? tool.itemsJsonPath ?? '$' : tool.containerSelector ?? '');
  const pathOf = (field) => (isJson && field.jsonPath) || field.selector;
  const diffs = [];
  if (containerOf(before) !== containerOf(after)) {
    diffs.push({ target: 'container', before: containerOf(before), after: containerOf(after) });
  }
  after.fields.forEach((field, index) => {
    const old = before.fields[index];
    if (pathOf(old) === pathOf(field) && old.strategy === field.strategy) return;
    diffs.push({
      target: 'field',
      fieldName: field.name,
      before: pathOf(old),
      after: pathOf(field),
      beforeStrategy: old.strategy,
      afterStrategy: field.strategy,
    });
  });
  return diffs;
}

function isIncomplete({ urlTemplate, requestBodyTemplate, params = [] }) {
  const defaults = params.map((param) => param.defaultValue);
  return JSON.stringify([urlTemplate, requestBodyTemplate, defaults]).includes('${HIDDEN}');
}

function parseJsonBody(body) {
  try {
    return JSON.parse(body);
  } catch {
    throw new Error('Upstream JSON API response could not be parsed as JSON');
  }
}

function keepRepair(toolIndex, repaired, params) {
  const isOtherPage = (repaired.params || []).some(
    ({ name, in: place, defaultValue }) =>
      (place === 'path' || place === 'url') && String(params[name] ?? defaultValue) !== String(defaultValue),
  );
  if (!isOtherPage) blueprint.tools[toolIndex] = repaired;
}

function hasActiveSearch(tool, params) {
  const isJson = tool.sourceMode === 'json_api';
  if (tool.kind !== 'search' && !isJson) return false;
  const isFilter = (name) =>
    (isJson && name !== 'url') ||
    ['query', 'q', 'search'].includes(name) ||
    tool.params.some((param) => param.name === name && ['query', 'filter', 'body', 'variable'].includes(param.in));
  return Object.entries(params).some(
    ([name, value]) =>
      !PAGINATION_AND_SORT_PARAMS.has(name) &&
      isFilter(name) &&
      (typeof value === 'string' ? value.trim() !== '' : isJson && ['number', 'boolean'].includes(typeof value)),
  );
}

function isLoginPage($, requestedUrl, finalUrl) {
  const { pathname } = new URL(finalUrl);
  const isRedirected = pathname !== new URL(requestedUrl).pathname && AUTH_PATH_RE.test(pathname);
  return isRedirected || $('input[type="password"]').length > 0;
}

function wordsOf(text) {
  const words = text
    .replace(/auto[-_ ]?complete/gi, 'autocomplete')
    .split(/(?<=[a-z])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/)
    .join(' ');
  return words.toLowerCase().match(/[a-z]+/g) ?? [];
}

function isWriteWord(word) {
  if (WRITE_WORDS.has(word)) return true;
  const joined = JOINED_VERB.exec(word);
  return joined !== null && !NOT_JOINED.test(word) && !WORD_ENDING.test(joined[2] ?? '');
}

function hasWriteWord(text) {
  const words = wordsOf(text);
  const readAt = words.includes('and') ? -1 : words.findIndex((word) => READ_WORDS.includes(word));
  const isNoun = (word, at) => NOUNS.includes(word) && readAt >= 0 && readAt < at;
  return words.some((word, at) => isWriteWord(word) && !isNoun(word, at));
}

function onlyWord(value) {
  return /^\\W*([a-z_]+)(?:\\W*$|[./;?#&=:])/i.exec(querystring.unescape(value))?.[1] ?? '';
}

function isWriteCall({ sourceMode, urlTemplate, params = [] }, values) {
  if (sourceMode !== 'json_api') return false;
  const segments = urlTemplate.split(/[/?#]/).map((segment) => segment.replace(/\\.json$/i, ''));
  return params.some(({ name, in: place, queryParamName: key = name, defaultValue = '' }) => {
    const value = String(values[name] ?? '');
    if (value === '' || value === String(defaultValue)) return false;
    if (place === 'path') {
      return segments.includes(\`{\${name}}\`) && hasWriteWord(onlyWord(value)) && !hasWriteWord(String(defaultValue));
    }
    if (place !== 'query') return false;
    if (SEARCH_KEY.test(key)) return /\\bmutation\\b/i.test(value) && value.includes('{');
    return ACTION_KEY.test(key) && (hasWriteWord(value) || /^\\d+$/.test(String(defaultValue)));
  });
}

function decodeTwice(text) {
  return querystring.unescape(querystring.unescape(text));
}

function wordsInAddress(text) {
  const parts = decodeTwice(text).toLowerCase().split(/[/\\\\?&=;#]/);
  return parts.map((part) => part.trim().replace(/\\.\\w*$/, ''));
}

function isActionCall({ sourceMode, kind, urlTemplate, params = [] }, url) {
  if (sourceMode === 'json_api' || kind === 'action' || !URL.canParse(url)) return false;
  const defaults = params.map(({ defaultValue = '' }) => defaultValue);
  const known = wordsInAddress([urlTemplate.replace(/^\\w+:\\/\\/[^/?#]*/, ''), ...defaults].join('/'));
  const { pathname, hash, searchParams } = new URL(url);
  const segments = decodeTwice(pathname + hash).split(/[/\\\\]/).map((part) => wordsInAddress(part)[0]);
  return (
    segments.some((word) => BARE_ACTION.test(word) && !known.includes(word)) ||
    [...searchParams].some(([key, value]) => {
      const [word] = wordsInAddress(value);
      return ACTION_KEY.test(key) && (BARE_ACTION.test(word) || hasWriteWord(value)) && !known.includes(word);
    })
  );
}

async function executeTool(toolIndex, params = {}) {
  const startedAt = Date.now();
  const tool = blueprint.tools[toolIndex];
  if (isIncomplete(tool)) {
    throw new Error(
      'The address, request body or a default value of this tool contained a saved header value, which was left out of the export. Put it back in blueprint.json in place of ${HIDDEN}.',
    );
  }
  if (tool.sourceCollectionTool && params.query && !params.url) {
    throw new Error('An exported server cannot look an item up by "query". Pass its address as "url".');
  }
  const isJson = tool.sourceMode === 'json_api';
  if (isWriteCall(tool, params)) {
    throw new Error('This value looks like it changes data, so nothing was called');
  }
  const targetUrl = buildToolRequestUrl(tool, params);
  if (isActionCall(tool, targetUrl)) {
    throw new Error('This address performs an action, so it was not opened');
  }
  const method = isJson && (tool.method === 'POST' || tool.isGraphql) ? 'POST' : 'GET';
  const built = method === 'POST' ? buildToolRequestBody(tool, params) : {};
  const fetched = await safeFetch(
    targetUrl,
    isJson
      ? {
          method,
          body: built.body,
          accept: 'application/json',
          headers: built.contentType ? { 'content-type': built.contentType } : {},
        }
      : {},
  );
  const finish = (result) => ({
    ok: false,
    toolName: tool.name,
    url: fetched.url,
    statusCode: fetched.statusCode,
    healed: false,
    ...result,
    durationMs: Date.now() - startedAt,
  });
  if (!fetched.ok) return finish({ error: \`HTTP \${fetched.statusCode}\` });

  const payload = isJson ? parseJsonBody(fetched.body) : undefined;
  const $ = isJson ? undefined : cheerio.load(fetched.body);
  const read = (current) =>
    isJson
      ? extractJsonToolData(payload, current, fetched.url, params)
      : extractHtmlToolData($, current, fetched.url, params);
  let extraction = read(tool);
  if (!isJson && extraction.items.length === 0 && isLoginPage($, targetUrl, fetched.url)) {
    return finish({ error: 'The site asked for a login, so nothing was read' });
  }

  const isFiltered = hasActiveSearch(tool, params);
  const isEmptyAnswer = () =>
    isJson
      ? !isMaintenanceJson(payload) && (hasRows(payload) || JSON.stringify(resolveJsonPath(payload, tool.itemsJsonPath)) === '[]')
      : !isLikelyMaintenanceHtml(fetched.body, $);
  const isExpectedEmpty = isFiltered && extraction.items.length === 0 && isEmptyAnswer();
  let ok = isExpectedEmpty || validateItems(tool, extraction.items).valid;
  let repair;
  if (!ok && (blueprint.healPolicy ?? 'auto') === 'auto') {
    const attempts = isJson
      ? [
          () => tryTier1JsonHeal(payload, tool, fetched.url),
          () => tryTier2JsonHeal(payload, tool, fetched.url),
        ]
      : [
          () => tryTier1HtmlHeal($, tool, fetched.url),
          () => tryTier2HtmlHeal($, fetched.body, tool, fetched.url),
        ];
    repair = findRepair(tool, attempts, isFiltered);
  }
  if (repair) {
    keepRepair(toolIndex, repair.tool, params);
    extraction = read(repair.tool);
    ok = true;
  }
  return finish({
    ok,
    sourceMode: isJson ? 'json_api' : 'html',
    itemCount: Array.isArray(extraction.data) ? extraction.data.length : extraction.rawItemCount,
    ...(repair ? { healed: true, healTier: repair.tier, diffs: computeDiffs(tool, repair.tool) } : {}),
    data: extraction.data,
  });
}

function buildZodInputShape(params = []) {
  const shape = {};
  for (const param of params) {
    let field;
    if (param.type === 'number') field = z.number();
    else if (param.type === 'boolean') field = z.boolean();
    else field = z.string();
    if (param.description) field = field.describe(param.description);
    if (!param.required) field = field.optional();
    shape[param.name] = field;
  }
  return shape;
}

function createMcpInstance() {
  const server = new McpServer({
    name: \`web2mcp-\${blueprint.slug}\`,
    version: \`\${blueprint.version || 1}.0.0\`,
  });

  (blueprint.tools || []).forEach((tool, idx) => {
    server.registerTool(
      tool.name,
      {
        description: tool.description || \`Tool \${tool.name} for \${blueprint.name}\`,
        inputSchema: buildZodInputShape(tool.params || []),
      },
      async (rawArgs) => {
        try {
          const result = await executeTool(idx, rawArgs || {});
          return {
            isError: !result.ok,
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          };
        } catch (err) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: JSON.stringify(
                  { ok: false, toolName: tool.name, error: errorMessage(err) },
                  null,
                  2,
                ),
              },
            ],
          };
        }
      },
    );
  });

  server.registerResource(
    'spec',
    \`site://\${blueprint.slug}/spec\`,
    {
      title: \`\${blueprint.name} Blueprint Spec\`,
      description: \`Standalone SiteBlueprint JSON for \${blueprint.slug}\`,
      mimeType: 'application/json',
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: 'application/json',
          text: JSON.stringify(blueprint, null, 2),
        },
      ],
    }),
  );

  return server;
}

function timingSafeTokenMatch(candidate, expected) {
  const a = crypto.createHash('sha256').update(candidate, 'utf8').digest();
  const b = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

function extractBearerToken(req) {
  const auth = req.headers.authorization;
  if (typeof auth === 'string') {
    const m = /^Bearer\\s+(.+)$/i.exec(auth);
    if (m && m[1].trim()) return m[1].trim();
  }
  const apiKey = req.headers['x-api-key'];
  if (typeof apiKey === 'string' && apiKey.trim()) return apiKey.trim();
  return null;
}

function parseCliArgs(argv) {
  const useHttp = argv.includes('--http');
  let port = Number.parseInt(process.env.PORT || '4321', 10);
  const portIdx = argv.indexOf('--port');
  if (portIdx >= 0 && argv[portIdx + 1]) {
    const parsed = Number.parseInt(argv[portIdx + 1], 10);
    if (Number.isFinite(parsed) && parsed > 0) port = parsed;
  }
  let host = process.env.HOST || '127.0.0.1';
  const hostIdx = argv.indexOf('--host');
  if (hostIdx >= 0 && argv[hostIdx + 1]) {
    host = argv[hostIdx + 1];
  }
  return { useHttp, port: Number.isFinite(port) && port > 0 ? port : 4321, host };
}

function warnAboutUnsetHeaders() {
  for (const [name, value] of Object.entries(blueprint.headers || {})) {
    const envName = value.slice(2, -1);
    if (!process.env[envName]) logStderr(\`\${envName} is not set, so the header "\${name}" is left out\`);
  }
}

async function main() {
  warnAboutUnsetHeaders();
  const { useHttp, port, host } = parseCliArgs(process.argv.slice(2));
  if (!useHttp) {
    const server = createMcpInstance();
    const transport = new StdioServerTransport();
    await server.connect(transport);
    logStderr(\`stdio MCP server ready (\${(blueprint.tools || []).length} tools)\`);
    return;
  }

  const app = express();
  app.use(express.json({ limit: '2mb' }));
  const expectedToken = (process.env.WEB2MCP_API_TOKEN || '').trim();

  app.get('/health', (_req, res) => {
    res.json({
      ok: true,
      slug: blueprint.slug,
      name: blueprint.name,
      version: blueprint.version,
      toolCount: (blueprint.tools || []).length,
      allowLocalhost: isLocalhostAllowed(),
    });
  });

  app.all('/mcp', async (req, res) => {
    if (expectedToken) {
      const candidate = extractBearerToken(req);
      if (!candidate || !timingSafeTokenMatch(candidate, expectedToken)) {
        res.status(401).json({ error: 'Unauthorized', authRequired: true });
        return;
      }
    }
    if (req.method === 'DELETE') {
      res.status(200).json({ ok: true, message: 'Stateless MCP endpoint; no session to close.' });
      return;
    }
    if (req.method !== 'POST' && req.method !== 'GET') {
      res.status(405).json({
        jsonrpc: '2.0',
        error: { code: -32000, message: \`Method \${req.method} not allowed.\` },
        id: null,
      });
      return;
    }
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    const server = createMcpInstance();
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      void transport.close().catch(() => undefined);
      void server.close().catch(() => undefined);
    };
    res.on('close', cleanup);
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.method === 'POST' ? req.body : undefined);
    } catch (err) {
      cleanup();
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: { code: -32603, message: errorMessage(err) },
          id: null,
        });
      }
    }
  });

  app.listen(port, host, () => {
    logStderr(\`HTTP MCP server listening on http://\${host}:\${port}/mcp\`);
  });
}

main().catch((err) => {
  logStderr(\`Fatal error: \${err instanceof Error ? err.message : String(err)}\`);
  process.exit(1);
});
`;
}

export function buildPortableExportBundle(
  blueprint: SiteBlueprint,
  options: PortableExportOptions = {},
): PortableExportBundle {
  const includeDocker = options.includeDocker !== false;
  const headers = toEnvPlaceholders(blueprint.headers ?? {});
  const redactedHeaders = Object.keys(headers);
  const envVars = [...new Set(Object.values(headers).map((value) => envVarOf(value)!))];
  const tools = liveTools(blueprint);
  const leftOut = tools.filter((tool) => effectOf(tool) === 'changes');
  const sanitizedBlueprint: SiteBlueprint = {
    ...hideHeaders(blueprint, {
      ...blueprint,
      tools: tools.filter((tool) => !leftOut.includes(tool)),
      tree: undefined,
      published: undefined,
      scripts: undefined,
      removedTools: undefined,
      capturedApis: shareableApis(blueprint.capturedApis)?.filter((api) => !findApiTool({ tools: leftOut }, api)),
    }),
    headers,
  };
  const exportedAt = new Date().toISOString();

  const files: ExportedFile[] = [
    {
      path: 'blueprint.json',
      content: `${JSON.stringify(sanitizedBlueprint, null, 2)}\n`,
    },
    {
      path: 'package.json',
      content: buildExportPackageJson(sanitizedBlueprint),
    },
    {
      path: 'server.mjs',
      content: buildStandaloneServerMjs(),
    },
  ];

  if (includeDocker) {
    files.push({
      path: 'Dockerfile',
      content: buildDockerfile(),
    });
  }

  files.push(
    {
      path: '.env.example',
      content: buildEnvExample(envVars),
    },
    {
      path: 'README.md',
      content: buildExportReadme(sanitizedBlueprint, envVars, includeDocker, leftOut),
    },
  );

  return {
    slug: sanitizedBlueprint.slug,
    siteName: sanitizedBlueprint.name,
    exportedAt,
    files,
    redactedHeaders,
    envVars,
  };
}

export async function writePortableExportToDir(
  blueprint: SiteBlueprint,
  outDir: string,
  options: PortableExportOptions = {},
): Promise<PortableExportBundle> {
  const bundle = buildPortableExportBundle(blueprint, options);
  const resolvedOutDir = path.resolve(outDir);
  await fsp.mkdir(resolvedOutDir, { recursive: true });
  const prefix = `${resolvedOutDir}${path.sep}`;

  for (const file of bundle.files) {
    const targetPath = path.resolve(resolvedOutDir, file.path);
    if (!targetPath.startsWith(prefix)) {
      throw new Error(`Exported file path escapes output directory: ${file.path}`);
    }
    await fsp.mkdir(path.dirname(targetPath), { recursive: true });
    await fsp.writeFile(targetPath, file.content, 'utf8');
  }

  return bundle;
}
