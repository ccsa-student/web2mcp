import fsp from 'node:fs/promises';
import path from 'node:path';
import { liveTools } from '../../shared/siteTree.js';
import type { ExportedFile, PortableExportBundle, SiteBlueprint, ToolSpec } from '../../shared/types.js';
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
const DATE_RE =
  /^(?:\\d{4}-\\d{2}-\\d{2}(?:[T\\s]\\d{2}:\\d{2}(?::\\d{2})?(?:\\.\\d+)?(?:Z|[+-]\\d{2}:?\\d{2})?)?|\\d{1,2}[/-]\\d{1,2}[/-]\\d{2,4}|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\\.?\\s+\\d{1,2},?\\s+\\d{2,4}|\\d{1,2}\\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\\.?\\s+\\d{2,4})$/i;
const NUMBER_RE = /^[+-]?\\d{1,3}(?:,\\d{3})*(?:\\.\\d+)?(?:\\s*\\/\\s*\\d+(?:\\.\\d+)?)?%?$/;
const BOOLEAN_RE = /^(?:true|false|yes|no)$/i;
const PLAIN_NUMBER_RE = /^[+-]?\\d+(?:\\.\\d+)?$/;

const MAINTENANCE_PATTERNS = [
  /\\bunder\\s+maintenance\\b/i,
  /\\bscheduled\\s+maintenance\\b/i,
  /\\btemporarily\\s+unavailable\\b/i,
  /\\bservice\\s+unavailable\\b/i,
  /\\bwe(?:'ll|\\s+will)\\s+be\\s+right\\s+back\\b/i,
  /\\bsite\\s+is\\s+down\\b/i,
  /\\b503\\s+service\\b/i,
];

const UTILITY_CLASS_PATTERNS = [
  /^(p|px|py|pt|pb|pl|pr|m|mx|my|mt|mb|ml|mr)(?:-|$)/,
  /^(w|h|min-w|max-w|min-h|max-h)-/,
  /^(flex|grid|block|inline|inline-block|inline-flex|hidden|relative|absolute|fixed|sticky|clearfix|float|position|align|truncate|cursor|pointer|select|hover|focus|none|btn|button|muted|active|selected|primary|secondary|default|small|large|bold|normal|light|dark|left|right|center|top|bottom|width|height|margin|padding|border|rounded|shadow|overflow|box|wrap|wrapper|inner|outer|row|col|view|strong)$/,
  /^(items|justify|content|self|gap|space|color|float|position|align|text|font|leading|tracking|bg|border|rounded|shadow|opacity|z|overflow|cursor|select|flex|grid|outline|ring)-/,
  /^(sm|md|lg|xl|2xl|hover|focus|active|dark):/,
];

const HASHED_CLASS_PATTERNS = [
  /^sc-[a-zA-Z0-9]{5,}$/,
  /^css-[a-z0-9]{5,}$/,
  /^jsx-[0-9]{5,}$/,
  /^_[a-zA-Z0-9]{6,}$/,
  /^[a-zA-Z]{1,3}[0-9a-f]{5,}$/,
];

const DOUBLE_UNDERSCORE_HASH_RE = /^([a-zA-Z][a-zA-Z0-9_-]{1,50})__([a-zA-Z0-9]{4,14})$/;
const HASHED_SUFFIX_RE = /^([a-zA-Z][a-zA-Z0-9-]{1,40})_([a-zA-Z0-9]{4,14})$/;
const SKIP_LANDMARKS = new Set(['nav', 'header', 'footer', 'aside', 'script', 'style', 'noscript']);

const SYNONYM_GROUPS = [
  ['title', 'name', 'heading', 'headline', 'role', 'position', 'product', 'item', 'label'],
  ['price', 'cost', 'amount', 'amt', 'fee', 'rate', 'salary', 'compensation', 'pay'],
  ['description', 'desc', 'summary', 'copy', 'excerpt', 'snippet', 'details', 'bio'],
  ['category', 'cat', 'dept', 'department', 'tag', 'badge', 'genre', 'type', 'team'],
  ['rating', 'score', 'stars', 'rank', 'review'],
  ['stock', 'availability', 'status', 'inventory'],
  ['company', 'employer', 'org', 'organization', 'brand', 'vendor', 'author'],
  ['location', 'city', 'region', 'place', 'office', 'remote'],
  ['url', 'link', 'href', 'anchor', 'permalink'],
  ['image', 'img', 'thumb', 'thumbnail', 'photo', 'media', 'avatar', 'picture'],
  ['date', 'time', 'posted', 'published', 'updated', 'created'],
];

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

function normalizeDate(text) {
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
    } else if (selector.startsWith('+ ')) {
      $matches = $scope.next(selector.slice(2).trim());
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
    const cleaned = val.replace(/\\s+/g, ' ').trim();
    if (cleaned) results.push(cleaned);
  }
  return results;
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

function extractFieldFromScope($scope, field, structured, baseUrl) {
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
  for (const item of items) {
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
    let $containers;
    try {
      $containers = $(tool.containerSelector);
    } catch {
      $containers = $([]);
    }
    $containers.each((_, el) => {
      const $item = $(el);
      const record = {};
      let hasAny = false;
      const isAbove = (field) => field.selector.startsWith('^ ');
      const hasOnlyAbove = (tool.fields || []).every(isAbove);
      for (const field of tool.fields || []) {
        const val = extractFieldFromScope($item, field, structured, baseUrl);
        if (val !== undefined && val !== '') {
          record[field.name] = val;
          hasAny ||= hasOnlyAbove || !isAbove(field);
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

function validateItems(tool, items, isJson) {
  if (tool.kind === 'structured') {
    return { valid: items.length > 0, requiredCoverage: items.length > 0 ? 1 : 0, typeAccuracy: 1 };
  }
  const minItems = tool.kind === 'detail' ? 1 : (tool.minItems ?? 1);
  if (items.length < minItems) {
    return { valid: false, requiredCoverage: 0, typeAccuracy: 0 };
  }
  const reqFields = (tool.fields || []).filter((f) => f.required);
  const checkedFields = reqFields.length > 0 ? reqFields : (tool.fields || []);
  let reqHits = 0;
  const reqTotal = checkedFields.length * items.length;
  for (const field of checkedFields) {
    let fieldHits = 0;
    for (const item of items) {
      const val = item[field.name];
      if (val !== undefined && val !== null && String(val).trim().length > 0) {
        fieldHits++;
        reqHits++;
      }
    }
    if (fieldHits === 0) {
      return { valid: false, requiredCoverage: reqTotal > 0 ? reqHits / reqTotal : 0, typeAccuracy: 0 };
    }
  }
  const requiredCoverage = reqTotal > 0 ? reqHits / reqTotal : 1;
  let typedChecks = 0;
  let typedPasses = 0;
  for (const field of tool.fields || []) {
    for (const item of items) {
      const val = item[field.name];
      if (val === undefined || val === null) continue;
      const strVal = Array.isArray(val) ? val.map(String).join(' ') : String(val).trim();
      if (!strVal) continue;
      typedChecks++;
      const ok =
        matchesValueType(strVal, field.valueType) ||
        (field.valueType === 'number' && PLAIN_NUMBER_RE.test(strVal)) ||
        (isJson && field.valueType === 'price' && PLAIN_NUMBER_RE.test(strVal));
      if (ok) typedPasses++;
    }
  }
  const typeAccuracy = typedChecks > 0 ? typedPasses / typedChecks : 1;
  return {
    valid: requiredCoverage >= 0.7 && typeAccuracy >= 0.7,
    requiredCoverage,
    typeAccuracy,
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

function isHashedClass(cls) {
  const trimmed = (cls || '').trim();
  if (!trimmed) return false;
  if (HASHED_CLASS_PATTERNS.some((re) => re.test(trimmed))) return true;
  const dbl = DOUBLE_UNDERSCORE_HASH_RE.exec(trimmed);
  if (dbl && looksLikeRandomHash(dbl[2])) return true;
  const suf = HASHED_SUFFIX_RE.exec(trimmed);
  if (suf && looksLikeRandomHash(suf[2])) return true;
  const dash = /^([a-zA-Z][a-zA-Z0-9-]{2,40})-([a-zA-Z0-9]{5,12})$/.exec(trimmed);
  if (dash && looksLikeRandomHash(dash[2])) return true;
  return false;
}

function isUtilityClass(cls) {
  return UTILITY_CLASS_PATTERNS.some((re) => re.test((cls || '').trim()));
}

function stripHashedSuffix(cls) {
  const trimmed = (cls || '').trim();
  if (!trimmed) return null;
  if (HASHED_CLASS_PATTERNS.some((re) => re.test(trimmed))) return null;
  const dbl = DOUBLE_UNDERSCORE_HASH_RE.exec(trimmed);
  if (dbl && looksLikeRandomHash(dbl[2])) return dbl[1];
  const suf = HASHED_SUFFIX_RE.exec(trimmed);
  if (suf && looksLikeRandomHash(suf[2])) return suf[1];
  const dash = /^([a-zA-Z][a-zA-Z0-9-]{2,40})-([a-zA-Z0-9]{5,12})$/.exec(trimmed);
  if (dash && looksLikeRandomHash(dash[2])) return dash[1];
  return trimmed;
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

function expandSynonyms(tokens) {
  const out = new Set(tokens);
  for (const tok of tokens) {
    for (const group of SYNONYM_GROUPS) {
      if (group.includes(tok)) {
        for (const syn of group) out.add(syn);
      }
    }
  }
  return Array.from(out);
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

function extractElTokens($, el) {
  const tokens = new Set();
  const add = (val) => {
    for (const tok of splitTokens(val)) tokens.add(tok);
  };
  const tag = getElTag(el);
  if (tag && !['div', 'span', 'p'].includes(tag)) tokens.add(tag);
  for (const cls of getElClasses(el)) {
    if (isUtilityClass(cls)) continue;
    const clean = stripHashedSuffix(cls);
    if (clean) add(clean);
  }
  const attrs = el.attribs || {};
  add(attrs.id);
  add(attrs.itemprop);
  add(attrs['aria-label']);
  add(attrs.role);
  add(attrs.title);
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith('data-')) {
      add(k.slice(5));
      if (v && v.length <= 50) add(v);
    }
  }
  if (tag === 'td') {
    const colIdx = $(el).index();
    const $table = $(el).closest('table');
    if ($table.length > 0 && colIdx >= 0) {
      const $th = $table.find('thead th').eq(colIdx);
      if ($th.length > 0) add($th.text());
    }
  }
  return Array.from(tokens);
}

function buildElementSelector($, el, rootEl) {
  const tag = getElTag(el) || '*';
  const attrs = el.attribs || {};
  const candidates = [];
  if (attrs['data-testid']) candidates.push(\`[data-testid="\${attrs['data-testid']}"]\`);
  if (attrs.itemprop) candidates.push(\`[itemprop="\${attrs.itemprop}"]\`);
  if (attrs['data-field']) candidates.push(\`[data-field="\${attrs['data-field']}"]\`);
  if (attrs['aria-label']) candidates.push(\`\${tag}[aria-label="\${attrs['aria-label']}"]\`);

  for (const cls of getElClasses(el)) {
    if (isUtilityClass(cls)) continue;
    if (!isHashedClass(cls)) {
      candidates.push(\`\${tag}.\${cssEscape(cls)}\`);
      candidates.push(\`.\${cssEscape(cls)}\`);
    } else {
      const prefix = stripHashedSuffix(cls);
      if (prefix && prefix.length >= 3) {
        candidates.push(\`\${tag}[class*="\${prefix}"]\`);
        candidates.push(\`[class*="\${prefix}"]\`);
      }
    }
  }
  if (tag === 'td') {
    const idx = $(el).index() + 1;
    if (idx > 0) candidates.push(\`td:nth-child(\${idx})\`);
  }
  if (['h1', 'h2', 'h3', 'h4', 'time', 'img', 'a', 'p'].includes(tag)) {
    candidates.push(tag);
  }
  for (const cand of candidates) {
    try {
      const nodes = (rootEl ? $(rootEl).find(cand) : $(cand)).toArray();
      if (nodes.includes(el) && nodes.length === 1) return cand;
    } catch {
      void 0;
    }
  }
  for (const cand of candidates) {
    try {
      const nodes = (rootEl ? $(rootEl).find(cand) : $(cand)).toArray();
      if (nodes.includes(el) && nodes.length > 0) return cand;
    } catch {
      void 0;
    }
  }
  return tag;
}

function tryTier1HtmlHeal($, tool, baseUrl) {
  const containerCands = Array.from(
    new Set([tool.containerSelector, ...(tool.containerFallbackSelectors || [])].filter(Boolean)),
  );
  const containersToTry = containerCands.length > 0 ? containerCands : [undefined];
  for (const containerSel of containersToTry) {
    const candidateTool = JSON.parse(JSON.stringify(tool));
    if (containerSel) candidateTool.containerSelector = containerSel;
    for (const field of candidateTool.fields || []) {
      const sels = Array.from(new Set([field.selector, ...(field.fallbackSelectors || [])].filter(Boolean)));
      for (const sel of sels) {
        const probe = { ...candidateTool, fields: [{ ...field, selector: sel }] };
        const ext = extractHtmlToolData($, probe, baseUrl, {});
        if (ext.items.length > 0 && ext.items.some((it) => it[field.name] !== undefined)) {
          field.selector = sel;
          break;
        }
      }
    }
    const ext = extractHtmlToolData($, candidateTool, baseUrl, {});
    const val = validateItems(candidateTool, ext.items, false);
    if (val.valid) {
      return { healed: true, tier: 1, updatedTool: candidateTool };
    }
  }
  return { healed: false };
}

function collectContainerGroups($) {
  const groups = [];
  const seen = new Set();
  const isSkipped = (el) => {
    let curr = el;
    while (curr) {
      if (curr.type === 'tag' && SKIP_LANDMARKS.has(getElTag(curr))) return true;
      curr = curr.parent;
    }
    return false;
  };
  const register = (elements) => {
    if (elements.length < 2) return;
    const first = elements[0];
    const tag = getElTag(first);
    let selector = '';
    const classes = getElClasses(first).filter((c) => !isUtilityClass(c));
    for (const cls of classes) {
      if (!isHashedClass(cls) && elements.every((el) => getElClasses(el).includes(cls))) {
        selector = \`\${tag}.\${cssEscape(cls)}\`;
        break;
      }
      const prefix = stripHashedSuffix(cls);
      if (
        prefix &&
        prefix.length >= 3 &&
        prefix !== cls &&
        elements.every((el) => getElClasses(el).some((c) => stripHashedSuffix(c) === prefix))
      ) {
        selector = \`\${tag}[class*="\${prefix}"]\`;
        break;
      }
    }
    if (!selector && tag === 'tr') selector = 'table tbody tr';
    if (!selector) {
      const parent = first.parent;
      if (parent && parent.type === 'tag') {
        selector = \`\${buildElementSelector($, parent)} > \${tag}\`;
      } else {
        selector = tag;
      }
    }
    if (!selector || seen.has(selector)) return;
    seen.add(selector);
    groups.push({ selector, elements });
  };

  $('table').each((_, tableEl) => {
    if (isSkipped(tableEl)) return;
    const rows = $(tableEl).find('tbody > tr').toArray();
    const dataRows = rows.filter((tr) => $(tr).children('td').length >= 2);
    if (dataRows.length >= 2) register(dataRows);
  });

  $('body, main, section, div, ul, ol').each((_, parentEl) => {
    if (isSkipped(parentEl)) return;
    const children = $(parentEl)
      .children()
      .toArray()
      .filter((c) => c.type === 'tag' && ['article', 'li', 'div', 'section'].includes(getElTag(c)));
    if (children.length < 2) return;
    const buckets = new Map();
    for (const child of children) {
      if ($(child).text().replace(/\\s+/g, ' ').trim().length < 8) continue;
      const tag = getElTag(child);
      const sig = getElClasses(child)
        .filter((c) => !isUtilityClass(c))
        .map((c) => stripHashedSuffix(c) || '')
        .filter(Boolean)
        .sort()
        .slice(0, 2)
        .join('.');
      const key = \`\${tag}|\${sig}\`;
      const list = buckets.get(key) || [];
      list.push(child);
      buckets.set(key, list);
    }
    for (const elems of buckets.values()) {
      if (elems.length >= 2) register(elems);
    }
  });
  return groups;
}

function tryTier2HtmlHeal($, html, tool, baseUrl) {
  if (isLikelyMaintenanceHtml(html, $) || tool.kind === 'structured') {
    return { healed: false };
  }
  const groups =
    tool.kind === 'detail'
      ? [{ selector: tool.containerSelector || 'main', elements: [$('main').first()[0] || $('article').first()[0] || $('body')[0]].filter(Boolean) }]
      : collectContainerGroups($);

  let best = null;
  for (const group of groups.slice(0, 12)) {
    const firstScope = group.elements[0];
    if (!firstScope) continue;
    const isCollection = tool.kind !== 'detail';
    const descendants = $(firstScope)
      .find('h1, h2, h3, h4, h5, h6, a[href], img[src], time, td, dd, p, span, strong, em, small, div')
      .toArray();

    const pool = [];
    const seenKeys = new Set();
    const evalEl = (el, attribute) => {
      const sel = buildElementSelector($, el, isCollection ? firstScope : undefined);
      const key = \`\${sel}|\${attribute || 'text'}\`;
      if (!sel || seenKeys.has(key)) return;
      seenKeys.add(key);
      const values = [];
      let hits = 0;
      for (const scope of group.elements) {
        try {
          const $m = isCollection ? $(scope).find(sel).first() : $(sel).first();
          if ($m.length > 0) {
            const raw = attribute ? $m.attr(attribute) || '' : $m.text();
            const cleaned = raw.replace(/\\s+/g, ' ').trim();
            if (cleaned) {
              hits++;
              values.push(cleaned);
            }
          }
        } catch {
          void 0;
        }
      }
      if (values.length === 0) return;
      pool.push({
        selector: sel,
        attribute,
        el,
        values,
        coverage: hits / group.elements.length,
        tokens: extractElTokens($, el),
        tag: getElTag(el),
        valueSig: \`\${attribute || 'text'}::\${values.slice(0, 3).join('||')}\`,
      });
    };

    for (const el of descendants) {
      const tag = getElTag(el);
      const blockKids = $(el)
        .children()
        .toArray()
        .filter((c) => c.type === 'tag' && !['strong', 'em', 'b', 'i', 'small', 'mark', 'br'].includes(getElTag(c)));
      const isLeaf = ['img', 'time', 'a', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'td', 'dd'].includes(tag) || blockKids.length === 0;
      if (!isLeaf) continue;
      if (tag === 'img') {
        if (el.attribs?.src) evalEl(el, 'src');
        continue;
      }
      if (tag === 'a') {
        if (el.attribs?.href && !el.attribs.href.startsWith('#')) evalEl(el, 'href');
        evalEl(el, undefined);
        continue;
      }
      if (tag === 'time' && el.attribs?.datetime) evalEl(el, 'datetime');
      evalEl(el, undefined);
    }

    const pairs = [];
    for (let fIdx = 0; fIdx < (tool.fields || []).length; fIdx++) {
      const field = tool.fields[fIdx];
      const fp = field.fingerprint || {};
      const fpTokens = expandSynonyms([
        ...(fp.semanticTokens || []),
        ...splitTokens(field.name),
        ...splitTokens(field.selector),
      ]);
      for (let cIdx = 0; cIdx < pool.length; cIdx++) {
        const cand = pool[cIdx];
        if (field.valueType === 'url' && cand.attribute !== 'href') continue;
        if (field.valueType === 'image' && cand.attribute !== 'src') continue;
        if (field.valueType !== 'url' && field.valueType !== 'image' && (cand.attribute === 'href' || cand.attribute === 'src')) {
          continue;
        }
        const typeHits = cand.values.filter((v) => matchesValueType(v, field.valueType)).length;
        const typeRatio = typeHits / cand.values.length;
        if (field.valueType !== 'text' && typeRatio < 0.6) continue;
        const candTokens = expandSynonyms(cand.tokens);
        const tokenSim = jaccard(candTokens, fpTokens);
        const tagScore = (fp.preferredTags || []).includes(cand.tag) ? 1 : 0.4;
        const sampleSet = new Set((fp.sampleValues || []).map((s) => s.toLowerCase()));
        const sampleHits = cand.values.filter((v) => sampleSet.has(v.toLowerCase())).length;
        const sampleScore = sampleSet.size > 0 ? sampleHits / cand.values.length : 0;
        const score = (typeRatio * 0.35 + tokenSim * 0.35 + tagScore * 0.15 + sampleScore * 0.15) * (0.7 + 0.3 * cand.coverage);
        if (score >= 0.32) {
          pairs.push({ fIdx, cIdx, score });
        }
      }
    }

    pairs.sort((a, b) => b.score - a.score);
    const assigned = new Map();
    const usedCand = new Set();
    const usedValueSigs = new Set();
    for (const pair of pairs) {
      const cand = pool[pair.cIdx];
      if (assigned.has(pair.fIdx) || usedCand.has(pair.cIdx) || usedValueSigs.has(cand.valueSig)) continue;
      assigned.set(pair.fIdx, cand);
      usedCand.add(pair.cIdx);
      usedValueSigs.add(cand.valueSig);
    }

    const candidateTool = JSON.parse(JSON.stringify(tool));
    if (isCollection) candidateTool.containerSelector = group.selector;
    candidateTool.fields = (candidateTool.fields || []).map((field, idx) => {
      const m = assigned.get(idx);
      if (!m) return field;
      return {
        ...field,
        strategy: m.attribute ? 'attribute' : 'css',
        selector: m.selector,
        ...(m.attribute ? { attribute: m.attribute } : {}),
      };
    });

    const ext = extractHtmlToolData($, candidateTool, baseUrl, {});
    const val = validateItems(candidateTool, ext.items, false);
    if (!val.valid) continue;

    const totalScore = val.requiredCoverage * 0.6 + val.typeAccuracy * 0.4;
    if (!best || totalScore > best.score) {
      best = { score: totalScore, updatedTool: candidateTool };
    }
  }

  return best ? { healed: true, tier: 2, updatedTool: best.updatedTool } : { healed: false };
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

function findObjectArrays(payload, prefix = '', depth = 0, out = []) {
  if (depth > 5 || !payload || typeof payload !== 'object') return out;
  if (Array.isArray(payload)) {
    const objs = payload.filter((x) => x && typeof x === 'object' && !Array.isArray(x));
    if (objs.length > 0) out.push({ path: prefix || '$', items: objs });
    return out;
  }
  for (const [k, v] of Object.entries(payload)) {
    findObjectArrays(v, prefix ? \`\${prefix}.\${k}\` : k, depth + 1, out);
  }
  return out;
}

function tryTier2JsonHeal(jsonPayload, tool, baseUrl) {
  const arrays = findObjectArrays(jsonPayload);
  for (const arr of arrays) {
    const sample = arr.items.slice(0, 20);
    const keySet = new Set();
    for (const item of sample) {
      for (const k of Object.keys(item)) keySet.add(k);
    }
    const keys = Array.from(keySet);
    const candidateTool = JSON.parse(JSON.stringify(tool));
    candidateTool.itemsJsonPath = arr.path;
    const usedKeys = new Set();
    candidateTool.fields = (candidateTool.fields || []).map((field) => {
      const fpTokens = expandSynonyms([
        ...(field.fingerprint?.semanticTokens || []),
        ...splitTokens(field.name),
        ...splitTokens(field.jsonPath || field.selector),
      ]);
      let bestKey = null;
      let bestScore = 0;
      for (const k of keys) {
        if (usedKeys.has(k)) continue;
        const vals = sample.map((it) => it[k]).filter((v) => v !== undefined && v !== null).map(String);
        if (vals.length === 0) continue;
        const typeHits = vals.filter(
          (v) => matchesValueType(v, field.valueType) || ((field.valueType === 'number' || field.valueType === 'price') && PLAIN_NUMBER_RE.test(v)),
        ).length;
        const typeRatio = typeHits / vals.length;
        if (field.valueType !== 'text' && typeRatio < 0.6) continue;
        const tokenSim = jaccard(expandSynonyms(splitTokens(k)), fpTokens);
        const score = typeRatio * 0.4 + tokenSim * 0.6;
        if (score > bestScore) {
          bestScore = score;
          bestKey = k;
        }
      }
      if (bestKey && bestScore >= 0.35) {
        usedKeys.add(bestKey);
        return { ...field, jsonPath: bestKey, selector: bestKey };
      }
      return field;
    });
    const ext = extractJsonToolData(jsonPayload, candidateTool, baseUrl, {});
    const val = validateItems(candidateTool, ext.items, true);
    if (val.valid) {
      return { healed: true, tier: 2, updatedTool: candidateTool };
    }
  }
  return { healed: false };
}

function computeDiffs(before, after) {
  const diffs = [];
  if ((before.containerSelector || '') !== (after.containerSelector || '')) {
    diffs.push({ target: 'container', before: before.containerSelector || '', after: after.containerSelector || '' });
  }
  if ((before.itemsJsonPath || '') !== (after.itemsJsonPath || '')) {
    diffs.push({ target: 'container', before: before.itemsJsonPath || '', after: after.itemsJsonPath || '' });
  }
  for (let i = 0; i < (after.fields || []).length; i++) {
    const b = (before.fields || [])[i];
    const a = (after.fields || [])[i];
    if (!b || !a) continue;
    const bSel = b.jsonPath || b.selector;
    const aSel = a.jsonPath || a.selector;
    if (bSel !== aSel) {
      diffs.push({ target: 'field', fieldName: a.name, before: bSel, after: aSel });
    }
  }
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

async function executeTool(toolIndex, params = {}) {
  const startedAt = Date.now();
  const tool = blueprint.tools[toolIndex];
  if (isIncomplete(tool)) {
    throw new Error(
      'The address, request body or a default value of this tool contained a saved header value, which was left out of the export. Put it back in blueprint.json in place of ${HIDDEN}.',
    );
  }
  const targetUrl = buildToolRequestUrl(tool, params);

  if (tool.sourceMode === 'json_api') {
    const method = tool.method === 'POST' || tool.isGraphql ? 'POST' : 'GET';
    const built = method === 'POST' ? buildToolRequestBody(tool, params) : {};
    const fetched = await safeFetch(targetUrl, {
      method,
      body: built.body,
      accept: 'application/json',
      headers: built.contentType ? { 'content-type': built.contentType } : {},
    });
    if (!fetched.ok) {
      return {
        ok: false,
        toolName: tool.name,
        url: fetched.url,
        statusCode: fetched.statusCode,
        healed: false,
        error: \`HTTP \${fetched.statusCode}\`,
        durationMs: Date.now() - startedAt,
      };
    }
    const payload = parseJsonBody(fetched.body);
    let extraction = extractJsonToolData(payload, tool, fetched.url, params);
    let validation = validateItems(tool, extraction.items, true);
    let healed = false;
    let healTier;
    let diffs = [];
    if (!validation.valid && tool.kind !== 'detail') {
      const recovered = tryTier2JsonHeal(payload, tool, fetched.url);
      if (recovered.healed && recovered.updatedTool) {
        diffs = computeDiffs(tool, recovered.updatedTool);
        keepRepair(toolIndex, recovered.updatedTool, params);
        extraction = extractJsonToolData(payload, recovered.updatedTool, fetched.url, params);
        validation = validateItems(recovered.updatedTool, extraction.items, true);
        healed = true;
        healTier = recovered.tier;
      }
    }
    return {
      ok: validation.valid,
      toolName: tool.name,
      url: fetched.url,
      statusCode: fetched.statusCode,
      sourceMode: 'json_api',
      itemCount: Array.isArray(extraction.data) ? extraction.data.length : extraction.rawItemCount,
      healed,
      ...(healTier ? { healTier, diffs } : {}),
      data: extraction.data,
      durationMs: Date.now() - startedAt,
    };
  }

  const fetched = await safeFetch(targetUrl);
  if (!fetched.ok) {
    return {
      ok: false,
      toolName: tool.name,
      url: fetched.url,
      statusCode: fetched.statusCode,
      healed: false,
      error: \`HTTP \${fetched.statusCode}\`,
      durationMs: Date.now() - startedAt,
    };
  }

  const $ = cheerio.load(fetched.body);
  let extraction = extractHtmlToolData($, tool, fetched.url, params);
  let validation = validateItems(tool, extraction.items, false);
  let healed = false;
  let healTier;
  let diffs = [];

  if (!validation.valid) {
    const tier1 = tryTier1HtmlHeal($, tool, fetched.url);
    if (tier1.healed && tier1.updatedTool) {
      diffs = computeDiffs(tool, tier1.updatedTool);
      keepRepair(toolIndex, tier1.updatedTool, params);
      extraction = extractHtmlToolData($, tier1.updatedTool, fetched.url, params);
      validation = validateItems(tier1.updatedTool, extraction.items, false);
      healed = true;
      healTier = 1;
    } else {
      const tier2 = tryTier2HtmlHeal($, fetched.body, tool, fetched.url);
      if (tier2.healed && tier2.updatedTool) {
        diffs = computeDiffs(tool, tier2.updatedTool);
        keepRepair(toolIndex, tier2.updatedTool, params);
        extraction = extractHtmlToolData($, tier2.updatedTool, fetched.url, params);
        validation = validateItems(tier2.updatedTool, extraction.items, false);
        healed = true;
        healTier = 2;
      }
    }
  }

  return {
    ok: validation.valid,
    toolName: tool.name,
    url: fetched.url,
    statusCode: fetched.statusCode,
    sourceMode: 'html',
    itemCount: Array.isArray(extraction.data) ? extraction.data.length : extraction.rawItemCount,
    healed,
    ...(healTier ? { healTier, diffs } : {}),
    data: extraction.data,
    durationMs: Date.now() - startedAt,
  };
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
  const sanitizedBlueprint: SiteBlueprint = {
    ...hideHeaders(blueprint, {
      ...blueprint,
      tools: liveTools(blueprint),
      tree: undefined,
      published: undefined,
      scripts: undefined,
      capturedApis: shareableApis(blueprint.capturedApis),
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
      content: buildExportReadme(sanitizedBlueprint, envVars, includeDocker),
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
