import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ExecutionResult, HealthCheckResult } from '../src/shared/types.js';
import { createApp, type UnlatchApp } from '../src/server/app.js';
import { ALL_LAB_PRODUCTS, LAB_JOBS, LAB_PRODUCTS } from '../src/server/lab/driftLabRouter.js';
import { createBlueprintStore } from '../src/server/store/blueprintStore.js';

describe('End-to-End Drift Lab Lifecycle (Shop + Jobs)', () => {
  let tmpDir: string;
  let webApp: UnlatchApp;
  let server: http.Server;
  let baseUrl = '';

  beforeAll(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'unlatch-e2e-test-'));
    const store = createBlueprintStore(tmpDir);
    webApp = createApp({ store, allowLocalhost: true, startWatchdog: false });
    server = http.createServer(webApp.app);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          baseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });
  });

  afterAll(async () => {
    await webApp.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  async function postJson<T>(urlPath: string, body: unknown): Promise<{ status: number; body: T }> {
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const parsed = (await res.json()) as T;
    return { status: res.status, body: parsed };
  }

  it('heals Northstar Shop end-to-end across v1 -> v2 -> v3, fails honestly on v4, and supports rollback & watchdog', async () => {
    await postJson('/api/lab/state', { site: 'shop', version: 'v1' });

    const disc = await postJson<{ site: { slug: string; version: number; tools: Array<{ name: string }> } }>('/api/sites/discover', {
      url: `${baseUrl}/lab/shop`,
      slug: 'e2e-shop',
      allowLocalhost: true,
    });
    expect(disc.status).toBe(201);
    expect(disc.body.site.version).toBe(1);
    expect(disc.body.site.tools.map((t) => t.name)).toContain('get_product_detail');

    const detailRes = await postJson<ExecutionResult<Record<string, unknown>>>(
      '/api/sites/e2e-shop/tools/get_product_detail/invoke',
      { params: { url: `${baseUrl}/lab/shop/item/${LAB_PRODUCTS[0].id}` } },
    );
    expect(detailRes.status).toBe(200);
    expect(detailRes.body.ok).toBe(true);
    expect(String(detailRes.body.data.title ?? '')).toContain(LAB_PRODUCTS[0].title);

    const v1 = await postJson<ExecutionResult<Array<Record<string, unknown>>>>(
      '/api/sites/e2e-shop/tools/list_products/invoke',
      { params: {} },
    );
    expect(v1.status).toBe(200);
    expect(v1.body.ok).toBe(true);
    expect(v1.body.itemCount).toBe(10);
    expect(v1.body.data.map((d) => d.title)).toContain(LAB_PRODUCTS[0].title);
    expect(v1.body.data.map((d) => d.price)).toContain(LAB_PRODUCTS[0].priceText);

    const searchRes = await postJson<ExecutionResult<Array<Record<string, unknown>>>>(
      '/api/sites/e2e-shop/tools/search_products/invoke',
      { params: { query: 'Tent' } },
    );
    expect(searchRes.status).toBe(200);
    expect(searchRes.body.ok).toBe(true);
    expect(searchRes.body.itemCount).toBe(1);
    expect(searchRes.body.data[0].title).toContain('Tent');

    await postJson('/api/lab/state', { site: 'shop', version: 'v2' });

    const v2Skip = await postJson<ExecutionResult>(
      '/api/sites/e2e-shop/tools/list_products/invoke',
      { params: {}, skipHealing: true },
    );
    expect(v2Skip.status).toBe(502);
    expect(v2Skip.body.ok).toBe(false);
    expect(v2Skip.body.healed).toBe(false);
    expect(v2Skip.body.blueprintVersion).toBe(1);

    const v2Heal = await postJson<ExecutionResult<Array<Record<string, unknown>>>>(
      '/api/sites/e2e-shop/tools/list_products/invoke',
      { params: {} },
    );
    expect(v2Heal.status).toBe(200);
    expect(v2Heal.body.ok).toBe(true);
    expect(v2Heal.body.healed).toBe(true);
    expect(v2Heal.body.blueprintVersion).toBe(2);
    expect(v2Heal.body.itemCount).toBe(10);
    expect(v2Heal.body.data.map((d) => d.title)).toContain(LAB_PRODUCTS[0].title);
    expect(v2Heal.body.data.map((d) => d.price)).toContain(LAB_PRODUCTS[0].priceText);

    await postJson('/api/lab/state', { site: 'shop', version: 'v3' });
    const v3Heal = await postJson<ExecutionResult<Array<Record<string, unknown>>>>(
      '/api/sites/e2e-shop/tools/list_products/invoke',
      { params: {} },
    );
    expect(v3Heal.status).toBe(200);
    expect(v3Heal.body.ok).toBe(true);
    expect(v3Heal.body.healed).toBe(true);
    expect(v3Heal.body.blueprintVersion).toBe(3);
    expect(v3Heal.body.itemCount).toBe(10);
    expect(v3Heal.body.data.map((d) => d.title)).toContain(LAB_PRODUCTS[0].title);
    expect(v3Heal.body.data.map((d) => d.price)).toContain(LAB_PRODUCTS[0].priceText);

    await postJson('/api/lab/state', { site: 'shop', version: 'v4' });
    const v4Fail = await postJson<ExecutionResult>(
      '/api/sites/e2e-shop/tools/list_products/invoke',
      { params: {} },
    );
    expect(v4Fail.status).toBe(502);
    expect(v4Fail.body.ok).toBe(false);
    expect(v4Fail.body.healed).toBe(false);
    expect(v4Fail.body.blueprintVersion).toBe(3);
    expect(v4Fail.body.healEvent?.status).toBe('failed');

    const eventsRes = await fetch(`${baseUrl}/api/heal-events?siteSlug=e2e-shop`);
    const { events } = (await eventsRes.json()) as { events: Array<{ status: string; winningTier?: number }> };
    expect(events.filter((e) => e.status === 'healed').length).toBeGreaterThanOrEqual(2);
    expect(events.some((e) => e.status === 'failed')).toBe(true);

    const rollback = await postJson<{ site: { version: number } }>(
      '/api/sites/e2e-shop/revisions/1/rollback',
      { reason: 'Back to v1' },
    );
    expect(rollback.status).toBe(200);
    expect(rollback.body.site.version).toBe(4);

    await postJson('/api/lab/state', { site: 'shop', version: 'v1' });
    const checkRes = await postJson<HealthCheckResult>('/api/sites/e2e-shop/check', {});
    expect(checkRes.status).toBe(200);
    expect(checkRes.body.status).toBe('healthy');
  });

  it('heals Beacon Jobs end-to-end across v1 -> v2 -> v3, fails honestly on v4, and watchdog detects & heals drift', async () => {
    await postJson('/api/lab/state', { site: 'jobs', version: 'v1' });

    const disc = await postJson<{ site: { slug: string; tools: Array<{ name: string }> } }>('/api/sites/discover', {
      url: `${baseUrl}/lab/jobs`,
      slug: 'e2e-jobs',
      allowLocalhost: true,
    });
    expect(disc.status).toBe(201);
    expect(disc.body.site.tools.map((t) => t.name)).toContain('get_job_detail');

    const jobDetailRes = await postJson<ExecutionResult<Record<string, unknown>>>(
      '/api/sites/e2e-jobs/tools/get_job_detail/invoke',
      { params: { url: `${baseUrl}/lab/jobs/role/${LAB_JOBS[0].id}` } },
    );
    expect(jobDetailRes.status).toBe(200);
    expect(jobDetailRes.body.ok).toBe(true);
    expect(String(jobDetailRes.body.data.title ?? '')).toContain(LAB_JOBS[0].title);

    const v1 = await postJson<ExecutionResult<Array<Record<string, unknown>>>>(
      '/api/sites/e2e-jobs/tools/list_jobs/invoke',
      { params: {} },
    );
    expect(v1.status).toBe(200);
    expect(v1.body.itemCount).toBe(10);
    expect(v1.body.data.map((j) => j.role ?? j.title)).toContain(LAB_JOBS[0].title);

    await postJson('/api/lab/state', { site: 'jobs', version: 'v2' });
    const v2 = await postJson<ExecutionResult<Array<Record<string, unknown>>>>(
      '/api/sites/e2e-jobs/tools/list_jobs/invoke',
      { params: {} },
    );
    expect(v2.status).toBe(200);
    expect(v2.body.ok).toBe(true);
    expect(v2.body.itemCount).toBe(10);

    await postJson('/api/lab/state', { site: 'jobs', version: 'v3' });
    const wdRun = await postJson<{ results: HealthCheckResult[] }>('/api/watchdog/run', {
      slug: 'e2e-jobs',
    });
    expect(wdRun.status).toBe(200);
    expect(wdRun.body.results).toHaveLength(1);
    expect(wdRun.body.results[0].healedAny).toBe(true);
    expect(wdRun.body.results[0].status).toBe('healed');

    await postJson('/api/lab/state', { site: 'jobs', version: 'v4' });
    const v4 = await postJson<ExecutionResult>(
      '/api/sites/e2e-jobs/tools/list_jobs/invoke',
      { params: {} },
    );
    expect(v4.status).toBe(502);
    expect(v4.body.ok).toBe(false);
    expect(v4.body.healed).toBe(false);
  });

  it('follows multi-page pagination (maxPages: 2 -> 16 distinct items, pagesFetched: 2) on /lab/shop across v1, healed v2, and healed v3', async () => {
    await postJson('/api/lab/state', { site: 'shop', version: 'v1' });

    const disc = await postJson<{ site: { slug: string; tools: Array<{ name: string; params: Array<{ name: string }> }> } }>(
      '/api/sites/discover',
      {
        url: `${baseUrl}/lab/shop`,
        slug: 'e2e-shop-pages',
        allowLocalhost: true,
      },
    );
    expect(disc.status).toBe(201);
    const listTool = disc.body.site.tools.find((t) => t.name === 'list_products');
    expect(listTool?.params.some((p) => p.name === 'maxPages')).toBe(true);

    const p1v1 = await postJson<ExecutionResult<Array<Record<string, unknown>>>>(
      '/api/sites/e2e-shop-pages/tools/list_products/invoke',
      { params: { maxPages: 2 } },
    );
    expect(p1v1.status).toBe(200);
    expect(p1v1.body.ok).toBe(true);
    expect(p1v1.body.pagesFetched).toBe(2);
    expect(p1v1.body.itemCount).toBe(ALL_LAB_PRODUCTS.length);
    const v1Titles = new Set(p1v1.body.data.map((row) => String(row.title ?? '')));
    expect(v1Titles.size).toBe(16);
    expect(v1Titles.has(ALL_LAB_PRODUCTS[0].title)).toBe(true);
    expect(v1Titles.has(ALL_LAB_PRODUCTS[15].title)).toBe(true);

    await postJson('/api/lab/state', { site: 'shop', version: 'v2' });
    const p2v2 = await postJson<ExecutionResult<Array<Record<string, unknown>>>>(
      '/api/sites/e2e-shop-pages/tools/list_products/invoke',
      { params: { maxPages: 2 } },
    );
    expect(p2v2.status).toBe(200);
    expect(p2v2.body.ok).toBe(true);
    expect(p2v2.body.healed).toBe(true);
    expect(p2v2.body.pagesFetched).toBe(2);
    expect(p2v2.body.itemCount).toBe(16);
    const v2Titles = new Set(p2v2.body.data.map((row) => String(row.title ?? '')));
    expect(v2Titles.size).toBe(16);
    expect(v2Titles.has(ALL_LAB_PRODUCTS[15].title)).toBe(true);

    await postJson('/api/lab/state', { site: 'shop', version: 'v3' });
    const p2v3 = await postJson<ExecutionResult<Array<Record<string, unknown>>>>(
      '/api/sites/e2e-shop-pages/tools/list_products/invoke',
      { params: { maxPages: 2 } },
    );
    expect(p2v3.status).toBe(200);
    expect(p2v3.body.ok).toBe(true);
    expect(p2v3.body.healed).toBe(true);
    expect(p2v3.body.pagesFetched).toBe(2);
    expect(p2v3.body.itemCount).toBe(16);
    const v3Titles = new Set(p2v3.body.data.map((row) => String(row.title ?? '')));
    expect(v3Titles.size).toBe(16);
    expect(v3Titles.has(ALL_LAB_PRODUCTS[15].title)).toBe(true);

    await postJson('/api/lab/state', { site: 'shop', version: 'v1' });
  });
});
