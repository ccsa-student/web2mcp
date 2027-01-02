import type { LabSite, LabVersion } from '../../shared/types.js';
import {
  escapeHtml,
  type LabJob,
  type LabProduct,
  type PaginationOptions,
} from './labFixtures.js';

export const LAB_PAGE_STYLE = `
<style>
  :root { color-scheme: dark; }
  body { font-family: system-ui, -apple-system, sans-serif; background: #09090b; color: #e4e4e7; margin: 0; padding: 24px; line-height: 1.5; }
  .lab-shell { max-width: 1120px; margin: 0 auto; }
  .lab-header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 16px; border-bottom: 1px solid #27272a; padding-bottom: 16px; margin-bottom: 24px; }
  .lab-brand { font-size: 22px; font-weight: 700; color: #fafafa; text-decoration: none; }
  .lab-badge { display: inline-block; font-size: 12px; font-weight: 600; padding: 3px 10px; border-radius: 999px; background: #18181b; border: 1px solid #3f3f46; color: #a1a1aa; }
  .search-form { display: flex; gap: 8px; }
  .search-form input { background: #18181b; border: 1px solid #3f3f46; color: #fafafa; padding: 8px 12px; border-radius: 8px; min-width: 220px; }
  .search-form button, .spa-action-btn, .auth-submit { background: #10b981; color: #052e16; border: 0; padding: 8px 14px; border-radius: 8px; font-weight: 600; cursor: pointer; }
  .spa-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 16px; }
  .spa-toolbar-note { font-size: 13px; color: #a1a1aa; }
  .product-grid, .Grid_list__v3k7m, .openings-feed, .gadget-grid, .SpaGrid_list__v8n3q, .auth-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 16px; }
  .product-card, .Card_root__x9f2a, .role-tile, .gadget-card, .GCard_root__x2p9a, .auth-card { background: #18181b; border: 1px solid #27272a; border-radius: 12px; padding: 14px; display: flex; flex-direction: column; gap: 8px; }
  .product-image, .Media_img__q5n8r { width: 100%; height: 140px; object-fit: contain; border-radius: 8px; background: #0f172a; padding: 6px; box-sizing: border-box; }
  a { color: #38bdf8; text-decoration: none; }
  a:hover { text-decoration: underline; }
  table { width: 100%; border-collapse: collapse; background: #18181b; border: 1px solid #27272a; border-radius: 12px; overflow: hidden; }
  th, td { text-align: left; padding: 12px; border-bottom: 1px solid #27272a; vertical-align: top; }
  th { font-size: 12px; text-transform: uppercase; letter-spacing: 0.05em; color: #a1a1aa; background: #111114; }
  .price-tag, .PriceTag_amt__p7z1, .gadget-price, .GPrice_amt__p3z9, strong[data-cost], .auth-price { color: #34d399; font-weight: 700; }
  .pagination { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-top: 24px; padding-top: 16px; border-top: 1px solid #27272a; }
  .pagination a { display: inline-block; padding: 8px 14px; border-radius: 8px; border: 1px solid #3f3f46; background: #18181b; color: #38bdf8; font-weight: 600; }
  .pagination-info { font-size: 13px; color: #a1a1aa; }
  .maintenance-box, .auth-login-box { max-width: 460px; margin: 72px auto; padding: 32px; background: #18181b; border: 1px solid #27272a; border-radius: 16px; }
  .maintenance-box { border-color: #7f1d1d; text-align: center; }
  .auth-field { display: flex; flex-direction: column; gap: 6px; margin-bottom: 14px; }
  .auth-field input { background: #09090b; border: 1px solid #3f3f46; color: #fafafa; padding: 10px 12px; border-radius: 8px; }
  .auth-error { color: #fda4af; font-size: 13px; margin-bottom: 12px; }
</style>
`;

export function wrapPage(
  title: string,
  version: LabVersion,
  heading: string,
  searchAction: string,
  query: string,
  body: string,
): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="description" content="${escapeHtml(title)} - unlatch Drift Lab (${version})" />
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

export function renderMaintenancePage(site: LabSite): string {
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
