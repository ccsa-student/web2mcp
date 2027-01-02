import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import * as cheerio from 'cheerio';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  buildPatternTemplate,
  canonicalUrl,
  collectPageLinks,
  groupLinks,
  isActionLink,
  isChangingLink,
  isPagerLink,
  matchesPattern,
  paramsForSample,
  patternOf,
} from '../src/server/growth/linkPatterns.js';
import { buildToolRequestUrl, hasFilledAddress } from '../src/server/healing/toolUrlBuilder.js';
import { revisionSourceSchema, siteBlueprintSchema, studioEventTypeSchema } from '../src/shared/schemas.js';
import { findBranch, liveTools, TREE_LIMITS } from '../src/shared/siteTree.js';
import type { SiteBlueprint, SiteBranch, ToolSpec } from '../src/shared/types.js';
import { createApp, type UnlatchApp } from '../src/server/app.js';
import { buildPortableExportBundle } from '../src/server/export/portableExporter.js';
import {
  addLinks,
  contentKeys,
  createTree,
  isSameContent,
  removeBranch,
  resolveBranch,
  splitBranch,
} from '../src/server/growth/treeBuilder.js';
import { executeCodeModeScript, generateCodeModeSdkTypes } from '../src/server/mcp/codeModeSandbox.js';
import { createSiteMcpServer, type McpToolExecutor } from '../src/server/mcp/mcpServerFactory.js';
import { generateOpenApiSpec } from '../src/server/openapi/generator.js';
import { discoverSite } from '../src/server/discovery/discoverSite.js';
import { getHeadlessEnvironmentStatus } from '../src/server/discovery/fetcher.js';
import { createBlueprintStore } from '../src/server/store/blueprintStore.js';

const B = 'https://x.test';

describe('link patterns', () => {
  it('gives one address to every alias of a page', () => {
    for (const alias of ['/a/', '/a#top', '/a?utm_source=m', '/a/index.html', '//a']) {
      expect(canonicalUrl(B + alias)).toBe(`${B}/a`);
    }
    expect(canonicalUrl(`${B}/s?b=2&a=1`)).toBe(canonicalUrl(`${B}/s?a=1&b=2`));
    expect(canonicalUrl(`${B}/caf%c3%a9`)).toBe(canonicalUrl(`${B}/caf%C3%A9`));
    expect(canonicalUrl(`${B}/index.php?fbclid=1&gclid=2&ref=3`)).toBe(`${B}/`);
  });

  it('ignores page numbers when naming a pattern', () => {
    expect(patternOf(`${B}/page/2/`)).toBe('/');
    expect(patternOf(`${B}/?p=2`)).toBe('/');
    expect(patternOf(`${B}/tag/love/page/1/`)).toBe('/tag/love');
    expect(patternOf(`${B}/books/page-3.html`)).toBe('/books');
    expect(patternOf(`${B}/index.php?page=about`)).toBe('/?page');
  });

  it('collapses five or more siblings and any numeric id', () => {
    const tags = ['a', 'b', 'c', 'd', 'e'].map((t) => `${B}/tag/${t}`);
    expect([...groupLinks(tags).keys()]).toEqual(['/tag/{slug}']);
    expect([...groupLinks(tags.slice(0, 4)).keys()]).toHaveLength(4);
    expect([...groupLinks([`${B}/cal/2026/12`]).keys()]).toEqual(['/cal/{slug}/{slug2}']);
    expect([...groupLinks(['news', 'ask', 'show', 'jobs', 'best'].map((s) => `${B}/${s}`)).keys()]).toHaveLength(5);
    expect(patternOf(`${B}/u/123e4567-e89b-12d3-a456-42661417400f`)).toBe('/u/{slug}');
    expect(patternOf(`${B}/b/book_12.html`)).toBe('/b/{slug}.html');
  });

  it('counts siblings under the same parent only', () => {
    const five = ['a', 'b', 'c', 'd', 'e'];
    const docs = [...five.map((g) => `${B}/docs/guides/${g}`), `${B}/docs/api/x`];
    expect([...groupLinks(docs).keys()]).toEqual(['/docs/guides/{slug}', '/docs/api/x']);
    const shop = five.flatMap((brand) => five.map((item) => `${B}/shop/${brand}/${brand}-${item}`));
    expect([...groupLinks(shop).keys()]).toEqual(['/shop/{slug}/{slug2}']);
  });

  it('lists samples without a page number first', () => {
    const paged = [`${B}/tag/x/page/2/`, `${B}/tag/a?page=2`, `${B}/tag/z/page-3.html`];
    const plain = ['y', 'b', 'c'].map((t) => `${B}/tag/${t}/`);
    expect(groupLinks([...paged, ...plain]).get('/tag/{slug}')).toEqual([...plain, ...paged]);
  });

  it('matches known patterns but not other file types', () => {
    expect(matchesPattern('/catalogue/{slug}', `${B}/catalogue/book_1/index.html`)).toBe(true);
    expect(matchesPattern('/catalogue/{slug}', `${B}/catalogue/about.html`)).toBe(false);
    expect(matchesPattern('/catalogue/{slug}.html', `${B}/catalogue/about.html`)).toBe(true);
    expect(matchesPattern('/item?id', `${B}/item?id=9`)).toBe(true);
    expect(matchesPattern('/item?id', `${B}/item`)).toBe(false);
  });

  it('recognises links that act, but not articles about acting', () => {
    for (const p of ['/vote?id=1', '/logout.php', '/log-out', '/account/delete', '/delete-account', '/x?action=delete', '/cart']) {
      expect(isActionLink(B + p)).toBe(true);
    }
    expect(isActionLink(`${B}/how-to-delete-files`)).toBe(false);
  });

  it('recognises acting words that start a longer name', () => {
    for (const p of ['/?add-to-cart=5', '/shop/add-to-cart/5', '/x?action=delete_post', '/upvote?id=1', '/downvote/2', '/logout.do']) {
      expect(isActionLink(B + p)).toBe(true);
    }
    expect(isActionLink(`${B}/search?q=voter+turnout`)).toBe(false);
  });

  it.each(
    (
      '/buy/3 /buynow/3 /buynow?id=3 /order/3/cancel /logoff /LogOff.aspx /cancelOrder.do /cancel-order-123 /deleteaccount /%64elete /app#/logout ' +
      '/logout;jsessionid=1 /abmelden /konto/k%C3%BCndigen /konto/kuendigen /konto-loeschen /in-den-warenkorb/5 /d%C3%A9connexion ' +
      '/deconnexion /compte/supprimer-mon-compte /acheter/3 /cerrar-sesi%C3%B3n /comprar/3 /cancelar-pedido /esci /sair /uitloggen ' +
      '/logout-confirm /logout-redirect /logout_everywhere /sign-out-of-all-devices /do_logout /doLogout /my-account/customer-logout ' +
      '/unsubscribe-newsletter-weekly /vote-up/3 /UpVote/3 /delete-photo/5 /delete_file/5 /delete-address/2 /delete-thread/9 ' +
      '/remove-card/1 /remove-friend/3 /remove-before/3 /hide-story/3 /hide-recipe/3 /cancel-trip/5 ' +
      '/cancel-trip?id=5 /cancel-trip?tripId=5 /cancel-plan /cancel-trial /cancel-my-plan /reorder/3 /reserve/3 /renew/3 /withdraw ' +
      '/buy-it-again/3 /clear-cart /add-to-bag /in-den-einkaufswagen /vertrag-kuendigen /zahlungspflichtig-bestellen /ajouter-au-panier /anadir-a-la-cesta ' +
      '/adicionar-ao-carrinho /cancelar-plano /annulla-abbonamento /toevoegen-aan-winkelwagen /in-winkelmand ' +
      '/cart/clear /cart/empty /cart/update.js /cart?clear=1 /cart/change?line=1&quantity=0 /cart/3/update /cart/update_qty /update-cart ' +
      '/shopping_cart.php?action=update_product /?route=checkout/cart/clear /clear-shopping-cart ' +
      '/warenkorb/leeren /warenkorb-leeren /warenkorb/%C3%A4ndern /panier/vider /vider-mon-panier /carrito/vaciar /carrello/svuota ' +
      '/carrinho/esvaziar /winkelwagen/legen /account/close /my-account/close /account?close=1 /close-account /konto/schliessen ' +
      '/konto/schlie%C3%9Fen /konto-schliessen /compte/fermer /compte/cl%C3%B4turer /fermer-mon-compte /cuenta/cerrar /conta/encerrar ' +
      '/cart/remove-line/2 /cart-remove/2 /delete_confirm.php?id=3 /delete-playlist /user/3/delete-avatar /?q=user/logout ' +
      '/?page=logout /?route=account/logout /?task=user.logout /?action=wp_delete_item /?remove_item=ab /?addToCart=5 ' +
      '/ticket?id=1&action=close /ticket?id=1&action=publish /ticket?id=1&action=archive /ticket?id=1&action=update ' +
      '/ticket?id=1&action=save /ticket?id=1&action=send /ticket?id=1&action=reopen /ticket?id=1&action=restore ' +
      '/ticket?id=1&do=clear /ticket?id=1&op=trash /kostenpflichtig-bestellen /me-deconnecter /purchase/3 /follow/3 /purchase-orders/5/cancel ' +
      '/tickets/1/close /order/1/refund /posts/1/publish /issues/3/reopen /orders/3/complete /friends/3/block /message/3/archive ' +
      '/reports/5/restore /tickets/1/schlie%C3%9Fen /tickets/1/fermer /tickets/1/cl%C3%B4turer /tickets/1/cerrar ' +
      '/fermer-session /fermer-la-session /sitzung-beenden /reservieren/1 /abo-beenden /vertrag-beenden /se-desinscrire ' +
      '/desabonnement /finalizar-sesion /orders/2024/refund /tickets/2024/5/close /invoices/2024-12/refund ' +
      '/sofort-kaufen /sofortkaufen /jetztkaufen /in-den-warenkorb-legen /in-den-einkaufswagen-legen /bestellung-aufgeben ' +
      '/passer-commande /passer-la-commande /mettre-au-panier /mettre-dans-le-panier /finalizar-pedido /realizar-pedido /fazer-pedido ' +
      '/bestelling-plaatsen /darme-de-baja /cerrar-mi-sesion /storno/3 /bestellung/3/storno /commande/annulation/3 ' +
      '/order/3/cancellation /storno.php?id=3 /bestellung?action=storno ' +
      '/tickets/close/5 /posts/publish/3 /tickets/reopen/5 /orders/refund?id=5 /tickets/close?id=5 /tickets/close.php?id=5 ' +
      '/items/5/trash /requests/5/deny /orders/5/void /groups/5/leave /servers/5/stop'
    ).split(' '),
  )('recognises the action in %s', (path) => {
    expect([isActionLink(B + path), isChangingLink(B + path)]).toEqual([true, true]);
  });

  it.each(
    (
      '/buying-guide /cancellation-policy /products/remove-before-flight /products/buy-me-a-coffee-mug /vote-2026-results ' +
      '/products/remove-before-flight?variant=12345 /products/flag-of-france?variant=40123 /vote-2026-results?page=2 ' +
      '/hide-and-seek?id=4 /blog/cancel-culture?page=2 /blog/cancel-culture?page_id=2 /checkout-info?store=3 ' +
      '/plans/3 /free-trial /reserve-a-table /products/reserve-cabernet /reorder-point-formula ' +
      '/flag-of-france /hide-and-seek /blog/cancel-culture /help/how-to-log-out /orders /order/3 /checkout-info ' +
      '/close /clear /empty /update/3 /change /account /account/3 /accounting/close /cartridge/change /golf-cart/change-tires ' +
      '/prices?account=3&series=close /account?next=/account/close ' +
      '/kaufberatung /kuendigungsfristen /annulation /archive /docs/install /item/5#reply /search?q=delete /a?next=/logout /100%-free ' +
      '/ticket?id=1&action=view /ticket?id=1&action=list /ticket?id=1&action=show /ticket?id=1&action=history /ticket?id=1&action=comments ' +
      '/purchase-orders /purchase-orders/5 /purchase_orders.php /admin/purchaseOrders /erp?module=purchase_orders /follow-up /follow-up/3 ' +
      '/2024/archive /2024/05/archive /2024/05/12/archive /blog/2024-05/archive /publish /refund /docs/complete ' +
      '/storno /stornobedingungen /help/cancellation /sofort-lieferbar /bestellung-verfolgen /passer-au-numerique /mettre-en-valeur ' +
      '/finalizar /aufgeben /in-den-warenkorb-gelegt-was-nun ' +
      '/archive/5 /block/5 /complete/5 /restore/5 /leave /stop'
    ).split(' '),
  )('finds no action in %s', (path) => {
    expect(isActionLink(B + path)).toBe(false);
  });

  it.each(
    (
      '/reise-stornieren/5 /reise-stornieren?id=5 /reise_stornieren/5.html /foto-loeschen/5 /foto-l%C3%B6schen/5 /bild-entfernen/5 ' +
      '/nachricht-loeschen/5 /anzeige-loeschen/5 /adresse-loeschen/3 /auftrag-stornieren/5 /zimmer-buchen/5 /rechnung-bezahlen/5 ' +
      '/ware-bestellen/5 /lampe-kaufen/5 /zimmer-kuendigen/5 /reis-annuleren/5 /bericht-verwijderen/5 /contract-opzeggen/5 ' +
      '/kamer-boeken/5 /rekening-betalen/5 /lamp-kopen/5 /buy-ticket/3 /buy-lamp/3 /pay-invoice/3 /purchase-ticket/3 ' +
      '/withdraw-application/3 /confirm-payment/3 /approve-request/3 /reject-request/3 /terminate-contract/3 /revoke-key/3 ' +
      '/disable-key/3 /deactivate-key/3 /acheter-billet/3 /payer-facture/3 /retirer-photo/3 /comprar-boleto/3 /pagar-factura/3 ' +
      '/quitar-foto/3 /rimuovi-foto/3 /annulla-viaggio/3 /buy-ticket?id=3 /desconexion /desconexi%C3%B3n /profil-loeschen ' +
      '/supprimer-profil /supprimer-mon-profil /eliminar-perfil /eliminar-mi-perfil /supprimer-adresse /eliminar-direcci%C3%B3n ' +
      '/nachricht-loeschen /foto-loeschen /bild-entfernen /anzeige-loeschen /orders/507f1f77bcf86cd799439011/close ' +
      '/orders/507f1f77bcf86cd799439011/refund /orders/507F1F77BCF86CD799439011/refund /cancel-trip/507f1f77bcf86cd799439011 ' +
      '/cancel-trip?id=507f1f77bcf86cd799439011 /order/AB12CD/close /orders/AB12CD/refund /orders/ab12cd/refund /storno/AB12 ' +
      '/bookings/5/cancel-trip /bookings/5/cancelTrip /invoices/5/pay-invoice /buchung/5/reise-stornieren /appointments/5/cancel-appointment ' +
      '/orders/5/cancel-shipment /friends/5/cancel-request /invoices/5/confirm-payment /orders/X7KQPA/cancel-trip /cancel-trip/X7KQPA'
    ).split(' '),
  )('recognises the verb, thing or code in %s', (path) => {
    expect([isActionLink(B + path), isChangingLink(B + path)]).toEqual([true, true]);
  });

  it.each(
    (
      '/hilfe/wie-konto-loeschen /reise-stornieren /zimmer-buchen /hilfe/wie-konto-loeschen?page=2 /products/buy-me-a-coffee-mug ' +
      '/pay-monthly /approve-request /purchase-orders/507f1f77bcf86cd799439011 /docs/v2/publish /api/v10/archive /api/v100/refund ' +
      '/guides/i18n/publish /cancel-culture/mp3 /orders/pending/refund /storno/web2 /profil /perfil /adresse /foto /desconexion-digital ' +
      '/questions/123/disable-button-on-click /blog/12345/buy-nothing-day-tips /blog/2024/cancel-culture /blog/2024/05/cancel-culture ' +
      '/blog/2024/05/12/cancel-culture /items/5/purchase-orders /items/5/hide-and-seek /orders/ABCDEF/cancel-culture ' +
      '/products/remove-before-flight/page-2 /blog/cancel-culture/page-2 /blog/cancel-culture/page-2.html /blog/page-2/cancel-culture'
    ).split(' '),
  )('finds no action in the longer name or word of %s', (path) => {
    expect(isActionLink(B + path)).toBe(false);
  });

  it('keeps codes and hex ids out of stored patterns', () => {
    expect(patternOf(`${B}/orders/507f1f77bcf86cd799439011`)).toBe('/orders/507f1f77bcf86cd799439011');
    expect(patternOf(`${B}/orders/AB12CD`)).toBe('/orders/AB12CD');
  });

  it('tells pages that are harmless to open from actions', () => {
    for (const path of ['/login', '/cart', '/cart?page=2', '/cart?status=empty', '/shopping-cart', '/checkout', '/register/5', '/anmelden', '/panier', '/iniciar-sesion', '/finalizar-compra']) {
      expect([isActionLink(B + path), isChangingLink(B + path)]).toEqual([true, false]);
    }
  });

  it('reads very long addresses quickly and still tells sign-in from logout', () => {
    const long = `${B}/${'cart'.repeat(25_000)}`;
    const value = 'a'.repeat(2_500);
    const started = performance.now();
    isActionLink(long);
    isChangingLink(long);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(isChangingLink(`${B}/login?SAMLRequest=${value}`)).toBe(false);
    expect(isChangingLink(`${B}/logout?x=${value}`)).toBe(true);
  });

  it('reads only page extensions as file types', () => {
    const users = ['john.doe', 'jane.roe', 'a.b', 'c.d', 'e.f'].map((u) => `${B}/u/${u}`);
    expect([...groupLinks(users).keys()]).toEqual(['/u/{slug}']);
    expect(matchesPattern('/u/{slug}', `${B}/u/john.smith`)).toBe(true);
    for (const extension of ['html', 'htm', 'xhtml', 'php', 'asp', 'aspx', 'jsp', 'jspx', 'cfm', 'cgi']) {
      expect(patternOf(`${B}/p/7.${extension}`)).toBe(`/p/{slug}.${extension}`);
    }
  });

  it('recognises pager links', () => {
    for (const text of ['Next', 'Next →', '« previous', 'More', '2', '›']) {
      expect(isPagerLink({ url: B, text })).toBe(true);
    }
    for (const text of ['', 'More about us', 'news']) {
      expect(isPagerLink({ url: B, text })).toBe(false);
    }
  });

  it('collects each same-site page once', () => {
    const $ = cheerio.load(
      '<a href="a/">A</a><a href="/a#x">again</a><a href="https://other.test/b">B</a>' +
        '<a href="mailto:m@x.test">M</a><a href="/logo.png">L</a><a href="/c" rel="next nofollow">C</a>',
    );
    expect(collectPageLinks($, `${B}/`)).toEqual([
      { url: `${B}/a/`, text: 'A' },
      { url: `${B}/c`, text: 'next' },
    ]);
  });

  it('builds templates that keep the original address form', () => {
    const t = buildPatternTemplate('/cat/{slug}', `${B}/cat/travel_2/index.html`);
    expect(t.urlTemplate).toBe(`${B}/cat/{slug}/index.html`);
    expect(t.params).toMatchObject([{ name: 'slug', in: 'path', required: true, defaultValue: 'travel_2' }]);
    const q = buildPatternTemplate('/item?id', `${B}/item?id=9`);
    expect(q.params).toMatchObject([{ name: 'id', in: 'query', queryParamName: 'id', defaultValue: '9' }]);
  });

  it('builds templates that the request builder can fill', () => {
    const sample = `${B}/cat/book_1.html?id=9`;
    const tool = buildPatternTemplate('/cat/{slug}.html?id', sample) as ToolSpec;
    expect(buildToolRequestUrl(tool)).toBe(sample);
    expect(buildToolRequestUrl(tool, { slug: 'two words', id: '7' })).toBe(`${B}/cat/two%20words.html?id=7`);
    expect(hasFilledAddress(tool, `${B}/cat/../dog.html`)).toBe(true);
  });

  it('survives malformed escapes and does not double-encode', () => {
    const $ = cheerio.load('<a href="/tag/%E0%A4%A">bad</a><a href="/tag/caf%C3%A9">ok</a>');
    const links = collectPageLinks($, B);
    expect(links.map((l) => l.text)).toEqual(['ok']);
    expect(paramsForSample('/tag/{slug}', links[0].url)).toEqual({ slug: 'café' });
  });
});

const HOME = 'https://shop.test/';

const links = (...paths: string[]) => paths.map((p) => ({ url: new URL(p, HOME).href, text: 'Link' }));

const patterns = (tree: SiteBranch[]) => tree.map((branch) => branch.pattern);

const AWKWARD = [
  '/s??q=1',
  '/a?b%3Fc=1',
  '/enc?q=%3F%26%3D%23',
  '/k?a%26b=1',
  '/k2?a%3Db=1',
  '/k3?a%23b=1',
  '/sp%20ace/x y?a b=c d',
  '/r?t=1&t=2',
  '/e?q=',
  '/e2?=1',
  '/e3?q',
  '/caf\u00e9/\u65e5\u672c?\u00fc=\u00e4',
  '/UPPER/Path?Key=V',
  '/v1.2/john.doe',
  '/dots/a..b.',
  '/end,/it!;',
  '/paren(1)/[x]',
  '/pct/%3F%23%2F',
  '/{slug}',
  '/n/7.html?page=2',
].map((path) => new URL(path, HOME).href);

function tool(name: string, extra: Partial<ToolSpec> = {}): ToolSpec {
  return {
    id: `tool_${name}`,
    name,
    description: name,
    kind: 'collection',
    method: 'GET',
    urlTemplate: HOME,
    params: [],
    fields: [],
    ...extra,
  };
}

function site(extra: Partial<SiteBlueprint> = {}): SiteBlueprint {
  return {
    id: 'site_tree',
    slug: 'tree-shop',
    name: 'Tree Shop',
    url: HOME,
    origin: 'https://shop.test',
    description: 'Shop',
    status: 'healthy',
    version: 1,
    tools: [],
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T00:00:00.000Z',
    ...extra,
  };
}

function switchedOffSite(): SiteBlueprint {
  const tree = createTree(HOME, links('/about', '/help'));
  const about = findBranch(tree, '/about')!;
  return site({
    tree: tree.map((branch) => (branch === about ? { ...branch, enabled: false } : branch)),
    tools: [
      tool('list_home'),
      tool('list_about', { branchId: about.id }),
      tool('list_orphan', { branchId: 'branch_gone' }),
    ],
  });
}

const names = (tools: ToolSpec[]) => tools.map((t) => t.name);

describe('site tree', () => {
  it('starts with a live root holding the home page links', () => {
    const [root, about] = createTree(HOME, links('/about'));
    expect(root).toMatchObject({ pattern: '/', depth: 0, state: 'live', enabled: true });
    expect(about).toMatchObject({
      pattern: '/about',
      parentId: root.id,
      depth: 1,
      state: 'unexplored',
      enabled: true,
      linkCount: 1,
      samples: ['https://shop.test/about'],
    });
    expect(about.id).toMatch(/^branch_[\da-f]{8}$/);
  });

  it('never re-adds a parent, sibling or itself', () => {
    const tree = createTree(HOME, links('/cat/a', '/cat/b', '/cat/c', '/cat/d', '/cat/e'));
    const branch = findBranch(tree, '/cat/{slug}')!;
    const before = structuredClone(tree);
    const grown = addLinks(tree, branch.id, links('/', '/index.html', '/cat/a', '/cat/z', '/about'));
    expect(patterns(grown)).toEqual(['/', '/cat/{slug}', '/about']);
    expect(grown[2]).toMatchObject({ parentId: branch.id, depth: 2 });
    expect(tree).toEqual(before);
    expect(grown).not.toBe(tree);
  });

  it('adds a placeholder group only once', () => {
    const tree = createTree(HOME, links('/item/1'));
    const grown = addLinks(tree, tree[0].id, links('/item/2', '/item/3/page/2'));
    expect(patterns(grown)).toEqual(['/', '/item/{slug}']);
  });

  it('resolves literal patterns before placeholders and ignores pagination', () => {
    const tree = createTree(HOME, links('/tag/1'));
    const grown = [...tree, createTree(HOME, links('/tag/x'))[1]];
    expect(resolveBranch(grown, 'https://shop.test/tag/x/page/2')?.pattern).toBe('/tag/x');
    expect(resolveBranch(grown, 'https://shop.test/tag/y')?.pattern).toBe('/tag/{slug}');
    expect(resolveBranch(grown, '/tag/{slug}')).toBe(grown[1]);
    expect(resolveBranch(grown, grown[2].id)).toBe(grown[2]);
    expect(resolveBranch(grown, 'https://shop.test/nope')).toBeUndefined();
    expect(resolveBranch(grown, 'nope')).toBeUndefined();
  });

  it('treats the address a branch landed on as that branch', () => {
    const tree = createTree(HOME, links('/docs', '/p/1'));
    const docs = { ...tree[1], landedUrl: 'https://shop.test/docs/7?v=1' };
    const grown = [tree[0], tree[2], { ...tree[2], id: 'branch_docs', pattern: '/docs/{slug}?v' }, docs];
    for (const address of ['/docs/7?v=1', '/docs/7/?v=1&utm_source=x#top', '/docs/7?page=2&v=1']) {
      expect(resolveBranch(grown, new URL(address, HOME).href)).toBe(docs);
    }
    expect(resolveBranch(grown, 'https://shop.test/docs/8?v=1')?.id).toBe('branch_docs');
    expect(resolveBranch(grown, 'https://shop.test/docs/7?v=2')?.id).toBe('branch_docs');
    expect(addLinks([tree[0], docs], tree[0].id, links('/docs/7?v=1'))).toHaveLength(2);
  });

  it('splits into pages without a page number', () => {
    const tree = createTree(HOME, links(...['a', 'b', 'c', 'd', 'e', 'a/page/2'].map((page) => `/mix/${page}`)));
    const children = splitBranch(tree, tree[1]);
    expect(patterns(children)).toEqual(['/mix/a', '/mix/b', '/mix/c', '/mix/d', '/mix/e']);
    expect(children[0].samples).toEqual(['https://shop.test/mix/a']);
  });

  it('matches every awkward address to its own pattern', () => {
    for (const url of AWKWARD) {
      expect(matchesPattern(patternOf(url), url), url).toBe(true);
    }
  });

  it('adds nothing when a branch is grown with the same links again', () => {
    const found = AWKWARD.map((url) => ({ url, text: 'Link' }));
    const tree = createTree(HOME, found);
    expect(new Set(patterns(tree)).size).toBe(tree.length);
    for (const branch of tree) {
      expect(addLinks(tree, branch.id, found), branch.pattern).toEqual(tree);
    }
  });

  it('fills a query key that holds a question mark', () => {
    const sample = 'https://shop.test/s??q=1';
    expect(paramsForSample(patternOf(sample), sample)).toEqual({ '?q': '1' });
  });

  it('stops at the depth and branch limits', () => {
    let tree = createTree(HOME, links('/a'));
    tree = addLinks(tree, findBranch(tree, '/a')!.id, links('/b'));
    tree = addLinks(tree, findBranch(tree, '/b')!.id, links('/c'));
    const deepest = findBranch(tree, '/c')!;
    expect(deepest.depth).toBe(TREE_LIMITS.depth);
    expect(addLinks(tree, deepest.id, links('/d'))).toEqual(tree);

    const many = links(...Array.from({ length: 100 }, (_, index) => `/topic-${'x'.repeat(index + 1)}`));
    expect(createTree(HOME, many)).toHaveLength(60);
    const withLogin = createTree(HOME, [...links('/login'), ...many]);
    expect(withLogin.some((branch) => branch.state === 'skipped')).toBe(false);
  });

  it('lists action links as skipped', () => {
    const tree = createTree(HOME, [
      ...links('/login'),
      { url: 'https://shop.test/browse', text: 'Next' },
    ]);
    expect(patterns(tree)).toEqual(['/', '/login']);
    expect(tree[1].state).toBe('skipped');
  });

  it('splits action pages off as skipped', () => {
    const [root] = createTree(HOME, []);
    const samples = ['https://shop.test/x/a', 'https://shop.test/x/abmelden'];
    const branch = { ...root, id: 'mixed', parentId: root.id, pattern: '/x/{slug}', samples };
    expect(splitBranch([root, branch], branch).map(({ pattern, state }) => [pattern, state])).toEqual([
      ['/x/a', 'unexplored'],
      ['/x/abmelden', 'skipped'],
    ]);
  });

  it('keeps action links out of the samples of an explorable branch', () => {
    const tree = createTree(HOME, links('/item?id=1&do=delete', '/item?id=2&do=view'));
    expect(tree[1]).toMatchObject({ state: 'unexplored', samples: ['https://shop.test/item?id=2&do=view'] });
  });

  it('keeps at most ten samples', () => {
    const tree = createTree(HOME, links(...Array.from({ length: 12 }, (_, n) => `/item/${n}`)));
    expect(tree[1].samples).toHaveLength(10);
    expect(tree[1].linkCount).toBe(12);
  });

  it('compares lists by items', () => {
    const fields = [
      { name: 'title', valueType: 'text', required: true },
      { name: 'link', valueType: 'url', required: false },
    ] as ToolSpec['fields'];
    const data = [{ title: 'A', link: '/a' }, { title: 'B', link: '/b' }, { title: 'C' }];
    expect(contentKeys(tool('list', { fields }), data)).toEqual(['/a', '/b']);
    expect(contentKeys(tool('list', { fields: [fields[0]] }), data)).toEqual(['A', 'B', 'C']);
    expect(contentKeys(tool('list', { fields }), Array.from({ length: 70 }, (_, i) => ({ link: `/${i}` })))).toHaveLength(50);
    expect(contentKeys(tool('get', { kind: 'detail', fields }), data[0])).toEqual([]);
    expect(contentKeys(tool('find', { kind: 'search', fields }), data)).toEqual([]);

    const keys = Array.from({ length: 20 }, (_, i) => `k${i}`);
    const overlap = (shared: number) => keys.map((key, i) => (i < shared ? key : `other-${i}`));
    expect(isSameContent(keys, [...keys])).toBe(true);
    expect(isSameContent(keys, overlap(16))).toBe(true);
    expect(isSameContent(keys, overlap(11))).toBe(false);
    expect(isSameContent(keys, keys.slice(0, 11))).toBe(false);
    expect(isSameContent([], [])).toBe(false);
  });

  it('removing a branch removes its descendants and their tools', () => {
    let tree = createTree(HOME, links('/a', '/z'));
    const a = findBranch(tree, '/a')!.id;
    tree = addLinks(tree, a, links('/b'));
    const b = findBranch(tree, '/b')!.id;
    tree = addLinks(tree, b, links('/c'));
    const explored = tree.map((branch) =>
      branch.id === a
        ? { ...branch, state: 'live' as const, contentKeys: ['k'], grownBy: 'user' as const, exploredAt: 'now' }
        : branch,
    );
    const removed = removeBranch(
      site({
        tree: explored,
        tools: [tool('root'), tool('on_a', { branchId: a }), tool('on_b', { branchId: b })],
      }),
      a,
    );
    expect(patterns(removed.tree!)).toEqual(['/', '/a', '/z']);
    expect(removed.tree![1]).toStrictEqual(tree.find((branch) => branch.id === a));
    expect(names(removed.tools)).toEqual(['root']);
  });

  it('keeps a removed action branch skipped', () => {
    const tree = createTree(HOME, links('/login'));
    const removed = removeBranch(site({ tree }), tree[1].id);
    expect(removed.tree![1]).toStrictEqual(tree[1]);
  });

  it('hides switched-off branches', () => {
    const shop = switchedOffSite();
    expect(names(liveTools(shop))).toEqual(['list_home', 'list_orphan']);
    expect(Object.keys(generateOpenApiSpec(shop).paths)).toEqual([
      '/api/v1/tree-shop/list_home',
      '/api/v1/tree-shop/list_orphan',
    ]);
    const bundle = buildPortableExportBundle(shop);
    const file = (name: string) => bundle.files.find((f) => f.path === name)!.content;
    const exported = JSON.parse(file('blueprint.json')) as SiteBlueprint;
    expect(names(exported.tools)).toEqual(['list_home', 'list_orphan']);
    expect(exported.tree).toBeUndefined();
    expect(file('README.md')).not.toContain('list_about');
  });

  it('keeps switched-off tools out of MCP and Code Mode', async () => {
    const shop = switchedOffSite();
    const store = createBlueprintStore(await fsp.mkdtemp(path.join(os.tmpdir(), 'unlatch-tree-mcp-')));
    await store.saveSite(shop);
    const executeToolFn: McpToolExecutor = async () => {
      throw new Error('unused');
    };

    const listed = async (codeMode: boolean) => {
      const server = createSiteMcpServer(shop, { store, executeToolFn, codeMode });
      const client = new Client({ name: 'test', version: '1.0.0' });
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      await server.connect(serverSide);
      await client.connect(clientSide);
      const result = codeMode
        ? JSON.stringify(await client.callTool({ name: 'describe_tools', arguments: {} }))
        : (await client.listTools()).tools.map((t) => t.name).join();
      await client.close();
      return result;
    };

    expect(await listed(false)).toBe('list_home,list_orphan');
    expect(await listed(true)).not.toContain('list_about');
    expect(generateCodeModeSdkTypes(shop)).not.toContain('list_about');
    const run = await executeCodeModeScript({
      blueprint: shop,
      code: 'return Object.keys(site);',
      executeToolFn,
    });
    expect(run.result).toEqual(['list_home', 'list_orphan']);
  });

  it('serves sites saved without a tree', () => {
    const shop = site({ tools: [tool('a'), tool('b', { branchId: 'branch_gone' })] });
    expect(liveTools(shop)).toEqual(shop.tools);
  });

  it('keeps tree fields through the schema', () => {
    const branch: SiteBranch = {
      id: 'branch_1',
      parentId: 'branch_0',
      pattern: '/a',
      depth: 1,
      samples: ['https://shop.test/a'],
      linkCount: 1,
      state: 'duplicate',
      enabled: true,
      duplicateOf: 'branch_0',
      landedUrl: 'https://shop.test/b',
      contentKeys: ['k'],
      proposedTools: [tool('p', { branchId: 'branch_1' })],
      sampleItems: [{ title: 'A' }],
      grownBy: 'agent',
      exploredAt: '2026-12-30T00:00:00.000Z',
      error: 'x',
    };
    const shop = site({ tree: [branch], agentGrowth: 'auto', tools: [tool('a', { branchId: 'branch_1' })] });
    expect(siteBlueprintSchema.parse(shop)).toEqual(shop);
    expect(revisionSourceSchema.parse('growth')).toBe('growth');
    expect(studioEventTypeSchema.parse('pending_growth')).toBe('pending_growth');
  });
});

describe('switched-off tools over HTTP', () => {
  let tmpDir: string;
  let webApp: UnlatchApp;
  let server: http.Server;
  let baseUrl = '';

  beforeAll(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'unlatch-tree-api-'));
    const store = createBlueprintStore(tmpDir);
    await store.saveSite(switchedOffSite());
    webApp = createApp({
      store,
      startWatchdog: false,
      executeToolFn: async (_site, toolName) =>
        ({ ok: true, toolName, data: [], healed: false }) as never,
    });
    server = webApp.app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    await webApp.close();
    await new Promise((resolve) => server.close(resolve));
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  const post = async (route: string) =>
    (
      await fetch(`${baseUrl}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
    ).status;

  it('returns 404 from v1 and still invokes from Studio', async () => {
    expect(await post('/api/v1/tree-shop/list_about')).toBe(404);
    expect(await post('/api/v1/tree-shop/list_home')).toBe(200);
    expect(await post('/api/sites/tree-shop/tools/list_about/invoke')).toBe(200);
  });
});

describe('links recorded at discovery', () => {
  let server: http.Server;
  let baseUrl = '';
  let requests: string[] = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      requests.push(req.url!);
      if (req.url === '/old') {
        res.writeHead(302, { location: '/' }).end();
        return;
      }
      res.writeHead(req.url === '/' ? 200 : 404, { 'content-type': 'text/html' });
      res.end('<h1>Shop</h1><a href="/about">About</a><a href="/item/1">One</a><a href="/item/2">Two</a>');
    });
    server.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  const discover = async (route: string) => {
    requests = [];
    const pages: unknown[] = [];
    const blueprint = await discoverSite({
      url: `${baseUrl}${route}`,
      allowLocalhost: true,
      useHeadless: false,
      onPage: (page) => pages.push(page),
    });
    return { blueprint, pages };
  };

  it('returns the first branches', async () => {
    const { blueprint, pages } = await discover('/');
    expect(patterns(blueprint.tree!)).toEqual(['/', '/about', '/item/{slug}']);
    expect(requests).toEqual(['/']);
    expect(pages).toHaveLength(1);
    expect(siteBlueprintSchema.parse(blueprint).tree).toEqual(blueprint.tree);
  });

  it('reports the address after redirects', async () => {
    const { blueprint, pages } = await discover('/old');
    expect(blueprint.tree![0].samples).toEqual([`${baseUrl}/`]);
    expect(pages).toEqual([
      {
        url: `${baseUrl}/`,
        links: [
          { url: `${baseUrl}/about`, text: 'About' },
          { url: `${baseUrl}/item/1`, text: 'One' },
          { url: `${baseUrl}/item/2`, text: 'Two' },
        ],
      },
    ]);
  });

  it('reports nothing when discovery fails', async () => {
    const pages: unknown[] = [];
    await expect(
      discoverSite({ url: `${baseUrl}/nope`, allowLocalhost: true, onPage: (page) => pages.push(page) }),
    ).rejects.toThrow('Failed to fetch');
    expect(pages).toEqual([]);
  });

  it.skipIf(!getHeadlessEnvironmentStatus().ready)('takes links from the rendered page it chose', async () => {
    const card = (n: number) =>
      `<li class="card"><h3><a href="/rendered/${n}">Product ${n}</a></h3><p class="price">$${n}.00</p></li>`;
    const blueprint = await discoverSite({
      url: `${baseUrl}/`,
      allowLocalhost: true,
      headlessAdapter: {
        fetchHtml: async (url) => ({
          html: `<ul>${[1, 2, 3, 4].map(card).join('')}</ul>`,
          finalUrl: url,
          statusCode: 200,
        }),
      },
    });
    expect(patterns(blueprint.tree!)).toEqual(['/', '/rendered/{slug}']);
  });
});

describe('atomic site updates', () => {
  let dataDir: string;

  beforeEach(async () => {
    dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'unlatch-tree-store-'));
    await createBlueprintStore(dataDir).saveSite(site({ headers: { authorization: 'Bearer secret' } }));
  });

  afterEach(async () => {
    await fsp.rm(dataDir, { recursive: true, force: true });
  });

  const addTool = (name: string) => (latest: SiteBlueprint) => {
    latest.tools.push(tool(name));
    return latest;
  };

  it('mutateSite keeps parallel changes', async () => {
    const [first, second] = [createBlueprintStore(dataDir), createBlueprintStore(dataDir)];
    const saved = await Promise.all([
      first.mutateSite('site_tree', addTool('a'), { source: 'growth' }),
      second.mutateSite('tree-shop', addTool('b'), { source: 'growth' }),
    ]);
    expect(saved.map((result) => result!.version).sort()).toEqual([2, 3]);
    expect(names((await first.getSite('site_tree'))!.tools).sort()).toEqual(['a', 'b']);
    const revisions = await first.listRevisions('site_tree');
    expect(revisions.map((revision) => revision.version).sort()).toEqual([1, 2, 3]);
    expect(revisions.filter((revision) => revision.source === 'growth')).toHaveLength(2);
  });

  it('keeps identity, sets the version and encrypts headers', async () => {
    const store = createBlueprintStore(dataDir);
    const saved = await store.mutateSite(
      'site_tree',
      (latest) => ({ ...latest, id: 'other', createdAt: 'other', updatedAt: 'other', version: 99 }),
      {},
    );
    expect(saved).toMatchObject({
      id: 'site_tree',
      createdAt: '2026-12-30T00:00:00.000Z',
      version: 2,
      headers: { authorization: 'Bearer secret' },
    });
    expect(saved!.updatedAt).not.toBe('other');
    expect(await store.getSite('site_tree')).toEqual(saved);
    expect(await fsp.readFile(path.join(dataDir, 'sites.json'), 'utf8')).not.toContain('Bearer secret');
  });

  it('saves nothing for a null mutation or an unknown site', async () => {
    const store = createBlueprintStore(dataDir);
    const before = await store.getSite('site_tree');
    expect(await store.mutateSite('site_tree', () => null, {})).toBeUndefined();
    expect(await store.mutateSite('nope', addTool('a'), {})).toBeUndefined();
    expect(await store.getSite('site_tree')).toEqual(before);
    expect(await store.listRevisions('site_tree')).toHaveLength(1);
  });
});
