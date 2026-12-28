import { Router, type Request, type Response } from 'express';
import type { LabSite, LabSiteState, LabVersion, LabVersionInfo } from '../../shared/types.js';

export type { LabSite };

export interface LabProduct {
  id: string;
  title: string;
  price: number;
  priceText: string;
  rating: number;
  category: string;
  stock: string;
  description: string;
  image: string;
  url: string;
}

export interface LabJob {
  id: string;
  title: string;
  company: string;
  location: string;
  salary: string;
  tags: string[];
  posted: string;
  description: string;
  url: string;
}

export interface LabGadget {
  id: string;
  title: string;
  price: number;
  priceText: string;
  category: string;
  rating: number;
  description: string;
  url: string;
}

export const LAB_VERSIONS: LabVersionInfo[] = [
  {
    version: 'v1',
    label: 'v1 Baseline',
    description: 'Clean semantic HTML with stable class names and JSON-LD detail pages.',
  },
  {
    version: 'v2',
    label: 'v2 Hashed Classes',
    description: 'CSS-in-JS hashed class names and extra nested wrapper divs.',
  },
  {
    version: 'v3',
    label: 'v3 Structural Rewrite',
    description: 'Tag and layout rewrite (cards -> table, table -> card grid) with reordered fields.',
  },
  {
    version: 'v4',
    label: 'v4 Maintenance Page',
    description: 'Scheduled maintenance page with no catalog items (honest failure test).',
  },
];

function svgThumb(label: string, bg: string, accent: string): string {
  const safe = label.replace(/[<>&"']/g, '');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="160" viewBox="0 0 240 160"><rect width="240" height="160" rx="12" fill="${bg}"/><circle cx="195" cy="40" r="24" fill="${accent}" opacity="0.28"/><rect x="20" y="68" width="140" height="10" rx="5" fill="${accent}" opacity="0.75"/><text x="20" y="106" fill="#f8fafc" font-family="system-ui,sans-serif" font-size="16" font-weight="600">${safe}</text></svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export const LAB_PRODUCTS: LabProduct[] = [
  {
    id: 'prod-101',
    title: 'Alpine Carbon Trekking Poles',
    price: 129.99,
    priceText: '$129.99',
    rating: 4.8,
    category: 'Hiking',
    stock: 'In Stock',
    description: 'Ultralight folding carbon fiber poles with cork grips and tungsten carbide tips.',
    image: svgThumb('Trekking Poles', '#0f172a', '#38bdf8'),
    url: '/lab/shop/item/prod-101',
  },
  {
    id: 'prod-102',
    title: 'Merino Ridge Base Layer',
    price: 84.5,
    priceText: '$84.50',
    rating: 4.9,
    category: 'Apparel',
    stock: 'In Stock',
    description: 'Breathable 200gsm merino wool long-sleeve shirt for cold-weather layering.',
    image: svgThumb('Merino Layer', '#1e293b', '#10b981'),
    url: '/lab/shop/item/prod-102',
  },
  {
    id: 'prod-103',
    title: 'Titanium Camp Stove Mini',
    price: 58.0,
    priceText: '$58.00',
    rating: 4.7,
    category: 'Camping',
    stock: 'In Stock',
    description: 'Compact 45g backpacking burner with piezo ignition and wind-resistant flame.',
    image: svgThumb('Camp Stove', '#172554', '#f59e0b'),
    url: '/lab/shop/item/prod-103',
  },
  {
    id: 'prod-104',
    title: 'Summit 35L Waterproof Pack',
    price: 179.0,
    priceText: '$179.00',
    rating: 4.6,
    category: 'Packs',
    stock: 'Low Stock',
    description: 'Seam-taped ripstop roll-top pack with ventilated back panel and hydration sleeve.',
    image: svgThumb('Summit Pack', '#0f172a', '#a78bfa'),
    url: '/lab/shop/item/prod-104',
  },
  {
    id: 'prod-105',
    title: 'Aurora Rechargeable Headlamp',
    price: 49.95,
    priceText: '$49.95',
    rating: 4.8,
    category: 'Lighting',
    stock: 'In Stock',
    description: '450-lumen USB-C headlamp featuring red night mode and IPX7 weather sealing.',
    image: svgThumb('Headlamp', '#1e1b4b', '#fbbf24'),
    url: '/lab/shop/item/prod-105',
  },
  {
    id: 'prod-106',
    title: 'Glacier Insulated Flask 1L',
    price: 38.0,
    priceText: '$38.00',
    rating: 4.5,
    category: 'Hydration',
    stock: 'In Stock',
    description: 'Double-wall stainless vacuum bottle keeping drinks cold 36 hours or hot 18 hours.',
    image: svgThumb('Glacier Flask', '#0c4a6e', '#22d3ee'),
    url: '/lab/shop/item/prod-106',
  },
  {
    id: 'prod-107',
    title: 'Fjord 2-Person Ultralight Tent',
    price: 329.0,
    priceText: '$329.00',
    rating: 4.9,
    category: 'Camping',
    stock: 'In Stock',
    description: 'Three-season double-wall shelter with DAC featherlight poles and dual vestibules.',
    image: svgThumb('Fjord Tent', '#064e3b', '#34d399'),
    url: '/lab/shop/item/prod-107',
  },
  {
    id: 'prod-108',
    title: 'Tundra Down Sleeping Quilt',
    price: 259.5,
    priceText: '$259.50',
    rating: 4.8,
    category: 'Sleep',
    stock: 'Low Stock',
    description: '850-fill hydrophobic goose down quilt rated to 20F with pad attachment straps.',
    image: svgThumb('Down Quilt', '#312e81', '#818cf8'),
    url: '/lab/shop/item/prod-108',
  },
  {
    id: 'prod-109',
    title: 'Cairn GPS Trail Watch',
    price: 289.99,
    priceText: '$289.99',
    rating: 4.7,
    category: 'Electronics',
    stock: 'In Stock',
    description: 'Multi-band satellite watch with barometric altimeter and 40-hour tracking battery.',
    image: svgThumb('GPS Watch', '#18181b', '#f43f5e'),
    url: '/lab/shop/item/prod-109',
  },
  {
    id: 'prod-110',
    title: 'Granite Approach Trail Shoes',
    price: 144.0,
    priceText: '$144.00',
    rating: 4.6,
    category: 'Footwear',
    stock: 'In Stock',
    description: 'Sticky rubber lug outsole with rock plate protection and quick-drain mesh upper.',
    image: svgThumb('Trail Shoes', '#27272a', '#fb923c'),
    url: '/lab/shop/item/prod-110',
  },
];

export const LAB_PRODUCTS_PAGE_2: LabProduct[] = [
  {
    id: 'prod-111',
    title: 'Bivouac Titanium Mug 750ml',
    price: 42.0,
    priceText: '$42.00',
    rating: 4.7,
    category: 'Kitchen',
    stock: 'In Stock',
    description: 'Single-wall ultralight cooking mug with folding wire handles and mesh sack.',
    image: svgThumb('Titanium Mug', '#1e293b', '#94a3b8'),
    url: '/lab/shop/item/prod-111',
  },
  {
    id: 'prod-112',
    title: 'Cascade Rain Shell Jacket',
    price: 219.0,
    priceText: '$219.00',
    rating: 4.8,
    category: 'Apparel',
    stock: 'In Stock',
    description: 'Three-layer waterproof alpine jacket with underarm vents and helmet hood.',
    image: svgThumb('Rain Shell', '#0c4a6e', '#38bdf8'),
    url: '/lab/shop/item/prod-112',
  },
  {
    id: 'prod-113',
    title: 'Ridge Ultralight Camp Chair',
    price: 98.5,
    priceText: '$98.50',
    rating: 4.6,
    category: 'Furniture',
    stock: 'Low Stock',
    description: 'Packable shock-cord aluminum chair weighing 510g for backcountry breaks.',
    image: svgThumb('Camp Chair', '#14532d', '#4ade80'),
    url: '/lab/shop/item/prod-113',
  },
  {
    id: 'prod-114',
    title: 'Solstice Merino Beanie',
    price: 32.0,
    priceText: '$32.00',
    rating: 4.7,
    category: 'Apparel',
    stock: 'In Stock',
    description: 'Double-knit breathable wool cap suited for chilly ridge traverses.',
    image: svgThumb('Merino Beanie', '#3b0764', '#c084fc'),
    url: '/lab/shop/item/prod-114',
  },
  {
    id: 'prod-115',
    title: 'Kestrel Bear Canister 9L',
    price: 79.95,
    priceText: '$79.95',
    rating: 4.5,
    category: 'Storage',
    stock: 'In Stock',
    description: 'Rigid polycarbonate food vault approved for alpine park backcountry routes.',
    image: svgThumb('Bear Canister', '#431407', '#fb923c'),
    url: '/lab/shop/item/prod-115',
  },
  {
    id: 'prod-116',
    title: 'Horizon Microfiber Camp Towel',
    price: 24.0,
    priceText: '$24.00',
    rating: 4.4,
    category: 'Essentials',
    stock: 'In Stock',
    description: 'Quick-dry compact travel towel with snap loop and ventilated pouch.',
    image: svgThumb('Camp Towel', '#164e63', '#22d3ee'),
    url: '/lab/shop/item/prod-116',
  },
];

export const ALL_LAB_PRODUCTS: LabProduct[] = [...LAB_PRODUCTS, ...LAB_PRODUCTS_PAGE_2];

const SHOP_PAGE_SIZE = 10;

export const LAB_JOBS: LabJob[] = [
  {
    id: 'role-201',
    title: 'Senior TypeScript Platform Engineer',
    company: 'Northwind Cloud',
    location: 'London, UK (Hybrid)',
    salary: '$145,000 - $170,000',
    tags: ['TypeScript', 'Node.js', 'MCP', 'Distributed Systems'],
    posted: '2026-12-26',
    description: 'Build reliable developer APIs, tool execution sandboxes, and observability pipelines.',
    url: '/lab/jobs/role/role-201',
  },
  {
    id: 'role-202',
    title: 'Staff Frontend Architect',
    company: 'Helios Analytics',
    location: 'Remote (EU/UK)',
    salary: '$165,000 - $195,000',
    tags: ['React', 'Vite', 'Design Systems', 'Accessibility'],
    posted: '2026-12-25',
    description: 'Lead interactive workspace architecture and real-time data exploration surfaces.',
    url: '/lab/jobs/role/role-202',
  },
  {
    id: 'role-203',
    title: 'Applied AI Systems Engineer',
    company: 'VectorForge Labs',
    location: 'San Francisco, CA',
    salary: '$180,000 - $220,000',
    tags: ['Python', 'TypeScript', 'LLMs', 'Evals'],
    posted: '2026-12-24',
    description: 'Design deterministic guardrails, automated eval harnesses, and agent tool integrations.',
    url: '/lab/jobs/role/role-203',
  },
  {
    id: 'role-204',
    title: 'Browser Automation Engineer',
    company: 'RelayData',
    location: 'Remote (Global)',
    salary: '$125,000 - $155,000',
    tags: ['Playwright', 'Chromium', 'Scraping', 'Node.js'],
    posted: '2026-12-23',
    description: 'Maintain resilient DOM extraction pipelines and structured data normalizers.',
    url: '/lab/jobs/role/role-204',
  },
  {
    id: 'role-205',
    title: 'Security & Reliability Engineer',
    company: 'HarborPay',
    location: 'New York, NY',
    salary: '$160,000 - $185,000',
    tags: ['AppSec', 'Kubernetes', 'Go', 'Zero Trust'],
    posted: '2026-12-22',
    description: 'Harden egress proxies, SSRF defenses, secrets management, and incident response.',
    url: '/lab/jobs/role/role-205',
  },
  {
    id: 'role-206',
    title: 'API Developer Experience Engineer',
    company: 'OpenSpec Systems',
    location: 'Berlin, DE (Hybrid)',
    salary: '$115,000 - $138,000',
    tags: ['OpenAPI', 'SDKs', 'CLI', 'TypeScript'],
    posted: '2026-12-21',
    description: 'Craft OpenAPI generators, typed client SDKs, and crisp interactive documentation.',
    url: '/lab/jobs/role/role-206',
  },
  {
    id: 'role-207',
    title: 'Data Platform Engineer',
    company: 'Fjord Telemetry',
    location: 'Oslo, NO (Remote)',
    salary: '$130,000 - $155,000',
    tags: ['SQL', 'Streaming', 'Rust', 'Parquet'],
    posted: '2026-12-20',
    description: 'Process high-throughput telemetry streams and power low-latency analytics queries.',
    url: '/lab/jobs/role/role-207',
  },
  {
    id: 'role-208',
    title: 'Product Engineer (Full-Stack)',
    company: 'Beacon Studio',
    location: 'Durham, UK (Hybrid)',
    salary: '$95,000 - $120,000',
    tags: ['React', 'Express', 'PostgreSQL', 'Tailwind'],
    posted: '2026-12-19',
    description: 'Ship end-to-end workflow tools with tight feedback loops and crisp UX polish.',
    url: '/lab/jobs/role/role-208',
  },
  {
    id: 'role-209',
    title: 'Infrastructure Automation Lead',
    company: 'Stratos Compute',
    location: 'Dublin, IE',
    salary: '$150,000 - $175,000',
    tags: ['Terraform', 'Linux', 'CI/CD', 'Observability'],
    posted: '2026-12-18',
    description: 'Automate multi-region deployments, canary verification, and synthetic monitoring.',
    url: '/lab/jobs/role/role-209',
  },
  {
    id: 'role-210',
    title: 'Quality Engineering Specialist',
    company: 'Meridian QA',
    location: 'Remote (UK/US)',
    salary: '$105,000 - $130,000',
    tags: ['Vitest', 'E2E', 'Contract Testing', 'TypeScript'],
    posted: '2026-12-17',
    description: 'Build contract validation suites, chaos simulations, and mutation testing labs.',
    url: '/lab/jobs/role/role-210',
  },
];

export const LAB_GADGETS: LabGadget[] = [
  {
    id: 'gad-301',
    title: 'Pulse ANC Wireless Headphones',
    price: 249.0,
    priceText: '$249.00',
    category: 'Audio',
    rating: 4.8,
    description: 'Adaptive noise cancellation with 40-hour battery life and spatial sound tuning.',
    url: '/lab/spa/item/gad-301',
  },
  {
    id: 'gad-302',
    title: 'Kinetix 75% Mechanical Keyboard',
    price: 159.0,
    priceText: '$159.00',
    category: 'Peripherals',
    rating: 4.9,
    description: 'Gasket-mounted hot-swap wireless keyboard with lubricated tactile switches.',
    url: '/lab/spa/item/gad-302',
  },
  {
    id: 'gad-303',
    title: 'Velo 4K Webcam Pro',
    price: 134.5,
    priceText: '$134.50',
    category: 'Video',
    rating: 4.6,
    description: 'Sony STARVIS sensor webcam delivering crisp 4K30 HDR and dual beam microphones.',
    url: '/lab/spa/item/gad-303',
  },
  {
    id: 'gad-304',
    title: 'Flux GaN 140W USB-C Charger',
    price: 89.99,
    priceText: '$89.99',
    category: 'Power',
    rating: 4.7,
    description: 'Pocket-sized three-port PD 3.1 power adapter with active thermal management.',
    url: '/lab/spa/item/gad-304',
  },
  {
    id: 'gad-305',
    title: 'Nova Thunderbolt 4 Dock',
    price: 219.0,
    priceText: '$219.00',
    category: 'Accessories',
    rating: 4.8,
    description: 'Eleven-port desktop hub supporting dual 4K displays, 2.5GbE, and 96W host charging.',
    url: '/lab/spa/item/gad-305',
  },
  {
    id: 'gad-306',
    title: 'Orbit E-Ink Note Tablet',
    price: 399.0,
    priceText: '$399.00',
    category: 'Tablets',
    rating: 4.7,
    description: 'Paper-feel 10.3-inch monochrome canvas with low-latency stylus and cloud sync.',
    url: '/lab/spa/item/gad-306',
  },
  {
    id: 'gad-307',
    title: 'Halo Portable NVMe SSD 2TB',
    price: 179.95,
    priceText: '$179.95',
    category: 'Storage',
    rating: 4.9,
    description: 'Rugged aluminum USB4 solid-state drive pushing 3200 MB/s sequential reads.',
    url: '/lab/spa/item/gad-307',
  },
  {
    id: 'gad-308',
    title: 'Prism OLED Portable Monitor',
    price: 329.0,
    priceText: '$329.00',
    category: 'Displays',
    rating: 4.8,
    description: 'Slim 15.6-inch OLED travel display with 100% DCI-P3 color and single-cable USB-C.',
    url: '/lab/spa/item/gad-308',
  },
  {
    id: 'gad-309',
    title: 'Signal Wi-Fi 7 Mesh Router',
    price: 279.0,
    priceText: '$279.00',
    category: 'Networking',
    rating: 4.6,
    description: 'Tri-band wireless mesh node with 10GbE uplink and automated channel optimization.',
    url: '/lab/spa/item/gad-309',
  },
  {
    id: 'gad-310',
    title: 'Drift Precision Trackball Mouse',
    price: 94.0,
    priceText: '$94.00',
    category: 'Peripherals',
    rating: 4.5,
    description: 'Ergonomic sculpted thumb trackball featuring adjustable tilt angle and dual Bluetooth.',
    url: '/lab/spa/item/gad-310',
  },
];

const LAB_PAGE_STYLE = `
<style>
  :root { color-scheme: dark; }
  body { font-family: system-ui, -apple-system, sans-serif; background: #09090b; color: #e4e4e7; margin: 0; padding: 24px; line-height: 1.5; }
  .lab-shell { max-width: 1120px; margin: 0 auto; }
  .lab-header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 16px; border-bottom: 1px solid #27272a; padding-bottom: 16px; margin-bottom: 24px; }
  .lab-brand { font-size: 22px; font-weight: 700; color: #fafafa; text-decoration: none; }
  .lab-badge { display: inline-block; font-size: 12px; font-weight: 600; padding: 3px 10px; border-radius: 999px; background: #18181b; border: 1px solid #3f3f46; color: #a1a1aa; }
  .search-form { display: flex; gap: 8px; }
  .search-form input { background: #18181b; border: 1px solid #3f3f46; color: #fafafa; padding: 8px 12px; border-radius: 8px; min-width: 220px; }
  .search-form button { background: #10b981; color: #052e16; border: 0; padding: 8px 14px; border-radius: 8px; font-weight: 600; cursor: pointer; }
  .product-grid, .Grid_list__v3k7m, .openings-feed, .gadget-grid, .SpaGrid_list__v8n3q { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 16px; }
  .product-card, .Card_root__x9f2a, .role-tile, .gadget-card, .GCard_root__x2p9a { background: #18181b; border: 1px solid #27272a; border-radius: 12px; padding: 14px; display: flex; flex-direction: column; gap: 8px; }
  .product-image, .Media_img__q5n8r { width: 100%; height: 140px; object-fit: contain; border-radius: 8px; background: #0f172a; padding: 6px; box-sizing: border-box; }
  a { color: #38bdf8; text-decoration: none; }
  a:hover { text-decoration: underline; }
  table { width: 100%; border-collapse: collapse; background: #18181b; border: 1px solid #27272a; border-radius: 12px; overflow: hidden; }
  th, td { text-align: left; padding: 12px; border-bottom: 1px solid #27272a; vertical-align: top; }
  th { font-size: 12px; text-transform: uppercase; letter-spacing: 0.05em; color: #a1a1aa; background: #111114; }
  .price-tag, .PriceTag_amt__p7z1, .gadget-price, .GPrice_amt__p3z9, strong[data-cost] { color: #34d399; font-weight: 700; }
  .pagination { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-top: 24px; padding-top: 16px; border-top: 1px solid #27272a; }
  .pagination a { display: inline-block; padding: 8px 14px; border-radius: 8px; border: 1px solid #3f3f46; background: #18181b; color: #38bdf8; font-weight: 600; }
  .pagination-info { font-size: 13px; color: #a1a1aa; }
  .maintenance-box { max-width: 560px; margin: 72px auto; padding: 32px; background: #18181b; border: 1px solid #7f1d1d; border-radius: 16px; text-align: center; }
</style>
`;

function wrapPage(title: string, version: LabVersion, heading: string, searchAction: string, query: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="description" content="${escapeHtml(title)} - web2mcp Drift Lab (${version})" />
  <meta property="og:title" content="${escapeHtml(title)}" />
  <meta property="og:type" content="website" />
  <title>${escapeHtml(title)}</title>
  ${LAB_PAGE_STYLE}
</head>
<body>
  <div class="lab-shell">
    <header class="lab-header">
      <div>
        <a class="lab-brand" href="${searchAction.replace(/\/search$/, '')}">${escapeHtml(heading)}</a>
        <span class="lab-badge" data-lab-version="${version}">Drift Lab · ${version}</span>
      </div>
      <form class="search-form" action="${searchAction}" method="GET">
        <input type="search" name="q" value="${escapeHtml(query)}" placeholder="Search..." aria-label="Search catalog" />
        <button type="submit">Search</button>
      </form>
    </header>
    <main>
      ${body}
    </main>
  </div>
</body>
</html>`;
}

function renderMaintenancePage(site: LabSite): string {
  const name =
    site === 'shop'
      ? 'Northstar Gear Store'
      : site === 'jobs'
        ? 'Beacon Tech Jobs'
        : 'Pulse Tech Hub';
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(name)} — Scheduled Maintenance</title>
  ${LAB_PAGE_STYLE}
</head>
<body>
  <main class="maintenance-box" role="status" aria-live="polite">
    <h1>We'll be right back</h1>
    <p>${escapeHtml(name)} is currently undergoing scheduled maintenance.</p>
    <p>Please check back shortly once our database upgrade is complete.</p>
  </main>
</body>
</html>`;
}

export interface PaginationOptions {
  page: number;
  totalPages: number;
  basePath: string;
  query?: string;
}

function renderPaginationNav(pagination?: PaginationOptions): string {
  if (!pagination || pagination.totalPages <= 1) return '';
  const { page, totalPages, basePath, query } = pagination;
  const buildHref = (targetPage: number): string => {
    const params = new URLSearchParams();
    if (query) params.set('q', query);
    params.set('page', String(targetPage));
    return `${basePath}?${params.toString()}`;
  };
  const prevLink =
    page > 1
      ? `<a class="pagination-prev" rel="prev" href="${escapeHtml(buildHref(page - 1))}">Previous Page</a>`
      : '<span></span>';
  const nextLink =
    page < totalPages
      ? `<a class="pagination-next" rel="next" href="${escapeHtml(buildHref(page + 1))}">Next Page</a>`
      : '<span></span>';
  return `<nav class="pagination" aria-label="Pagination">${prevLink}<span class="pagination-info">Page ${page} of ${totalPages}</span>${nextLink}</nav>`;
}

export function renderShopListHtml(
  version: LabVersion,
  products: LabProduct[],
  query = '',
  pagination?: PaginationOptions,
): string {
  if (version === 'v4') {
    return renderMaintenancePage('shop');
  }

  let body = '';
  if (version === 'v1') {
    const cards = products
      .map(
        (p) => `<article class="product-card" data-product-id="${escapeHtml(p.id)}">
  <img class="product-image" src="${escapeHtml(p.image)}" alt="${escapeHtml(p.title)}" />
  <h2 class="product-title"><a class="product-link" href="${escapeHtml(p.url)}">${escapeHtml(p.title)}</a></h2>
  <div class="product-price">${escapeHtml(p.priceText)}</div>
  <span class="product-rating">${p.rating.toFixed(1)}</span>
  <span class="product-category">${escapeHtml(p.category)}</span>
  <span class="product-stock">${escapeHtml(p.stock)}</span>
  <p class="product-description">${escapeHtml(p.description)}</p>
</article>`,
      )
      .join('\n');
    body = `<section class="product-grid" aria-label="Products">\n${cards}\n</section>`;
  } else if (version === 'v2') {
    const cards = products
      .map(
        (p) => `<div class="Card_root__x9f2a" data-sku="${escapeHtml(p.id)}">
  <div class="Frame_wrap__j2p4k">
    <div class="Media_box__h8v3c">
      <img class="Media_img__q5n8r" src="${escapeHtml(p.image)}" alt="${escapeHtml(p.title)}" />
    </div>
    <div class="Body_inner__n5t1w">
      <div class="Title_row__l9r6x">
        <h2 class="Heading_title__k3m8q"><a class="Link_item__u4m2z" href="${escapeHtml(p.url)}">${escapeHtml(p.title)}</a></h2>
      </div>
      <div class="PriceWrap_blk__d3s7y">
        <div class="PriceTag_amt__p7z1" aria-label="Price">${escapeHtml(p.priceText)}</div>
      </div>
      <div class="Meta_strip__a6c9e">
        <span class="Meta_rating__w4v9" aria-label="Rating">${p.rating.toFixed(1)}</span>
        <span class="Badge_cat__t8r2" aria-label="Category">${escapeHtml(p.category)}</span>
        <span class="Stock_lbl__m2n5" aria-label="Availability">${escapeHtml(p.stock)}</span>
      </div>
      <div class="Copy_wrap__r1f8q">
        <p class="Copy_desc__y6k3">${escapeHtml(p.description)}</p>
      </div>
    </div>
  </div>
</div>`,
      )
      .join('\n');
    body = `<div class="Grid_outer__z8w2p"><div class="Grid_list__v3k7m" aria-label="Product catalog">\n${cards}\n</div></div>`;
  } else {
    const rows = products
      .map(
        (p) => `<tr class="row-item" data-catalog-entry="${escapeHtml(p.id)}">
  <td data-col="category"><em class="tag-dept">${escapeHtml(p.category)}</em></td>
  <td data-col="price"><strong data-cost="true">${escapeHtml(p.priceText)}</strong></td>
  <td data-col="title">
    <a class="entry-anchor" href="${escapeHtml(p.url)}"><span data-field="name">${escapeHtml(p.title)}</span></a>
    <div class="entry-summary">${escapeHtml(p.description)}</div>
  </td>
  <td data-col="rating"><span data-score="true">${p.rating.toFixed(1)}</span></td>
  <td data-col="stock"><span data-availability="true">${escapeHtml(p.stock)}</span></td>
  <td data-col="thumb"><img src="${escapeHtml(p.image)}" alt="${escapeHtml(p.title)}" width="96" height="64" /></td>
</tr>`,
      )
      .join('\n');
    body = `<table class="catalog-table" aria-label="Catalog Table">
  <thead><tr><th>Category</th><th>Price</th><th>Product</th><th>Rating</th><th>Stock</th><th>Preview</th></tr></thead>
  <tbody data-region="catalog-rows">
${rows}
  </tbody>
</table>`;
  }

  body += `\n${renderPaginationNav(pagination)}`;

  return wrapPage(
    query ? `Northstar Gear Store — Search: ${query}` : 'Northstar Gear Store',
    version,
    'Northstar Gear Store',
    '/lab/shop/search',
    query,
    body,
  );
}

export function renderShopDetailHtml(version: LabVersion, product: LabProduct): string {
  if (version === 'v4') {
    return renderMaintenancePage('shop');
  }

  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'Product',
    sku: product.id,
    name: product.title,
    description: product.description,
    category: product.category,
    image: product.image,
    offers: {
      '@type': 'Offer',
      price: product.price,
      priceCurrency: 'USD',
      availability:
        product.stock === 'In Stock'
          ? 'https://schema.org/InStock'
          : 'https://schema.org/LimitedAvailability',
      url: product.url,
    },
    aggregateRating: {
      '@type': 'AggregateRating',
      ratingValue: product.rating,
      reviewCount: 42,
    },
  };

  const body = `<article class="${version === 'v2' ? 'Detail_root__p9x3k' : 'product-detail'}" data-product-id="${escapeHtml(product.id)}">
  <p><a href="/lab/shop">&larr; Back to catalog</a></p>
  <img class="product-image" style="max-width:360px;height:auto;" src="${escapeHtml(product.image)}" alt="${escapeHtml(product.title)}" />
  <h1 class="detail-title">${escapeHtml(product.title)}</h1>
  <div class="price-tag">${escapeHtml(product.priceText)}</div>
  <div class="detail-meta">
    <span class="detail-rating">${product.rating.toFixed(1)}</span> ·
    <span class="detail-category">${escapeHtml(product.category)}</span> ·
    <span class="detail-stock">${escapeHtml(product.stock)}</span>
  </div>
  <p class="detail-description">${escapeHtml(product.description)}</p>
</article>
<script type="application/ld+json">${JSON.stringify(jsonLd)}</script>`;

  return wrapPage(
    `${product.title} — Northstar Gear Store`,
    version,
    'Northstar Gear Store',
    '/lab/shop/search',
    '',
    body,
  );
}

export function renderJobsListHtml(version: LabVersion, jobs: LabJob[], query = ''): string {
  if (version === 'v4') {
    return renderMaintenancePage('jobs');
  }

  let body = '';
  if (version === 'v1') {
    const rows = jobs
      .map(
        (j) => `<tr class="job-row" data-role-id="${escapeHtml(j.id)}">
  <td class="job-title"><a class="job-link" href="${escapeHtml(j.url)}">${escapeHtml(j.title)}</a></td>
  <td class="job-company">${escapeHtml(j.company)}</td>
  <td class="job-location">${escapeHtml(j.location)}</td>
  <td class="job-salary">${escapeHtml(j.salary)}</td>
  <td class="job-posted">${escapeHtml(j.posted)}</td>
  <td class="job-tags">${escapeHtml(j.tags.join(', '))}</td>
</tr>`,
      )
      .join('\n');
    body = `<table class="jobs-table" aria-label="Open Roles">
  <thead><tr><th>Role</th><th>Company</th><th>Location</th><th>Salary</th><th>Posted</th><th>Tags</th></tr></thead>
  <tbody>
${rows}
  </tbody>
</table>`;
  } else if (version === 'v2') {
    const rows = jobs
      .map(
        (j) => `<tr class="Row_entry__b3x9q" data-posting="${escapeHtml(j.id)}">
  <td class="Cell_role__d7k2m"><div class="CellWrap_in__p5v8w"><a class="Role_link__q2z4n" href="${escapeHtml(j.url)}">${escapeHtml(j.title)}</a></div></td>
  <td class="Cell_org__f9m1c"><span class="Org_lbl__t6h3r" aria-label="Company">${escapeHtml(j.company)}</span></td>
  <td class="Cell_loc__k4s7p"><span class="Loc_lbl__v8n2j" aria-label="Location">${escapeHtml(j.location)}</span></td>
  <td class="Cell_pay__x1w5d"><span class="Pay_amt__r3q9b" aria-label="Salary">${escapeHtml(j.salary)}</span></td>
  <td class="Cell_dt__m7c4l"><time datetime="${escapeHtml(j.posted)}">${escapeHtml(j.posted)}</time></td>
  <td class="Cell_tags__y2b8k"><div class="Tag_list__w9d1s">${escapeHtml(j.tags.join(', '))}</div></td>
</tr>`,
      )
      .join('\n');
    body = `<div class="TableWrap_out__n8k5v"><table class="Table_root__h4j2m" aria-label="Job postings">
  <thead><tr><th>Role</th><th>Company</th><th>Location</th><th>Salary</th><th>Posted</th><th>Tags</th></tr></thead>
  <tbody class="TableBody_list__c3p7x">
${rows}
  </tbody>
</table></div>`;
  } else {
    const cards = jobs
      .map(
        (j) => `<article class="role-tile" data-opening="${escapeHtml(j.id)}">
  <div class="tile-top">
    <strong data-comp="true" class="price-tag">${escapeHtml(j.salary)}</strong>
    <time datetime="${escapeHtml(j.posted)}" class="tile-date">${escapeHtml(j.posted)}</time>
  </div>
  <h3 class="tile-heading"><a class="apply-link" href="${escapeHtml(j.url)}">${escapeHtml(j.title)}</a></h3>
  <div class="tile-meta">
    <span data-place="true" class="tile-location">${escapeHtml(j.location)}</span> ·
    <span data-org="true" class="tile-company">${escapeHtml(j.company)}</span>
  </div>
  <p class="tile-skills">${escapeHtml(j.tags.join(', '))}</p>
</article>`,
      )
      .join('\n');
    body = `<section class="openings-feed" aria-label="Open Positions">\n${cards}\n</section>`;
  }

  return wrapPage(
    query ? `Beacon Tech Jobs — Search: ${query}` : 'Beacon Tech Jobs',
    version,
    'Beacon Tech Jobs',
    '/lab/jobs/search',
    query,
    body,
  );
}

export function renderJobsDetailHtml(version: LabVersion, job: LabJob): string {
  if (version === 'v4') {
    return renderMaintenancePage('jobs');
  }

  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'JobPosting',
    identifier: job.id,
    title: job.title,
    description: job.description,
    datePosted: job.posted,
    hiringOrganization: {
      '@type': 'Organization',
      name: job.company,
    },
    jobLocation: {
      '@type': 'Place',
      address: job.location,
    },
    baseSalary: job.salary,
    skills: job.tags.join(', '),
  };

  const body = `<article class="${version === 'v2' ? 'JobDetail_root__v4x8m' : 'job-detail'}" data-role-id="${escapeHtml(job.id)}">
  <p><a href="/lab/jobs">&larr; Back to roles</a></p>
  <h1 class="detail-title">${escapeHtml(job.title)}</h1>
  <div class="detail-company">${escapeHtml(job.company)}</div>
  <div class="detail-location">${escapeHtml(job.location)}</div>
  <div class="price-tag">${escapeHtml(job.salary)}</div>
  <time datetime="${escapeHtml(job.posted)}">${escapeHtml(job.posted)}</time>
  <p class="detail-description">${escapeHtml(job.description)}</p>
  <p class="detail-tags">${escapeHtml(job.tags.join(', '))}</p>
</article>
<script type="application/ld+json">${JSON.stringify(jsonLd)}</script>`;

  return wrapPage(
    `${job.title} — Beacon Tech Jobs`,
    version,
    'Beacon Tech Jobs',
    '/lab/jobs/search',
    '',
    body,
  );
}

function buildSpaClientScript(
  mode: 'list' | 'search' | 'detail',
  options: { activeVersion?: LabVersion; forcedVersion?: LabVersion; itemId?: string },
): string {
  const modeLiteral = JSON.stringify(mode);
  const forcedLiteral = JSON.stringify(options.forcedVersion ?? '');
  const activeLiteral = JSON.stringify(options.activeVersion ?? options.forcedVersion ?? 'v1');
  const itemIdLiteral = JSON.stringify(options.itemId ?? '');

  return `<script>
(function () {
  var root = document.getElementById('spa-root');
  if (!root) return;
  var mode = ${modeLiteral};
  var forcedVersion = ${forcedLiteral};
  var activeVersion = ${activeLiteral};
  var itemId = ${itemIdLiteral};

  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        if (attrs[k] !== undefined && attrs[k] !== null) {
          node.setAttribute(k, String(attrs[k]));
        }
      });
    }
    if (children) {
      children.forEach(function (c) {
        if (typeof c === 'string') {
          node.appendChild(document.createTextNode(c));
        } else if (c) {
          node.appendChild(c);
        }
      });
    }
    return node;
  }

  function renderMaintenance() {
    root.innerHTML = '';
    root.appendChild(el('div', { class: 'maintenance-box', role: 'status', 'aria-live': 'polite' }, [
      el('h1', null, ['Scheduled maintenance — back soon']),
      el('p', null, ['Pulse Tech Hub is temporarily unavailable while we complete client upgrades.']),
      el('p', null, ['Please check back shortly.'])
    ]));
  }

  function renderCatalog(items, version) {
    root.innerHTML = '';
    if (version === 'v4') {
      renderMaintenance();
      return;
    }
    if (version === 'v1') {
      var grid = el('section', { class: 'gadget-grid', 'aria-label': 'Gadgets' }, []);
      items.forEach(function (g) {
        grid.appendChild(el('article', { class: 'gadget-card', 'data-gadget-id': g.id }, [
          el('h2', { class: 'gadget-title' }, [el('a', { class: 'gadget-link', href: g.url }, [g.title])]),
          el('div', { class: 'gadget-price' }, [g.priceText]),
          el('span', { class: 'gadget-category' }, [g.category]),
          el('span', { class: 'gadget-rating' }, [Number(g.rating).toFixed(1)]),
          el('p', { class: 'gadget-description' }, [g.description])
        ]));
      });
      root.appendChild(grid);
      return;
    }
    if (version === 'v2') {
      var list = el('div', { class: 'SpaGrid_list__v8n3q', 'aria-label': 'Gadget catalog' }, []);
      items.forEach(function (g) {
        list.appendChild(el('div', { class: 'GCard_root__x2p9a', 'data-item-sku': g.id }, [
          el('div', { class: 'GFrame_wrap__j7r1k' }, [
            el('div', { class: 'GBody_in__n3t5w' }, [
              el('div', { class: 'GTitle_row__l1r8x' }, [
                el('h2', { class: 'GHead_txt__k9m2q' }, [
                  el('a', { class: 'GLink_url__u6m4z', href: g.url }, [g.title])
                ])
              ]),
              el('div', { class: 'GPriceWrap__d8s2y' }, [
                el('div', { class: 'GPrice_amt__p3z9', 'aria-label': 'Price' }, [g.priceText])
              ]),
              el('div', { class: 'GMeta_row__a2c6e' }, [
                el('span', { class: 'GCat_lbl__t5r8', 'aria-label': 'Category' }, [g.category]),
                el('span', { class: 'GRate_val__w7v2', 'aria-label': 'Rating' }, [Number(g.rating).toFixed(1)])
              ]),
              el('div', { class: 'GCopy_box__r4f1q' }, [
                el('p', { class: 'GDesc_txt__y9k5' }, [g.description])
              ])
            ])
          ])
        ]));
      });
      root.appendChild(el('div', { class: 'SpaGrid_out__m4k2p' }, [list]));
      return;
    }
    var tbody = el('tbody', { 'data-region': 'gadget-rows' }, []);
    items.forEach(function (g) {
      tbody.appendChild(el('tr', { class: 'gadget-row', 'data-gadget-entry': g.id }, [
        el('td', { 'data-col': 'category' }, [el('em', { class: 'gadget-dept' }, [g.category])]),
        el('td', { 'data-col': 'price' }, [el('strong', { 'data-cost': 'true' }, [g.priceText])]),
        el('td', { 'data-col': 'title' }, [
          el('a', { class: 'gadget-entry-anchor', href: g.url }, [
            el('span', { 'data-field': 'name' }, [g.title])
          ]),
          el('div', { class: 'gadget-entry-summary' }, [g.description])
        ]),
        el('td', { 'data-col': 'rating' }, [el('span', { 'data-score': 'true' }, [Number(g.rating).toFixed(1)])])
      ]));
    });
    root.appendChild(el('table', { class: 'gadget-table', 'aria-label': 'Gadget Table' }, [
      el('thead', null, [
        el('tr', null, [
          el('th', null, ['Category']),
          el('th', null, ['Price']),
          el('th', null, ['Gadget']),
          el('th', null, ['Rating'])
        ])
      ]),
      tbody
    ]));
  }

  function renderDetail(item, version) {
    root.innerHTML = '';
    if (version === 'v4') {
      renderMaintenance();
      return;
    }
    if (!item) {
      root.appendChild(el('p', null, ['Gadget not found.']));
      return;
    }
    var articleClass = version === 'v2' ? 'GadgetDetail_root__p4x8m' : 'gadget-detail';
    root.appendChild(el('article', { class: articleClass, 'data-gadget-id': item.id }, [
      el('p', null, [el('a', { href: '/lab/spa' }, ['\u2190 Back to catalog'])]),
      el('h1', { class: 'detail-title' }, [item.title]),
      el('div', { class: 'price-tag' }, [item.priceText]),
      el('div', { class: 'detail-meta' }, [
        el('span', { class: 'detail-rating' }, [Number(item.rating).toFixed(1)]),
        ' \u00b7 ',
        el('span', { class: 'detail-category' }, [item.category])
      ]),
      el('p', { class: 'detail-description' }, [item.description])
    ]));
    var ld = el('script', { type: 'application/ld+json' }, [JSON.stringify({
      '@context': 'https://schema.org',
      '@type': 'Product',
      sku: item.id,
      name: item.title,
      description: item.description,
      category: item.category,
      offers: {
        '@type': 'Offer',
        price: item.price,
        priceCurrency: 'USD',
        url: item.url
      },
      aggregateRating: {
        '@type': 'AggregateRating',
        ratingValue: item.rating,
        reviewCount: 28
      }
    })]);
    document.head.appendChild(ld);
  }

  var params = new URLSearchParams(window.location.search);
  var q = mode === 'search' ? (params.get('q') || '').trim() : '';
  if (mode === 'detail') {
    var detailUrl = '/lab/spa/api/item/' + encodeURIComponent(itemId);
    if (forcedVersion) detailUrl += '?version=' + encodeURIComponent(forcedVersion);
    fetch(detailUrl)
      .then(function (r) { return r.json(); })
      .then(function (payload) {
        var ver = forcedVersion || payload.version || 'v1';
        renderDetail(payload.item || null, ver);
      })
      .catch(function () {
        root.textContent = 'Failed to load item.';
      });
    return;
  }

  function normalizeGadgetItem(raw) {
    if (!raw || typeof raw !== 'object') return null;
    var priceValue = raw.price !== undefined ? raw.price : (raw.unit_price !== undefined ? raw.unit_price : raw.cost);
    var numericPrice = Number(priceValue);
    var priceText = raw.priceText || raw.price_text || raw.costText || (Number.isFinite(numericPrice) ? '$' + numericPrice.toFixed(2) : '');
    var ratingValue = raw.rating !== undefined ? raw.rating : (raw.stars !== undefined ? raw.stars : raw.score);
    return {
      id: raw.id || '',
      title: raw.title || raw.headline || raw.name || '',
      price: Number.isFinite(numericPrice) ? numericPrice : 0,
      priceText: priceText,
      category: raw.category || raw.group || raw.sector || '',
      rating: Number.isFinite(Number(ratingValue)) ? Number(ratingValue) : 0,
      description: raw.description || raw.summary || raw.blurb || '',
      url: raw.url || raw.link || raw.href || ''
    };
  }

  function extractCatalogItems(payload) {
    var list = [];
    if (payload && Array.isArray(payload.items)) {
      list = payload.items;
    } else if (payload && payload.payload && Array.isArray(payload.payload.records)) {
      list = payload.payload.records;
    } else if (payload && payload.catalog && Array.isArray(payload.catalog.entries)) {
      list = payload.catalog.entries;
    }
    return list.map(normalizeGadgetItem).filter(Boolean);
  }

  var apiUrl = (forcedVersion || activeVersion) === 'v3'
    ? '/lab/spa/api/v2/items'
    : '/lab/spa/api/catalog';
  var apiParams = new URLSearchParams();
  if (q) apiParams.set('q', q);
  if (forcedVersion) apiParams.set('version', forcedVersion);
  var apiQs = apiParams.toString();
  if (apiQs) apiUrl += '?' + apiQs;

  fetch(apiUrl)
    .then(function (r) { return r.json(); })
    .then(function (payload) {
      var ver = forcedVersion || payload.version || activeVersion || 'v1';
      if (payload && payload.maintenance) {
        renderCatalog([], 'v4');
        return;
      }
      renderCatalog(extractCatalogItems(payload), ver);
    })
    .catch(function () {
      root.textContent = 'Failed to load catalog.';
    });
})();
</script>`;
}

export function renderSpaShellHtml(
  version: LabVersion,
  options: { mode?: 'list' | 'search' | 'detail'; query?: string; forcedVersion?: LabVersion; itemId?: string } = {},
): string {
  const mode = options.mode ?? 'list';
  const query = options.query ?? '';
  const body = `<div id="spa-root" data-spa-mode="${mode}" data-lab-version="${version}"></div>
${buildSpaClientScript(mode, { activeVersion: version, forcedVersion: options.forcedVersion, itemId: options.itemId })}`;
  return wrapPage(
    query ? `Pulse Tech Hub — Search: ${query}` : 'Pulse Tech Hub',
    version,
    'Pulse Tech Hub',
    '/lab/spa/search',
    query,
    body,
  );
}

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

function parsePageParam(raw: unknown): number {
  if (typeof raw !== 'string') return 1;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 1) return 1;
  return parsed;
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
      res.status(404).type('html').send(wrapPage('Not found', versions.shop.version, 'Northstar Gear Store', '/lab/shop/search', '', '<p>Product not found.</p>'));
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
      res.status(404).type('html').send(wrapPage('Not found', versions.jobs.version, 'Beacon Tech Jobs', '/lab/jobs/search', '', '<p>Job role not found.</p>'));
      return;
    }
    res.type('html').send(renderJobsDetailHtml(versions.jobs.version, job));
  });

  function filterGadgets(q: string): LabGadget[] {
    const needle = q.toLowerCase();
    return needle
      ? LAB_GADGETS.filter(
          (g) =>
            g.title.toLowerCase().includes(needle) ||
            g.category.toLowerCase().includes(needle) ||
            g.description.toLowerCase().includes(needle),
        )
      : LAB_GADGETS;
  }

  function resolveSpaApiVersion(req: Request): LabVersion {
    const rawVersion = typeof req.query.version === 'string' ? req.query.version : '';
    return rawVersion === 'v1' || rawVersion === 'v2' || rawVersion === 'v3' || rawVersion === 'v4'
      ? rawVersion
      : versions.spa.version;
  }

  router.get('/spa/api/catalog', (req: Request, res: Response) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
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
    const filtered = filterGadgets(q);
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
    const filtered = filterGadgets(q);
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
    const rawVersion = typeof req.query.version === 'string' ? req.query.version : '';
    const effectiveVersion: LabVersion =
      rawVersion === 'v1' || rawVersion === 'v2' || rawVersion === 'v3' || rawVersion === 'v4'
        ? rawVersion
        : versions.spa.version;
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

  return {
    router,
    getLabState,
    getSiteState,
    setLabVersion,
    getLabRawHtml,
  };
}
