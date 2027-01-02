import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { load } from 'cheerio';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PublicAppSettings, ToolSpec } from '../src/shared/types.js';
import { createApp, type UnlatchApp } from '../src/server/app.js';
import { discoverSite } from '../src/server/discovery/discoverSite.js';
import { closeHeadlessBrowser } from '../src/server/discovery/fetcher.js';
import { runTier3JsonLlmHealer } from '../src/server/healing/jsonHealer.js';
import {
  callLlmProvider,
  DEFAULT_OPENROUTER_MODEL,
  OPENROUTER_PRESET_MODELS,
  OPENROUTER_REFERER,
  OPENROUTER_TITLE,
  runTier3LlmHealer,
} from '../src/server/healing/tier3LlmHealer.js';
import { assertSafeBindConfig } from '../src/server/middleware/security.js';
import { createBlueprintStore } from '../src/server/store/blueprintStore.js';
import { loadDotEnv } from '../src/server/store/envLoader.js';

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
  let openApp: UnlatchApp;
  let openServer: http.Server;
  let openPort = 0;
  let openBaseUrl = '';

  let authTmpDir: string;
  let authApp: UnlatchApp;
  let authServer: http.Server;
  let authPort = 0;
  let authBaseUrl = '';
  const secretToken = 'v2-test-bearer-secret-94821';

  beforeAll(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'unlatch-sec-open-'));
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

    authTmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'unlatch-sec-auth-'));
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
      assertSafeBindConfig('0.0.0.0', { UNLATCH_API_TOKEN: 'configured-token' }),
    ).not.toThrow();
    expect(() =>
      assertSafeBindConfig('0.0.0.0', { UNLATCH_ALLOW_UNAUTHENTICATED_REMOTE: 'true' }),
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
    expect(rawConfigText).toContain('Bearer <YOUR_UNLATCH_API_TOKEN>');

    const parsedConfig = JSON.parse(rawConfigText) as {
      cursor: { mcpServers: Record<string, { headers?: Record<string, string> }> };
      antigravity: { mcpServers: Record<string, { headers?: Record<string, string> }> };
    };
    const cursorServer = Object.values(parsedConfig.cursor.mcpServers)[0];
    const agyServer = Object.values(parsedConfig.antigravity.mcpServers)[0];
    expect(cursorServer.headers?.Authorization).toBe('Bearer <YOUR_UNLATCH_API_TOKEN>');
    expect(agyServer.headers?.Authorization).toBe('Bearer <YOUR_UNLATCH_API_TOKEN>');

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
            model: DEFAULT_OPENROUTER_MODEL,
            providerOnly: ['together/spot'],
            allowFallbacks: false,
            reasoningEnabled: true,
          },
        }),
      });
      expect(putRes.status).toBe(200);
      expect(DEFAULT_OPENROUTER_MODEL).toBe('deepseek/deepseek-v4.1-flash-1214');
      expect(OPENROUTER_PRESET_MODELS).toEqual([
        'deepseek/deepseek-v4.1-flash-1214',
        'moonshotai/kimi-k3.2-flash',
      ]);
      const putJson = (await putRes.json()) as PublicAppSettings;
      expect(putJson.llm.provider).toBe('openrouter');
      expect(putJson.llm.model).toBe('deepseek/deepseek-v4.1-flash-1214');
      expect(putJson.llm.providerOnly).toEqual(['together/spot']);
      expect(putJson.llm.allowFallbacks).toBe(false);
      expect(putJson.llm.reasoningEnabled).toBe(true);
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
      expect(getJson.llm.providerOnly).toEqual(['together/spot']);
      expect(getJson.llm.allowFallbacks).toBe(false);
      expect(getJson.llm.reasoningEnabled).toBe(true);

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
          model: 'deepseek/deepseek-v4.1-flash-1214',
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
      expect(capturedCalls[0].body.model).toBe('deepseek/deepseek-v4.1-flash-1214');
      expect(capturedCalls[0].body.reasoning).toEqual({ enabled: true });
      expect(capturedCalls[0].body.provider).toEqual({
        only: ['together/spot'],
        allow_fallbacks: false,
      });
      expect(capturedCalls[0].body.response_format).toEqual({ type: 'json_object' });

      expect(capturedCalls[1].url).toBe('https://openrouter.ai/api/v1/chat/completions');
      expect(capturedCalls[1].headers['HTTP-Referer']).toBe(OPENROUTER_REFERER);
      expect(capturedCalls[1].headers['X-Title']).toBe(OPENROUTER_TITLE);
      expect(capturedCalls[1].body.model).toBe('deepseek/deepseek-v4.1-flash-1214');
      expect(capturedCalls[1].body.reasoning).toEqual({ enabled: true });
      expect(capturedCalls[1].body.provider).toEqual({
        only: ['together/spot'],
        allow_fallbacks: false,
      });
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
            model: 'moonshotai/kimi-k3.2-flash',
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
      expect(capturedCalls[0].body.model).toBe('moonshotai/kimi-k3.2-flash');
      expect(capturedCalls[0].body.reasoning).toEqual({ enabled: true });
      expect(capturedCalls[0].body.provider).toBeUndefined();
      expect(capturedCalls[1].body.provider).toBeUndefined();
    } finally {
      if (prevOpenRouterKey === undefined) {
        delete process.env.OPENROUTER_API_KEY;
      } else {
        process.env.OPENROUTER_API_KEY = prevOpenRouterKey;
      }
    }
  });

  it('preserves unmodified reasoning_details across multi-turn refinement in both DOM and JSON Tier 3 healers', async () => {
    const fakeKey = 'sk-or-v1-reasoning-test-key';
    const expectedReasoningDetails = [
      { type: 'reasoning.text', text: 'initial reasoning' },
    ];

    const domRequests: Array<Record<string, unknown>> = [];
    const domTurn1Content = JSON.stringify({
      containerSelector: '.wrong-card',
      fields: [
        { name: 'title', selector: '.wrong-title' },
        { name: 'price', selector: '.wrong-price' },
      ],
      confidence: 0.72,
      reasoning: 'First guess',
    });
    const domTurn2Content = JSON.stringify({
      containerSelector: '.catalog-item',
      fields: [
        { name: 'title', selector: '.item-heading' },
        { name: 'price', selector: '.item-amount' },
      ],
      confidence: 0.93,
      reasoning: 'Corrected selectors after validation feedback',
    });

    const mockDomFetch: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      domRequests.push(body);
      const isTurn1 = domRequests.length === 1;
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: isTurn1
                ? { content: domTurn1Content, reasoning_details: expectedReasoningDetails }
                : { content: domTurn2Content },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const html = [
      '<html><body><main>',
      '<article class="catalog-item"><h2 class="item-heading">Trail Pack</h2><span class="item-amount">$89.00</span></article>',
      '<article class="catalog-item"><h2 class="item-heading">Camp Stove</h2><span class="item-amount">$54.50</span></article>',
      '</main></body></html>',
    ].join('');
    const $ = load(html);

    const brokenDomTool: ToolSpec = {
      id: 't_dom_reason',
      name: 'list_gear',
      description: 'List gear items',
      kind: 'collection',
      method: 'GET',
      urlTemplate: 'http://127.0.0.1/gear',
      containerSelector: '.old-card',
      minItems: 2,
      params: [],
      fields: [
        {
          name: 'title',
          description: 'Title',
          strategy: 'css',
          selector: '.old-title',
          fallbackSelectors: [],
          valueType: 'text',
          required: true,
          fingerprint: {
            valueType: 'text',
            lengthMin: 5,
            lengthMax: 30,
            lengthAvg: 12,
            semanticTokens: ['title', 'gear'],
            preferredTags: ['h2'],
            attributeHints: [],
            structuralDepth: 2,
            sampleValues: ['Trail Pack'],
          },
        },
        {
          name: 'price',
          description: 'Price',
          strategy: 'css',
          selector: '.old-price',
          fallbackSelectors: [],
          valueType: 'price',
          required: true,
          fingerprint: {
            valueType: 'price',
            lengthMin: 4,
            lengthMax: 12,
            lengthAvg: 6,
            semanticTokens: ['price'],
            preferredTags: ['span'],
            attributeHints: [],
            structuralDepth: 2,
            sampleValues: ['$89.00'],
          },
        },
      ],
    };

    const domRes = await runTier3LlmHealer($, html, brokenDomTool, 'http://127.0.0.1/gear', {
      llmConfig: {
        provider: 'openrouter',
        enabled: true,
        model: 'deepseek/deepseek-v4.1-flash-1214',
        apiKey: fakeKey,
        reasoningEnabled: true,
      },
      fetchImpl: mockDomFetch,
    });

    expect(domRes.succeeded).toBe(true);
    expect(domRes.repairedTool?.containerSelector).toBe('.catalog-item');
    expect(domRes.repairedTool?.fields.find((f) => f.name === 'title')?.selector).toBe('.item-heading');
    expect(domRes.repairedTool?.fields.find((f) => f.name === 'price')?.selector).toBe('.item-amount');
    expect(domRequests).toHaveLength(2);
    expect(domRequests[0].model).toBe('deepseek/deepseek-v4.1-flash-1214');
    expect(domRequests[0].reasoning).toEqual({ enabled: true });
    expect(domRequests[0].provider).toEqual({
      only: ['together/spot'],
      allow_fallbacks: false,
    });

    const domTurn2Messages = domRequests[1].messages as Array<{
      role: string;
      content: string;
      reasoning_details?: unknown;
    }>;
    expect(domTurn2Messages).toHaveLength(4);
    expect(domTurn2Messages[2].role).toBe('assistant');
    expect(domTurn2Messages[2].content).toBe(domTurn1Content);
    expect(domTurn2Messages[2].reasoning_details).toEqual(expectedReasoningDetails);
    expect(domTurn2Messages[3].role).toBe('user');
    expect(domTurn2Messages[3].content).toContain('Dry-run validation failed');

    const jsonRequests: Array<Record<string, unknown>> = [];
    const jsonTurn1Content = JSON.stringify({
      itemsJsonPath: 'missing.path',
      fields: [
        { name: 'title', jsonPath: 'bad_title' },
        { name: 'price', jsonPath: 'bad_price' },
      ],
      confidence: 0.7,
      reasoning: 'First JSON guess',
    });
    const jsonTurn2Content = JSON.stringify({
      itemsJsonPath: 'warehouse.rows',
      fields: [
        { name: 'title', jsonPath: 'label' },
        { name: 'price', jsonPath: 'unit_cost' },
      ],
      confidence: 0.94,
      reasoning: 'Fixed JSON paths after feedback',
    });

    const mockJsonFetch: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      jsonRequests.push(body);
      const isTurn1 = jsonRequests.length === 1;
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: isTurn1
                ? { content: jsonTurn1Content, reasoning_details: expectedReasoningDetails }
                : { content: jsonTurn2Content },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const brokenJsonTool: ToolSpec = {
      id: 't_json_reason',
      name: 'fetch_warehouse',
      description: 'Fetch warehouse items',
      kind: 'collection',
      method: 'GET',
      urlTemplate: 'http://127.0.0.1/api/warehouse',
      sourceMode: 'json_api',
      itemsJsonPath: 'items',
      minItems: 2,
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
            lengthMin: 4,
            lengthMax: 40,
            lengthAvg: 12,
            semanticTokens: ['title'],
            preferredTags: [],
            attributeHints: ['title'],
            structuralDepth: 1,
            sampleValues: ['Solar Lantern'],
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
            sampleValues: ['39.99'],
          },
        },
      ],
    };

    const jsonPayload = {
      warehouse: {
        rows: [
          { label: 'Solar Lantern', unit_cost: 39.99 },
          { label: 'Insulated Mug', unit_cost: 24.5 },
        ],
      },
    };

    const jsonRes = await runTier3JsonLlmHealer(
      jsonPayload,
      brokenJsonTool,
      'http://127.0.0.1/api/warehouse',
      {
        llmConfig: {
          provider: 'openrouter',
          enabled: true,
          model: 'moonshotai/kimi-k3.2-flash',
          apiKey: fakeKey,
          providerOnly: [],
          reasoningEnabled: true,
        },
        fetchImpl: mockJsonFetch,
      },
    );

    expect(jsonRes.succeeded).toBe(true);
    expect(jsonRes.repairedTool?.itemsJsonPath).toBe('warehouse.rows');
    expect(jsonRes.repairedTool?.fields.find((f) => f.name === 'title')?.jsonPath).toBe('label');
    expect(jsonRes.repairedTool?.fields.find((f) => f.name === 'price')?.jsonPath).toBe('unit_cost');
    expect(jsonRequests).toHaveLength(2);
    expect(jsonRequests[0].model).toBe('moonshotai/kimi-k3.2-flash');
    expect(jsonRequests[0].reasoning).toEqual({ enabled: true });
    expect(jsonRequests[0].provider).toBeUndefined();
    expect(jsonRequests[1].provider).toBeUndefined();

    const jsonTurn2Messages = jsonRequests[1].messages as Array<{
      role: string;
      content: string;
      reasoning_details?: unknown;
    }>;
    expect(jsonTurn2Messages).toHaveLength(4);
    expect(jsonTurn2Messages[2].role).toBe('assistant');
    expect(jsonTurn2Messages[2].content).toBe(jsonTurn1Content);
    expect(jsonTurn2Messages[2].reasoning_details).toEqual(expectedReasoningDetails);
    expect(jsonTurn2Messages[3].role).toBe('user');
    expect(jsonTurn2Messages[3].content).toContain('Dry-run validation failed');
  });

  it('loads missing keys via loadDotEnv, strips quotes, skips comments and blanks, and never overwrites existing process.env vars', async () => {
    const envDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'unlatch-dotenv-'));
    const envFile = path.join(envDir, '.env');
    const missingFile = path.join(envDir, '.env.absent');
    const keys = [
      'UNLATCH_DOTENV_EXISTING',
      'UNLATCH_DOTENV_PLAIN',
      'UNLATCH_DOTENV_DOUBLE',
      'UNLATCH_DOTENV_SINGLE',
      'UNLATCH_DOTENV_INLINE',
      'UNLATCH_DOTENV_EXPORTED',
    ];
    const previous = new Map<string, string | undefined>();
    for (const k of keys) {
      previous.set(k, process.env[k]);
      delete process.env[k];
    }

    process.env.UNLATCH_DOTENV_EXISTING = 'keep-existing-value';

    try {
      const missingRes = loadDotEnv(missingFile);
      expect(missingRes).toEqual({ loaded: 0, path: path.resolve(missingFile), exists: false });

      await fsp.writeFile(
        envFile,
        [
          '',
          '# comment line to skip',
          '   # indented comment',
          'UNLATCH_DOTENV_EXISTING=should-not-overwrite',
          'UNLATCH_DOTENV_PLAIN=plain_value',
          'UNLATCH_DOTENV_DOUBLE="double quoted\\nline2"',
          "UNLATCH_DOTENV_SINGLE='single quoted value'",
          'UNLATCH_DOTENV_INLINE=alpha_val # trailing note',
          'export UNLATCH_DOTENV_EXPORTED=exported_value',
          '',
        ].join('\n'),
        'utf8',
      );

      const loadedRes = loadDotEnv(envFile);
      expect(loadedRes.exists).toBe(true);
      expect(loadedRes.path).toBe(path.resolve(envFile));
      expect(loadedRes.loaded).toBe(5);
      expect(process.env.UNLATCH_DOTENV_EXISTING).toBe('keep-existing-value');
      expect(process.env.UNLATCH_DOTENV_PLAIN).toBe('plain_value');
      expect(process.env.UNLATCH_DOTENV_DOUBLE).toBe('double quoted\nline2');
      expect(process.env.UNLATCH_DOTENV_SINGLE).toBe('single quoted value');
      expect(process.env.UNLATCH_DOTENV_INLINE).toBe('alpha_val');
      expect(process.env.UNLATCH_DOTENV_EXPORTED).toBe('exported_value');
    } finally {
      for (const k of keys) {
        const prev = previous.get(k);
        if (prev === undefined) {
          delete process.env[k];
        } else {
          process.env[k] = prev;
        }
      }
      await fsp.rm(envDir, { recursive: true, force: true });
    }
  });
});
