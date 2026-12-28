import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PublicAppSettings, ToolSpec } from '../src/shared/types.js';
import { createApp, type Web2McpApp } from '../src/server/app.js';
import { discoverSite } from '../src/server/discovery/discoverSite.js';
import { closeHeadlessBrowser } from '../src/server/discovery/fetcher.js';
import { runTier3JsonLlmHealer } from '../src/server/healing/jsonHealer.js';
import {
  callLlmProvider,
  OPENROUTER_REFERER,
  OPENROUTER_TITLE,
} from '../src/server/healing/tier3LlmHealer.js';
import { assertSafeBindConfig } from '../src/server/middleware/security.js';
import { createBlueprintStore } from '../src/server/store/blueprintStore.js';

interface RawHttpResult {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function sendRawHttp(options: {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<RawHttpResult> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: options.port,
        method: options.method ?? 'GET',
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body) {
      req.write(options.body);
    }
    req.end();
  });
}

describe('V2 Localhost Security (CORS, Host Guard, Bearer Token) & First-Class OpenRouter', () => {
  let tmpDir: string;
  let openApp: Web2McpApp;
  let openServer: http.Server;
  let openPort = 0;
  let openBaseUrl = '';

  let authTmpDir: string;
  let authApp: Web2McpApp;
  let authServer: http.Server;
  let authPort = 0;
  let authBaseUrl = '';
  const secretToken = 'v2-test-bearer-secret-94821';

  beforeAll(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'web2mcp-sec-open-'));
    openApp = createApp({
      store: createBlueprintStore(tmpDir),
      allowLocalhost: true,
      startWatchdog: false,
      apiToken: '',
    });
    openServer = http.createServer(openApp.app);
    await new Promise<void>((resolve) => {
      openServer.listen(0, '127.0.0.1', () => {
        const addr = openServer.address();
        if (addr && typeof addr === 'object') {
          openPort = addr.port;
          openBaseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });

    authTmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'web2mcp-sec-auth-'));
    authApp = createApp({
      store: createBlueprintStore(authTmpDir),
      allowLocalhost: true,
      startWatchdog: false,
      apiToken: secretToken,
    });
    authServer = http.createServer(authApp.app);
    await new Promise<void>((resolve) => {
      authServer.listen(0, '127.0.0.1', () => {
        const addr = authServer.address();
        if (addr && typeof addr === 'object') {
          authPort = addr.port;
          authBaseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });
  });

  afterAll(async () => {
    await openApp.close();
    await authApp.close();
    await closeHeadlessBrowser();
    await new Promise<void>((resolve) => openServer.close(() => resolve()));
    await new Promise<void>((resolve) => authServer.close(() => resolve()));
    await fsp.rm(tmpDir, { recursive: true, force: true });
    await fsp.rm(authTmpDir, { recursive: true, force: true });
  });

  it('enforces strict localhost CORS, blocks cross-origin evil.example, and rejects DNS-rebinding Host headers with 403', async () => {
    const allowed1 = await fetch(`${openBaseUrl}/api/sites`, {
      headers: { Origin: 'http://127.0.0.1:4321' },
    });
    expect(allowed1.status).toBe(200);
    expect(allowed1.headers.get('access-control-allow-origin')).toBe('http://127.0.0.1:4321');
    expect(allowed1.headers.get('vary')).toContain('Origin');

    const allowed2 = await fetch(`${openBaseUrl}/api/sites`, {
      headers: { Origin: 'http://localhost:5173' },
    });
    expect(allowed2.status).toBe(200);
    expect(allowed2.headers.get('access-control-allow-origin')).toBe('http://localhost:5173');

    const preflightAllowed = await fetch(`${openBaseUrl}/api/sites`, {
      method: 'OPTIONS',
      headers: { Origin: 'http://localhost:5173' },
    });
    expect(preflightAllowed.status).toBe(204);
    expect(preflightAllowed.headers.get('access-control-allow-origin')).toBe('http://localhost:5173');

    const blockedApi = await fetch(`${openBaseUrl}/api/sites`, {
      headers: { Origin: 'https://evil.example' },
    });
    expect(blockedApi.status).toBe(403);
    expect(blockedApi.headers.get('access-control-allow-origin')).toBeNull();

    const blockedPreflight = await fetch(`${openBaseUrl}/api/sites`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example' },
    });
    expect(blockedPreflight.status).toBe(403);
    expect(blockedPreflight.headers.get('access-control-allow-origin')).toBeNull();

    const blockedMcp = await fetch(`${openBaseUrl}/mcp/any-site`, {
      method: 'POST',
      headers: {
        Origin: 'https://evil.example',
        'content-type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    expect(blockedMcp.status).toBe(403);
    expect(blockedMcp.headers.get('access-control-allow-origin')).toBeNull();

    const rebindApi = await sendRawHttp({
      port: openPort,
      path: '/api/sites',
      headers: { host: 'evil.example' },
    });
    expect(rebindApi.statusCode).toBe(403);
    expect(JSON.parse(rebindApi.body)).toEqual({ error: 'Forbidden Host header' });

    const rebindHealth = await sendRawHttp({
      port: openPort,
      path: '/health',
      headers: { host: 'evil.example:4321' },
    });
    expect(rebindHealth.statusCode).toBe(403);

    const rebindMcp = await sendRawHttp({
      port: openPort,
      method: 'POST',
      path: '/mcp/any-site',
      headers: { host: 'evil.example', 'content-type': 'application/json' },
      body: '{}',
    });
    expect(rebindMcp.statusCode).toBe(403);

    expect(() => assertSafeBindConfig('127.0.0.1', {})).not.toThrow();
    expect(() => assertSafeBindConfig('localhost', {})).not.toThrow();
    expect(() => assertSafeBindConfig('0.0.0.0', {})).toThrow(/Refusing to bind/);
    expect(() =>
      assertSafeBindConfig('0.0.0.0', { WEB2MCP_API_TOKEN: 'configured-token' }),
    ).not.toThrow();
    expect(() =>
      assertSafeBindConfig('0.0.0.0', { WEB2MCP_ALLOW_UNAUTHENTICATED_REMOTE: 'true' }),
    ).not.toThrow();
  });

  it('protects /api/* and /mcp/* with apiToken while keeping /health and /lab/* open and redacting /mcp-config', async () => {
    const healthRes = await fetch(`${authBaseUrl}/health`);
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as {
      ok: boolean;
      authRequired: boolean;
      security: { authRequired: boolean; corsPolicy: string; hostGuardEnabled: boolean };
    };
    expect(healthJson.ok).toBe(true);
    expect(healthJson.authRequired).toBe(true);
    expect(healthJson.security).toEqual({
      authRequired: true,
      corsPolicy: 'loopback',
      hostGuardEnabled: true,
    });

    const labRes = await fetch(`${authBaseUrl}/lab/shop`);
    expect(labRes.status).toBe(200);

    const unauthApi = await fetch(`${authBaseUrl}/api/sites`);
    expect(unauthApi.status).toBe(401);
    expect(await unauthApi.json()).toEqual({ error: 'Unauthorized', authRequired: true });

    const wrongBearer = await fetch(`${authBaseUrl}/api/sites`, {
      headers: { Authorization: 'Bearer wrong-token' },
    });
    expect(wrongBearer.status).toBe(401);

    const unauthMcp = await fetch(`${authBaseUrl}/mcp/auth-shop`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(unauthMcp.status).toBe(401);
    expect(await unauthMcp.json()).toEqual({ error: 'Unauthorized', authRequired: true });

    const bearerOk = await fetch(`${authBaseUrl}/api/sites`, {
      headers: { Authorization: `Bearer ${secretToken}` },
    });
    expect(bearerOk.status).toBe(200);

    const apiKeyOk = await fetch(`${authBaseUrl}/api/runtime/status`, {
      headers: { 'X-API-Key': secretToken },
    });
    expect(apiKeyOk.status).toBe(200);
    const runtimeJson = (await apiKeyOk.json()) as {
      security: { authRequired: boolean; corsPolicy: string; hostGuardEnabled: boolean };
    };
    expect(runtimeJson.security.authRequired).toBe(true);

    const bp = await discoverSite({
      url: `${authBaseUrl}/lab/shop`,
      name: 'Auth Shop',
      slug: 'auth-shop',
      allowLocalhost: true,
    });
    await authApp.store.saveSite(bp);

    const mcpConfigRes = await fetch(`${authBaseUrl}/api/sites/auth-shop/mcp-config`, {
      headers: { Authorization: `Bearer ${secretToken}` },
    });
    expect(mcpConfigRes.status).toBe(200);
    const rawConfigText = await mcpConfigRes.text();
    expect(rawConfigText).not.toContain(secretToken);
    expect(rawConfigText).toContain('Bearer <YOUR_WEB2MCP_API_TOKEN>');

    const parsedConfig = JSON.parse(rawConfigText) as {
      cursor: { mcpServers: Record<string, { headers?: Record<string, string> }> };
      antigravity: { mcpServers: Record<string, { headers?: Record<string, string> }> };
    };
    const cursorServer = Object.values(parsedConfig.cursor.mcpServers)[0];
    const agyServer = Object.values(parsedConfig.antigravity.mcpServers)[0];
    expect(cursorServer.headers?.Authorization).toBe('Bearer <YOUR_WEB2MCP_API_TOKEN>');
    expect(agyServer.headers?.Authorization).toBe('Bearer <YOUR_WEB2MCP_API_TOKEN>');

    const unauthClient = new Client({ name: 'unauth-mcp-client', version: '1.0.0' });
    const unauthTransport = new StreamableHTTPClientTransport(new URL(`${authBaseUrl}/mcp/auth-shop`));
    await expect(unauthClient.connect(unauthTransport)).rejects.toThrow();

    const authClient = new Client({ name: 'auth-mcp-client', version: '1.0.0' });
    const authTransport = new StreamableHTTPClientTransport(new URL(`${authBaseUrl}/mcp/auth-shop`), {
      requestInit: {
        headers: {
          Authorization: `Bearer ${secretToken}`,
        },
      },
    });
    await authClient.connect(authTransport);
    try {
      const listed = await authClient.listTools();
      expect(listed.tools.map((t) => t.name)).toContain('list_products');
    } finally {
      await authClient.close();
    }

    const rebindOnAuth = await sendRawHttp({
      port: authPort,
      path: '/api/sites',
      headers: {
        host: 'evil.example',
        authorization: `Bearer ${secretToken}`,
      },
    });
    expect(rebindOnAuth.statusCode).toBe(403);
  });

  it('supports first-class OpenRouter provider, OPENROUTER_API_KEY env fallback without disk persistence, headers, and 400 retry without response_format', async () => {
    const prevOpenRouterKey = process.env.OPENROUTER_API_KEY;
    const fakeEnvKey = 'sk-or-v1-env-secret-key-abc123xyz';
    process.env.OPENROUTER_API_KEY = fakeEnvKey;

    try {
      const putRes = await fetch(`${openBaseUrl}/api/settings`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          llm: {
            provider: 'openrouter',
            enabled: true,
            model: 'google/gemini-2.5-flash',
          },
        }),
      });
      expect(putRes.status).toBe(200);
      const putJson = (await putRes.json()) as PublicAppSettings;
      expect(putJson.llm.provider).toBe('openrouter');
      expect(putJson.llm.hasApiKey).toBe(true);
      expect(putJson.llm.apiKeyFromEnv).toBe(true);
      expect(JSON.stringify(putJson)).not.toContain(fakeEnvKey);

      const getRes = await fetch(`${openBaseUrl}/api/settings`);
      expect(getRes.status).toBe(200);
      const getText = await getRes.text();
      expect(getText).not.toContain(fakeEnvKey);
      const getJson = JSON.parse(getText) as PublicAppSettings;
      expect(getJson.llm.hasApiKey).toBe(true);
      expect(getJson.llm.apiKeyFromEnv).toBe(true);

      const onDiskSettings = await fsp.readFile(path.join(tmpDir, 'settings.json'), 'utf8');
      expect(onDiskSettings).not.toContain(fakeEnvKey);

      const capturedCalls: Array<{
        url: string;
        headers: Record<string, string>;
        body: Record<string, unknown>;
      }> = [];

      const mockOpenRouterFetch: typeof fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const headersObj: Record<string, string> = {};
        if (init?.headers && typeof init.headers === 'object' && !Array.isArray(init.headers)) {
          for (const [k, v] of Object.entries(init.headers)) {
            if (typeof v === 'string') headersObj[k] = v;
          }
        }
        const parsedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        capturedCalls.push({ url, headers: headersObj, body: parsedBody });

        if (capturedCalls.length === 1) {
          return new Response(
            JSON.stringify({ error: { message: 'response_format is not supported for this model' } }),
            { status: 400, headers: { 'content-type': 'application/json' } },
          );
        }

        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    itemsJsonPath: 'vault.entries',
                    fields: [
                      { name: 'title', jsonPath: 'label_text' },
                      { name: 'price', jsonPath: 'amt_usd' },
                    ],
                    confidence: 0.91,
                    reasoning: 'Mapped renamed container and keys',
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      };

      const directReply = await callLlmProvider(
        {
          provider: 'openrouter',
          enabled: true,
          model: 'google/gemini-2.5-flash',
          apiKey: fakeEnvKey,
        },
        'Repair this recipe',
        mockOpenRouterFetch,
      );

      expect(directReply).toContain('vault.entries');
      expect(capturedCalls).toHaveLength(2);

      expect(capturedCalls[0].url).toBe('https://openrouter.ai/api/v1/chat/completions');
      expect(capturedCalls[0].headers['HTTP-Referer']).toBe(OPENROUTER_REFERER);
      expect(capturedCalls[0].headers['X-Title']).toBe(OPENROUTER_TITLE);
      expect(capturedCalls[0].headers.authorization).toBe(`Bearer ${fakeEnvKey}`);
      expect(capturedCalls[0].body.response_format).toEqual({ type: 'json_object' });

      expect(capturedCalls[1].url).toBe('https://openrouter.ai/api/v1/chat/completions');
      expect(capturedCalls[1].headers['HTTP-Referer']).toBe(OPENROUTER_REFERER);
      expect(capturedCalls[1].headers['X-Title']).toBe(OPENROUTER_TITLE);
      expect(capturedCalls[1].body.response_format).toBeUndefined();

      capturedCalls.length = 0;

      const brokenJsonTool: ToolSpec = {
        id: 't_or_json',
        name: 'fetch_items_api',
        description: 'Direct JSON tool',
        kind: 'collection',
        method: 'GET',
        urlTemplate: 'http://127.0.0.1/api/items',
        sourceMode: 'json_api',
        itemsJsonPath: 'items',
        minItems: 1,
        params: [],
        fields: [
          {
            name: 'title',
            description: 'Title',
            strategy: 'json_api',
            selector: 'title',
            jsonPath: 'title',
            fallbackSelectors: [],
            valueType: 'text',
            required: true,
            fingerprint: {
              valueType: 'text',
              lengthMin: 5,
              lengthMax: 40,
              lengthAvg: 15,
              semanticTokens: ['title'],
              preferredTags: [],
              attributeHints: ['title'],
              structuralDepth: 1,
              sampleValues: ['Alpha Widget'],
            },
          },
          {
            name: 'price',
            description: 'Price',
            strategy: 'json_api',
            selector: 'price',
            jsonPath: 'price',
            fallbackSelectors: [],
            valueType: 'price',
            required: true,
            fingerprint: {
              valueType: 'price',
              lengthMin: 2,
              lengthMax: 10,
              lengthAvg: 5,
              semanticTokens: ['price'],
              preferredTags: [],
              attributeHints: ['price'],
              structuralDepth: 1,
              sampleValues: ['49.99'],
            },
          },
        ],
      };

      const livePayload = {
        vault: {
          entries: [
            { label_text: 'Alpha Widget', amt_usd: 49.99 },
            { label_text: 'Beta Widget', amt_usd: 79.5 },
          ],
        },
      };

      const tier3Res = await runTier3JsonLlmHealer(
        livePayload,
        brokenJsonTool,
        'http://127.0.0.1/api/items',
        {
          llmConfig: {
            provider: 'openrouter',
            enabled: true,
            model: 'google/gemini-2.5-flash',
          },
          fetchImpl: mockOpenRouterFetch,
        },
      );

      expect(tier3Res.succeeded).toBe(true);
      expect(tier3Res.repairedTool?.itemsJsonPath).toBe('vault.entries');
      expect(tier3Res.repairedTool?.fields.find((f) => f.name === 'title')?.jsonPath).toBe(
        'label_text',
      );
      expect(tier3Res.repairedTool?.fields.find((f) => f.name === 'price')?.jsonPath).toBe(
        'amt_usd',
      );
      expect(capturedCalls).toHaveLength(2);
      expect(capturedCalls[0].headers.authorization).toBe(`Bearer ${fakeEnvKey}`);
    } finally {
      if (prevOpenRouterKey === undefined) {
        delete process.env.OPENROUTER_API_KEY;
      } else {
        process.env.OPENROUTER_API_KEY = prevOpenRouterKey;
      }
    }
  });
});
