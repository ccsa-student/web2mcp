import express, { Router, type Request, type Response } from 'express';
import type { LabSite, LabSiteState, LabVersion } from '../../shared/types.js';
import {
  ALL_LAB_PRODUCTS,
  LAB_AUTH_ITEMS,
  LAB_GADGETS,
  LAB_JOBS,
  LAB_PRODUCTS,
  LAB_PRODUCTS_PAGE_2,
  LAB_VERSIONS,
  SHOP_PAGE_SIZE,
  type LabAuthItem,
  type LabGadget,
  type LabJob,
  type LabProduct,
  type PaginationOptions,
} from './labFixtures.js';
import {
  renderJobsDetailHtml,
  renderJobsListHtml,
  renderShopDetailHtml,
  renderShopListHtml,
  wrapPage,
} from './labTemplates.js';
import {
  renderAuthCatalogHtml,
  renderAuthLoginHtml,
  renderSpaShellHtml,
} from './labSpaAndAuthTemplates.js';

export type { LabAuthItem, LabGadget, LabJob, LabProduct, LabSite, PaginationOptions };
export {
  ALL_LAB_PRODUCTS,
  LAB_AUTH_ITEMS,
  LAB_GADGETS,
  LAB_JOBS,
  LAB_PRODUCTS,
  LAB_PRODUCTS_PAGE_2,
  LAB_VERSIONS,
  renderAuthCatalogHtml,
  renderAuthLoginHtml,
  renderJobsDetailHtml,
  renderJobsListHtml,
  renderShopDetailHtml,
  renderShopListHtml,
  renderSpaShellHtml,
};

export interface DriftLabController {
  router: Router;
  getLabState(): Record<LabSite, LabSiteState>;
  getSiteState(site: LabSite): LabSiteState;
  setLabVersion(site: LabSite, version: LabVersion): LabSiteState;
  getLabRawHtml(site: LabSite, version: LabVersion): string;
}

export interface DriftLabOptions {
  baseUrl?: string;
  initialVersions?: Partial<Record<LabSite, LabVersion>>;
}

const LAB_AUTH_COOKIE_NAME = 'lab_session';
const LAB_AUTH_COOKIE_VALUE = 'valid-token';
const GRAPHQL_PAGE_SIZE = 5;

function parsePageParam(raw: unknown): number {
  if (typeof raw !== 'string') return 1;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 1) return 1;
  return parsed;
}

function hasValidLabSession(req: Request): boolean {
  const rawCookie = req.headers.cookie;
  if (!rawCookie) return false;
  const parts = rawCookie.split(';');
  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key === LAB_AUTH_COOKIE_NAME && val === LAB_AUTH_COOKIE_VALUE) {
      return true;
    }
  }
  return false;
}

function filterGadgets(q: string, category = '', featuredOnly = false): LabGadget[] {
  const needle = q.toLowerCase();
  const catNeedle = category.toLowerCase();
  return LAB_GADGETS.filter((g) => {
    if (featuredOnly && g.rating < 4.8) return false;
    if (catNeedle && g.category.toLowerCase() !== catNeedle && !g.category.toLowerCase().includes(catNeedle)) {
      return false;
    }
    if (!needle) return true;
    return (
      g.title.toLowerCase().includes(needle) ||
      g.category.toLowerCase().includes(needle) ||
      g.description.toLowerCase().includes(needle)
    );
  });
}

function resolveGraphqlOffset(variables: Record<string, unknown>): number {
  const rawCursor = variables.cursor;
  if (typeof rawCursor === 'string' && rawCursor.trim() !== '') {
    const parsed = Number.parseInt(rawCursor, 10);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return parsed;
    }
  } else if (typeof rawCursor === 'number' && Number.isFinite(rawCursor) && rawCursor >= 0) {
    return Math.floor(rawCursor);
  }
  const rawPage = variables.page;
  if (typeof rawPage === 'number' && Number.isFinite(rawPage) && rawPage >= 1) {
    return (Math.floor(rawPage) - 1) * GRAPHQL_PAGE_SIZE;
  }
  if (typeof rawPage === 'string' && rawPage.trim() !== '') {
    const parsed = Number.parseInt(rawPage, 10);
    if (Number.isFinite(parsed) && parsed >= 1) {
      return (parsed - 1) * GRAPHQL_PAGE_SIZE;
    }
  }
  return 0;
}

export function createDriftLabController(options: DriftLabOptions = {}): DriftLabController {
  const baseUrl = (options.baseUrl ?? 'http://127.0.0.1:4321').replace(/\/+$/, '');
  const now = new Date().toISOString();

  const versions: Record<LabSite, { version: LabVersion; updatedAt: string }> = {
    shop: { version: options.initialVersions?.shop ?? 'v1', updatedAt: now },
    jobs: { version: options.initialVersions?.jobs ?? 'v1', updatedAt: now },
    spa: { version: options.initialVersions?.spa ?? 'v1', updatedAt: now },
  };

  function getSiteState(site: LabSite): LabSiteState {
    return {
      activeVersion: versions[site].version,
      availableVersions: LAB_VERSIONS,
      updatedAt: versions[site].updatedAt,
      siteUrl: `${baseUrl}/lab/${site}`,
    };
  }

  function getLabState(): Record<LabSite, LabSiteState> {
    return {
      shop: getSiteState('shop'),
      jobs: getSiteState('jobs'),
      spa: getSiteState('spa'),
    };
  }

  function setLabVersion(site: LabSite, version: LabVersion): LabSiteState {
    versions[site] = {
      version,
      updatedAt: new Date().toISOString(),
    };
    return getSiteState(site);
  }

  function getLabRawHtml(site: LabSite, version: LabVersion): string {
    if (site === 'shop') {
      return renderShopListHtml(version, LAB_PRODUCTS, '', {
        page: 1,
        totalPages: Math.ceil(ALL_LAB_PRODUCTS.length / SHOP_PAGE_SIZE),
        basePath: '/lab/shop',
      });
    }
    if (site === 'jobs') {
      return renderJobsListHtml(version, LAB_JOBS);
    }
    return renderSpaShellHtml(version, { mode: 'list', forcedVersion: version });
  }

  function resolveSpaApiVersion(req: Request): LabVersion {
    const rawVersion = typeof req.query.version === 'string' ? req.query.version : '';
    return rawVersion === 'v1' || rawVersion === 'v2' || rawVersion === 'v3' || rawVersion === 'v4'
      ? rawVersion
      : versions.spa.version;
  }

  const router = Router();

  router.get('/shop', (req: Request, res: Response) => {
    const page = parsePageParam(req.query.page);
    const totalPages = Math.max(1, Math.ceil(ALL_LAB_PRODUCTS.length / SHOP_PAGE_SIZE));
    const start = (page - 1) * SHOP_PAGE_SIZE;
    const slice = ALL_LAB_PRODUCTS.slice(start, start + SHOP_PAGE_SIZE);
    const html = renderShopListHtml(versions.shop.version, slice, '', {
      page,
      totalPages,
      basePath: '/lab/shop',
    });
    res.type('html').send(html);
  });

  router.get('/shop/search', (req: Request, res: Response) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const page = parsePageParam(req.query.page);
    const needle = q.toLowerCase();
    const filtered = needle
      ? ALL_LAB_PRODUCTS.filter(
          (p) =>
            p.title.toLowerCase().includes(needle) ||
            p.category.toLowerCase().includes(needle) ||
            p.description.toLowerCase().includes(needle),
        )
      : ALL_LAB_PRODUCTS;
    const totalPages = Math.max(1, Math.ceil(filtered.length / SHOP_PAGE_SIZE));
    const start = (page - 1) * SHOP_PAGE_SIZE;
    const slice = filtered.slice(start, start + SHOP_PAGE_SIZE);
    res.type('html').send(
      renderShopListHtml(versions.shop.version, slice, q, {
        page,
        totalPages,
        basePath: '/lab/shop/search',
        query: q,
      }),
    );
  });

  router.get('/shop/item/:id', (req: Request, res: Response) => {
    const product = ALL_LAB_PRODUCTS.find((p) => p.id === req.params.id);
    if (!product) {
      res
        .status(404)
        .type('html')
        .send(
          wrapPage(
            'Not found',
            versions.shop.version,
            'Northstar Gear Store',
            '/lab/shop/search',
            '',
            '<p>Product not found.</p>',
          ),
        );
      return;
    }
    res.type('html').send(renderShopDetailHtml(versions.shop.version, product));
  });

  router.get('/jobs', (_req: Request, res: Response) => {
    const html = renderJobsListHtml(versions.jobs.version, LAB_JOBS);
    res.type('html').send(html);
  });

  router.get('/jobs/search', (req: Request, res: Response) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const needle = q.toLowerCase();
    const filtered = needle
      ? LAB_JOBS.filter(
          (j) =>
            j.title.toLowerCase().includes(needle) ||
            j.company.toLowerCase().includes(needle) ||
            j.location.toLowerCase().includes(needle) ||
            j.tags.some((t) => t.toLowerCase().includes(needle)),
        )
      : LAB_JOBS;
    res.type('html').send(renderJobsListHtml(versions.jobs.version, filtered, q));
  });

  router.get('/jobs/role/:id', (req: Request, res: Response) => {
    const job = LAB_JOBS.find((j) => j.id === req.params.id);
    if (!job) {
      res
        .status(404)
        .type('html')
        .send(
          wrapPage(
            'Not found',
            versions.jobs.version,
            'Beacon Tech Jobs',
            '/lab/jobs/search',
            '',
            '<p>Job role not found.</p>',
          ),
        );
      return;
    }
    res.type('html').send(renderJobsDetailHtml(versions.jobs.version, job));
  });

  router.get('/spa/api/catalog', (req: Request, res: Response) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const featuredOnly = req.query.featured === '1' || req.query.featured === 'true';
    const effectiveVersion = resolveSpaApiVersion(req);
    if (effectiveVersion === 'v3') {
      res.status(404).json({
        version: 'v3',
        error: 'Catalog endpoint removed in v3; use /lab/spa/api/v2/items',
      });
      return;
    }
    if (effectiveVersion === 'v4') {
      res.json({
        version: 'v4',
        maintenance: true,
        message: 'Scheduled maintenance — back soon',
        items: [],
      });
      return;
    }
    const filtered = filterGadgets(q, '', featuredOnly);
    if (effectiveVersion === 'v2') {
      const records = filtered.map((g) => ({
        id: g.id,
        headline: g.title,
        unit_price: g.price,
        price_text: g.priceText,
        group: g.category,
        stars: g.rating,
        summary: g.description,
        link: g.url,
      }));
      res.json({ version: 'v2', total: records.length, payload: { records } });
      return;
    }
    res.json({ version: 'v1', total: filtered.length, items: filtered });
  });

  router.get('/spa/api/v2/items', (req: Request, res: Response) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const featuredOnly = req.query.featured === '1' || req.query.featured === 'true';
    const effectiveVersion = resolveSpaApiVersion(req);
    if (effectiveVersion === 'v4') {
      res.json({
        version: 'v4',
        maintenance: true,
        message: 'Scheduled maintenance — back soon',
        items: [],
      });
      return;
    }
    if (effectiveVersion !== 'v3') {
      res.status(404).json({
        version: effectiveVersion,
        error: 'Endpoint /lab/spa/api/v2/items is only active on v3 or v4',
      });
      return;
    }
    const filtered = filterGadgets(q, '', featuredOnly);
    const entries = filtered.map((g) => ({
      id: g.id,
      name: g.title,
      cost: g.price,
      costText: g.priceText,
      sector: g.category,
      score: g.rating,
      blurb: g.description,
      href: g.url,
    }));
    res.json({ version: 'v3', total: entries.length, catalog: { entries } });
  });

  router.post('/spa/graphql', (req: Request, res: Response) => {
    const effectiveVersion = resolveSpaApiVersion(req);
    if (effectiveVersion === 'v4') {
      res.json({
        data: null,
        errors: [{ message: 'Scheduled maintenance — back soon' }],
        maintenance: true,
      });
      return;
    }

    const body =
      req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? (req.body as Record<string, unknown>)
        : {};
    const variables =
      body.variables && typeof body.variables === 'object' && !Array.isArray(body.variables)
        ? (body.variables as Record<string, unknown>)
        : {};
    const category = typeof variables.category === 'string' ? variables.category.trim() : '';
    const filtered = filterGadgets('', category, false);
    const offset = resolveGraphqlOffset(variables);
    const slice = filtered.slice(offset, offset + GRAPHQL_PAGE_SIZE);
    const nextOffset = offset + GRAPHQL_PAGE_SIZE;
    const hasNextPage = nextOffset < filtered.length;
    const endCursor = hasNextPage ? String(nextOffset) : null;

    if (effectiveVersion === 'v1') {
      res.json({
        data: {
          gadgets: {
            edges: slice.map((g) => ({
              node: {
                id: g.id,
                title: g.title,
                price: g.price,
                category: g.category,
                rating: g.rating,
                description: g.description,
                url: g.url,
              },
            })),
            pageInfo: {
              hasNextPage,
              endCursor,
            },
          },
        },
      });
      return;
    }

    res.json({
      data: {
        catalog: {
          nodes: slice.map((g) => ({
            id: g.id,
            headline: g.title,
            unitPrice: g.price,
            group: g.category,
            stars: g.rating,
            summary: g.description,
            link: g.url,
          })),
          pageInfo: {
            hasNextPage,
            endCursor,
          },
        },
      },
    });
  });

  router.get('/spa/api/protected', (req: Request, res: Response) => {
    if (req.query.auth === 'required') {
      res.status(401).json({
        error: 'Authentication required',
        code: 'auth_required',
      });
      return;
    }
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const filtered = filterGadgets(q);
    res.json({ version: versions.spa.version, total: filtered.length, items: filtered });
  });

  router.get('/spa/api/item/:id', (req: Request, res: Response) => {
    const effectiveVersion = resolveSpaApiVersion(req);
    if (effectiveVersion === 'v4') {
      res.json({ version: effectiveVersion, item: null });
      return;
    }
    const item = LAB_GADGETS.find((g) => g.id === req.params.id);
    if (!item) {
      res.status(404).json({ version: effectiveVersion, item: null, error: 'Gadget not found' });
      return;
    }
    res.json({ version: effectiveVersion, item });
  });

  router.get('/spa', (_req: Request, res: Response) => {
    res.type('html').send(renderSpaShellHtml(versions.spa.version, { mode: 'list' }));
  });

  router.get('/spa/search', (req: Request, res: Response) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    res.type('html').send(renderSpaShellHtml(versions.spa.version, { mode: 'search', query: q }));
  });

  router.get('/spa/item/:id', (req: Request, res: Response) => {
    res.type('html').send(
      renderSpaShellHtml(versions.spa.version, { mode: 'detail', itemId: req.params.id }),
    );
  });

  router.get('/auth/login', (_req: Request, res: Response) => {
    res.type('html').send(renderAuthLoginHtml());
  });

  router.post(
    '/auth/login',
    express.urlencoded({ extended: false }),
    (_req: Request, res: Response) => {
      res.setHeader(
        'Set-Cookie',
        `${LAB_AUTH_COOKIE_NAME}=${LAB_AUTH_COOKIE_VALUE}; Path=/lab/auth; HttpOnly; SameSite=Lax`,
      );
      res.redirect(302, '/lab/auth');
    },
  );

  router.get('/auth/api/items', (req: Request, res: Response) => {
    if (!hasValidLabSession(req)) {
      res.status(401).json({
        error: 'Authentication required',
        code: 'auth_expired',
      });
      return;
    }
    res.json({ items: LAB_AUTH_ITEMS });
  });

  router.get('/auth', (req: Request, res: Response) => {
    if (!hasValidLabSession(req)) {
      res.redirect(302, '/lab/auth/login');
      return;
    }
    res.type('html').send(renderAuthCatalogHtml(LAB_AUTH_ITEMS));
  });

  return {
    router,
    getLabState,
    getSiteState,
    setLabVersion,
    getLabRawHtml,
  };
}
