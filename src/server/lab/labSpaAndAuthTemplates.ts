import type { LabVersion } from '../../shared/types.js';
import { escapeHtml, type LabAuthItem } from './labFixtures.js';
import { LAB_PAGE_STYLE, wrapPage } from './labTemplates.js';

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
  var loadedItems = [];
  var currentVersion = forcedVersion || activeVersion || 'v1';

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

  function renderCatalog(items, version, isFeatured) {
    root.innerHTML = '';
    currentVersion = version;
    if (version === 'v4') {
      renderMaintenance();
      return;
    }
    var featuredFlag = isFeatured ? 'true' : 'false';
    if (version === 'v1') {
      var grid = el('section', { class: 'gadget-grid', 'aria-label': isFeatured ? 'Featured Gadgets' : 'Gadgets', 'data-featured': featuredFlag }, []);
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
      var list = el('div', { class: 'SpaGrid_list__v8n3q', 'aria-label': isFeatured ? 'Featured gadget catalog' : 'Gadget catalog', 'data-featured': featuredFlag }, []);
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
    var tbody = el('tbody', { 'data-region': 'gadget-rows', 'data-featured': featuredFlag }, []);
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
    root.appendChild(el('table', { class: 'gadget-table', 'aria-label': isFeatured ? 'Featured Gadget Table' : 'Gadget Table' }, [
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

  function buildApiUrl(isFeatured) {
    var url = (forcedVersion || activeVersion) === 'v3'
      ? '/lab/spa/api/v2/items'
      : '/lab/spa/api/catalog';
    var apiParams = new URLSearchParams();
    if (q) apiParams.set('q', q);
    if (forcedVersion) apiParams.set('version', forcedVersion);
    if (isFeatured) apiParams.set('featured', '1');
    var apiQs = apiParams.toString();
    if (apiQs) url += '?' + apiQs;
    return url;
  }

  function loadCatalog(isFeatured) {
    fetch(buildApiUrl(isFeatured))
      .then(function (r) { return r.json(); })
      .then(function (payload) {
        var ver = forcedVersion || payload.version || activeVersion || 'v1';
        if (payload && payload.maintenance) {
          renderCatalog([], 'v4', isFeatured);
          return;
        }
        var items = extractCatalogItems(payload);
        if (!isFeatured) {
          loadedItems = items;
        }
        renderCatalog(items, ver, isFeatured);
        var note = document.getElementById('spa-toolbar-note');
        if (note) {
          note.textContent = isFeatured ? 'Showing featured gadgets (' + items.length + ')' : 'Showing all gadgets (' + items.length + ')';
        }
      })
      .catch(function () {
        if (isFeatured && loadedItems.length > 0) {
          var fallbackFeatured = loadedItems.filter(function (g) { return g.rating >= 4.8; });
          renderCatalog(fallbackFeatured, currentVersion, true);
          return;
        }
        root.textContent = 'Failed to load catalog.';
      });
  }

  var featuredBtn = document.querySelector('button[data-action="load-featured"]');
  if (featuredBtn) {
    featuredBtn.addEventListener('click', function () {
      loadCatalog(true);
    });
  }

  loadCatalog(false);
})();
</script>`;
}

export function renderSpaShellHtml(
  version: LabVersion,
  options: { mode?: 'list' | 'search' | 'detail'; query?: string; forcedVersion?: LabVersion; itemId?: string } = {},
): string {
  const mode = options.mode ?? 'list';
  const query = options.query ?? '';
  const toolbar =
    mode === 'detail'
      ? ''
      : `<div class="spa-toolbar">
  <span id="spa-toolbar-note" class="spa-toolbar-note">Loading catalog...</span>
  <button type="button" class="spa-action-btn" data-action="load-featured">Load Featured</button>
</div>\n`;
  const body = `${toolbar}<div id="spa-root" data-spa-mode="${mode}" data-lab-version="${version}"></div>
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

export function renderAuthLoginHtml(errorMessage?: string): string {
  const errorBlock = errorMessage
    ? `<p class="auth-error" role="alert">${escapeHtml(errorMessage)}</p>`
    : '';
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Drift Lab Auth — Sign In</title>
  ${LAB_PAGE_STYLE}
</head>
<body>
  <main class="auth-login-box">
    <h1>Sign in to Protected Catalog</h1>
    <p>Demo login gate for web2mcp Session Vault testing.</p>
    ${errorBlock}
    <form method="POST" action="/lab/auth/login">
      <div class="auth-field">
        <label for="username">Username</label>
        <input id="username" name="username" type="text" value="demo" required autocomplete="username" />
      </div>
      <div class="auth-field">
        <label for="password">Password</label>
        <input id="password" name="password" type="password" value="demo" required autocomplete="current-password" />
      </div>
      <button type="submit" class="auth-submit">Sign In</button>
    </form>
  </main>
</body>
</html>`;
}

export function renderAuthCatalogHtml(items: LabAuthItem[]): string {
  const cards = items
    .map(
      (item) => `<article class="auth-card" data-auth-item-id="${escapeHtml(item.id)}">
  <h2 class="auth-title">${escapeHtml(item.title)}</h2>
  <div class="auth-price">${escapeHtml(item.priceText)}</div>
  <span class="lab-badge">${escapeHtml(item.tier)}</span>
  <p class="auth-summary">${escapeHtml(item.summary)}</p>
</article>`,
    )
    .join('\n');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Protected Catalog — Drift Lab Auth</title>
  ${LAB_PAGE_STYLE}
</head>
<body>
  <div class="lab-shell">
    <header class="lab-header">
      <div>
        <a class="lab-brand" href="/lab/auth">Protected Catalog</a>
        <span class="lab-badge">Authenticated Session</span>
      </div>
      <a href="/lab/auth/api/items">JSON API</a>
    </header>
    <main>
      <section class="auth-grid" aria-label="Protected items">
${cards}
      </section>
    </main>
  </div>
</body>
</html>`;
}
