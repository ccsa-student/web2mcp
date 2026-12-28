import type { LabVersionInfo } from '../../shared/types.js';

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

export interface LabAuthItem {
  id: string;
  title: string;
  tier: string;
  price: number;
  priceText: string;
  summary: string;
}

export interface PaginationOptions {
  page: number;
  totalPages: number;
  basePath: string;
  query?: string;
}

export const SHOP_PAGE_SIZE = 10;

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

export function svgThumb(label: string, bg: string, accent: string): string {
  const safe = label.replace(/[<>&"']/g, '');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="160" viewBox="0 0 240 160"><rect width="240" height="160" rx="12" fill="${bg}"/><circle cx="195" cy="40" r="24" fill="${accent}" opacity="0.28"/><rect x="20" y="68" width="140" height="10" rx="5" fill="${accent}" opacity="0.75"/><text x="20" y="106" fill="#f8fafc" font-family="system-ui,sans-serif" font-size="16" font-weight="600">${safe}</text></svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

export function escapeHtml(value: string): string {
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

export const LAB_AUTH_ITEMS: LabAuthItem[] = [
  {
    id: 'vault-401',
    title: 'Enterprise Telemetry Feed',
    tier: 'Private',
    price: 499.0,
    priceText: '$499.00',
    summary: 'Real-time anonymized operational metrics stream for licensed workspaces.',
  },
  {
    id: 'vault-402',
    title: 'Compliance Audit Export',
    tier: 'Protected',
    price: 299.0,
    priceText: '$299.00',
    summary: 'Signed monthly SOC-ready ledger bundles generated per tenant account.',
  },
  {
    id: 'vault-403',
    title: 'Internal Benchmark Suite',
    tier: 'Private',
    price: 189.0,
    priceText: '$189.00',
    summary: 'Curated latency and throughput baselines restricted to signed-in members.',
  },
  {
    id: 'vault-404',
    title: 'Dedicated Replay Snapshot',
    tier: 'Protected',
    price: 149.0,
    priceText: '$149.00',
    summary: 'Historical schema drift captures preserved for regression testing.',
  },
];
