import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createDefaultToolExecutor } from '../src/server/app.js';
import { executeTool } from '../src/server/healing/healingEngine.js';
import { saysMissing } from '../src/server/healing/removedItem.js';
import { createBlueprintStore } from '../src/server/store/blueprintStore.js';
import { createWatchdogScheduler } from '../src/server/watchdog/scheduler.js';
import type { FieldRecipe, SiteBlueprint, ToolSpec } from '../src/shared/types.js';
import { startCyclicSite } from './helpers/cyclicSite.js';
import { loadExport } from './helpers/exportedServer.js';

const [SHOP, NOW] = ['https://shop.example', '2026-12-31T12:00:00.000Z'];
const field = (name: string, selector: string, valueType: FieldRecipe['valueType'] = 'text', sampleValues: string[] = []): FieldRecipe => ({
  name, description: '', strategy: 'css', selector, fallbackSelectors: [], valueType, required: name === 'title',
  fingerprint: { valueType, lengthMin: 0, lengthMax: 0, lengthAvg: 0, semanticTokens: [], preferredTags: [], attributeHints: [], structuralDepth: 1, sampleValues },
});
const item = (fields: FieldRecipe[], urlTemplate = `${SHOP}/p/first`): ToolSpec => ({
  id: 'tool_item', name: 'get_item', description: '', kind: 'detail', method: 'GET', urlTemplate, sourceCollectionTool: 'list_lamps',
  params: [{ name: 'url', type: 'string', description: '', required: false, in: 'url' }], fields,
});
const siteWith = (tool: ToolSpec, origin = SHOP, links: string[] = []): SiteBlueprint => {
  const listFields = [field('title', 'h2'), { ...field('url', 'h2 a', 'url', links), attribute: 'href' }];
  const list: ToolSpec = { ...item(listFields, `${origin}/lamps`), id: 'tool_list', name: 'list_lamps', kind: 'collection', containerSelector: '.card', sourceCollectionTool: undefined, params: [] };
  return { id: 'site_1', slug: 'shop', name: 'Shop', url: origin, origin, description: '', status: 'healthy', version: 1, tools: [tool, list], createdAt: NOW, updatedAt: NOW };
};
const TITLE = [field('title', 'h1')];
const DOUBT = 'This may not be the item you asked for: the page says "Product not found"';
const FULL = [...TITLE, field('price', '.price', 'price')];
const page = (title: string, heading: string, rest = '') =>
  `<title>${title}</title><main><h1>${heading}</h1>${rest}<p>${'Every lamp is made by hand from old wood. '.repeat(6)}</p></main>`;
const LOGO = (rest: string) =>
  `<title>Shop</title><header><h1 class="logo">Shop</h1></header><main>${rest}<p>${'Every lamp is made by hand from old wood. '.repeat(6)}</p></main>`;
const NAMED = [field('title', 'h2.product-name')];
const at = (address: string) => (address.startsWith('http') ? address : `${SHOP}${address}`);
async function ask(asked: string, landed: string, html: string, fields = TITLE, status = 200, rest: Partial<ToolSpec> = {}) {
  const site = siteWith({ ...item(fields), ...rest });
  const params = { url: at(asked) };
  const fetchImpl = async (address: unknown) =>
    String(address) === at(landed)
      ? new Response(html, { status, headers: { 'content-type': 'text/html' } })
      : new Response('', { status: 302, headers: { location: at(landed) } });
  const fetchOptions = { maxRetries: 0, lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }], fetchImpl };
  const app = await executeTool({ blueprint: site, toolName: 'get_item', params, fetchOptions });
  const copy = loadExport(site, async () => ({ ok: status === 200, statusCode: status, url: at(landed), body: html }));
  const seen = ({ ok, healed, data, error, errorKind, warning }: typeof app) => ({ ok, healed, data: data ?? null, error, errorKind, warning });
  return { app: seen(app), exported: seen(await copy.executeTool(0, params)) };
}
const gone = (reason: string) => {
  const answer = { ok: false, healed: false, data: null, error: `Not found: ${reason}`, errorKind: 'not_found', warning: undefined };
  return { app: answer, exported: answer };
};

describe('A page that says the item is missing', () => {
  it.each([
    'This product is unavailable', 'This item is not available', 'Product unavailable', 'This page isn’t available', 'This listing has ended', 'This job has expired', 'This offer has ended', '410 Gone', 'Error 410 Gone',
    '404', 'Product not found', 'Oops! That page can’t be found.', "Sorry, we couldn't find the page you're looking for",
    'The page you are looking for does not exist', 'This job is no longer available', 'Die gewünschte Seite konnte nicht gefunden werden', 'Page introuvable',
    'Página no encontrada', 'No se encontró la página', 'Esta página não existe mais', 'Deze pagina bestaat niet meer', 'Страница не найдена', 'お探しのページは見つかりませんでした', '找不到页面', '您访问的页面不存在', '该商品已下架', '페이지를 찾을 수 없습니다', 'This position is no longer available', 'This vacancy has been removed', 'Oups ! Page non trouvée',
    "We're sorry, but the page you requested could not be found", 'Sorry, but the page you were looking for could not be found', 'We apologize, but this product is no longer available',
    'Es tut uns leid, die Seite wurde nicht gefunden', 'Entschuldigung, aber diese Seite existiert nicht', 'Désolé, mais cette page est introuvable', 'Nous sommes désolés, la page est introuvable', 'Lo sentimos, pero la página no existe', 'Lamentamos, mas a página não foi encontrada',
    'Siamo spiacenti, la pagina non è stata trovata', 'Ci dispiace, ma la pagina non esiste', 'Helaas, deze pagina bestaat niet', 'Sorry, maar deze pagina bestaat niet', 'К сожалению, страница не найдена', 'Извините, такой страницы не существует', '申し訳ございません。お探しのページは見つかりませんでした',
    "This page doesn't seem to exist.", 'This page does not appear to exist', "Oops! The page you're looking for isn't here.",
  ])('%s', (text) => expect(saysMissing(text)).toBe(true));
  it.each([
    'Peugeot 404', '404 Error Mug', 'How to fix "page not found" errors', 'Not Found: a novel', '找不到工作的年轻人怎么办', 'The job that no longer exists', '完美的人不存在',
    'Sorry, but we are open', 'The reason this page is here', 'The product you want is here', 'The job you love is not here to save you', 'Help is not here',
    'Unavailable', 'Currently unavailable', 'Not available', 'Peugeot 410', '410', 'Why the product is not available in Europe', 'The offer has ended the strike',
  ])('but not %s', (text) => expect(saysMissing(text)).toBe(false));
  it.each([
    ['in its heading', '/p/oak-lamp', page('Shop', 'Product not found'), TITLE, 'Product not found'],
    ['in its title only', '/p/oak-lamp', page('Page not found | Shop', 'Oops!'), TITLE, 'Page not found'],
    ['beside the price of another item', '/p/12', page('Product not found | Shop', 'Product not found', '<b class="price">$5</b>'), FULL, 'Product not found'],
    ['after an apology', '/p/oak-lamp', page('Shop', 'We’re sorry, but the page you requested could not be found'), TITLE, 'We’re sorry, but the page you requested could not be found'],
    ['below a logo', '/p/oak-lamp', LOGO('<h2>Product not found</h2>'), NAMED, 'Product not found'],
    ['where the tool reads its title', '/p/oak-lamp', LOGO('<div class="t">Product not found</div>'), [field('title', '.t')], 'Product not found'],
    ['in the main heading below a side one', '/p/oak-lamp', LOGO('').replace('<main>', '<h2>Menu</h2><main><h2>Product not found</h2>'), NAMED, 'Product not found'],
  ])('%s', async (_, asked, html, fields, said) => {
    expect(await ask(asked, asked, html, fields)).toEqual(gone(`the page says "${said}"`));
  });
  it.each([
    ['in its text', '/p/oak-lamp', page('Oak Lamp', 'Oak Lamp', '<p>Product not found</p><div hidden><h1>Page not found</h1></div>'), TITLE, undefined],
    ['as the name of the item', '/books/not-found', page('Not Found | Books', 'Not Found'), TITLE, undefined],
    ['as the subject of an article', '/docs/status/404', page('404 Not Found - HTTP | Docs', '404 Not Found'), TITLE, undefined],
    ['as the tool has always read it', '/p/12', page('Not Found', 'Not Found'), [field('title', 'h1', 'text', ['Not Found'])], undefined],
    ['when the title names the item', '/p/oak-lamp', page('Oak Lamp | Shop', 'Product not found'), TITLE, DOUBT],
    ['when all its figures are there', '/p/12', page('Shop', 'Product not found', '<b class="price">$5</b>'), FULL, DOUBT],
    ['below the name the tool reads', '/p/12', page('Oak Lamp', 'Oak Lamp', '<h2>Product not found</h2>'), TITLE, DOUBT],
  ])('but not %s', async (_, asked, html, fields, warning) => {
    const { app, exported } = await ask(asked, asked, html, fields);
    expect([app.ok, app.healed, app.warning, exported]).toEqual([true, false, warning, app]);
  });
});

describe('An address that leads to another page', () => {
  it.each([
    ['/p/oak-lamp', '/'], ['/p/oak-lamp', '/de/'], ['/p/oak-lamp', '/index.php?from=oak-lamp'], ['/product.php?id=123', '/'], ['/product/12', '/products'], ['/12-lamps/345-oak-lamp', '/12-lamps'],
    ['/p/oak-lamp', '/search?q=oak-lamp'], ['/products/oak-lamp', '/collections/lamps'], ['/p/77', '/lamps'], ['/p/oak-lamp', '/404'],
    ['/2015/03/oak-lamp', '/2015/03'], ['/shop/123/456-oak-lamp', '/shop'],
  ])('%s to %s is not found', async (asked, landed) => {
    expect(await ask(asked, landed, page('Shop', 'Products'))).toEqual(gone(`the site sent this address on to ${SHOP}${landed}`));
  });
  it.each([
    ['/p/oak-lamp', '/p/oak-lamp/'], ['http://shop.example/p/oak-lamp', '/p/oak-lamp'], ['/p/oak-lamp', 'https://www.shop.example/p/oak-lamp'], ['/p/oak-lamp', '/en/p/oak-lamp'], ['/p/oak-lamp?utm_source=x', '/p/oak-lamp'],
    ['/p/123-oak-lamp', '/p/123-wood-light'], ['/questions/123/old-title', '/questions/123'], ['/p/123', '/products/oak-lamp'], ['/p/oak-lamp', '/p/oak-lamp-led'], ['/docs', '/docs/intro'], ['/', '/de'],
    ['/p/oak-lamp/index.html', '/p/oak-lamp/'], ['/catalogue/oak-lamp_1000/index.html', '/catalogue/oak-lamp_1000/'], ['/t/my-topic/4512/1', '/t/my-topic/4512'], ['/view.php?id=12', '/p/12/oak-lamp'],
  ])('%s to %s is read as before', async (asked, landed) => {
    const { app, exported } = await ask(asked, landed, page('Oak Lamp', 'Oak Lamp'));
    expect(app).toMatchObject({ ok: true, healed: false, data: { title: 'Oak Lamp' }, warning: undefined });
    expect(exported).toEqual(app);
  });
  it.each([
    ['/q/12/old-title', '/q/12'], ['/item/2015/old-title', '/item/2015'], ['/t/my-topic/45/1', '/t/my-topic/45'], ['/q/123/top-500-tips', '/q/123'],
    ['/p/oak-lamp', '/p/pine-desk'], ['/catalogue/oak-lamp', '/catalogue/pine-desk'], ['/p/123', '/c/lamps'],
  ])('%s to %s is read with a warning, and no repair is made from it', async (asked, landed) => {
    const reason = `the site sent this address on to ${SHOP}${landed}`;
    const { app, exported } = await ask(asked, landed, page('Pine Desk', 'Pine Desk'));
    expect(app).toMatchObject({ ok: true, healed: false, data: { title: 'Pine Desk' }, warning: `This may not be the item you asked for: ${reason}` });
    expect(exported).toEqual(app);
    expect(await ask(asked, landed, page('Pine Desk', '', '<h2>Pine Desk</h2>'))).toEqual(gone(reason));
  });
  it('is fine when the tool has read this item there before', async () => {
    const { app, exported } = await ask('/r/summer', '/p/pine-desk', page('Pine Desk', 'Pine Desk'), [field('title', 'h1', 'text', ['Pine Desk'])]);
    expect([app.ok, app.warning, exported.ok, exported.warning]).toEqual([true, undefined, true, undefined]);
  });
  it.each([
    ['says coming soon', '<h1>Products</h1><p>Our autumn lamps are coming soon to this shop.</p>'],
    ['is nearly empty', '<h1>Shop</h1>'],
  ])('is read with a warning when the home page it leads to %s', async (_, body) => {
    const { app, exported } = await ask('/p/oak-lamp', '/', `<html><head><title>Shop</title></head><body>${body}</body></html>`);
    expect(app).toMatchObject({ ok: true, healed: false, warning: `This may not be the item you asked for: the site sent this address on to ${SHOP}/` });
    expect(exported).toEqual(app);
  });
  it('is not called not found when the page it leads to is only a maintenance notice', async () => {
    const { app, exported } = await ask('/p/oak-lamp', '/', '<html><body><p>We are under maintenance, please check back soon.</p></body></html>');
    expect([app.ok, app.errorKind === 'not_found', exported.ok, exported.errorKind === 'not_found']).toEqual([false, false, false, false]);
  });
  it('asks for a login when it leads to one', async () => {
    const seen = await ask('/p/oak-lamp', '/login', page('Log in', 'Log in'));
    expect(seen).toMatchObject({ app: { errorKind: 'auth_expired' }, exported: { error: 'The site asked for a login, so nothing was read' } });
  });
});

it.each([404, 410])('A JSON item that answers %i is not found', async (status) => {
  const seen = await ask('/p/oak-lamp', '/p/oak-lamp', '{}', [field('title', '$.title')], status, { sourceMode: 'json_api', itemsJsonPath: '$' });
  expect(seen).toMatchObject({ app: { errorKind: 'not_found' }, exported: { errorKind: 'not_found' } });
});

it('An item page with status 404 is not found', async () => {
  const seen = await ask('/p/oak-lamp', '/p/oak-lamp', 'Gone', TITLE, 404);
  expect(seen).toMatchObject({ app: { errorKind: 'not_found' }, exported: { errorKind: 'not_found' } });
});

const LINKS = ['/p/first', '/p/second', '/p/third'];
type Reply = { status?: number; location?: string; html?: string };
async function withShop<T>(replies: (link: string) => Reply, use: (shop: Awaited<ReturnType<typeof openShop>>) => Promise<T>, fields = TITLE): Promise<T> {
  const web = await startCyclicSite();
  const folder = await fsp.mkdtemp(path.join(os.tmpdir(), 'removed-'));
  try {
    return await use(await openShop(web, folder, replies, fields));
  } finally {
    await web.close();
    await fsp.rm(folder, { recursive: true, force: true });
  }
}
async function openShop(web: Awaited<ReturnType<typeof startCyclicSite>>, folder: string, replies: (link: string) => Reply, fields: FieldRecipe[]) {
  const store = createBlueprintStore(folder);
  web.overrides.set('/lamps', { html: page('Lamps', 'Lamps', LINKS.map((link) => `<div class="card"><h2><a href="${link}">${link}</a></h2></div>`).join('')) });
  web.overrides.set('/x/renamed-thing', { html: page('Renamed Thing', 'Renamed Thing') });
  for (const link of LINKS) web.overrides.set(link, replies(link));
  await store.saveSite({ ...siteWith(item(fields, `${web.baseUrl}/p/first`), web.baseUrl, LINKS), allowLocalhost: true });
  const execute = createDefaultToolExecutor(store);
  const watchdog = createWatchdogScheduler({ store, executeToolFn: execute, allowLocalhost: true, pauseMs: 0 });
  const check = async () => {
    const [{ status }] = await watchdog.runCheckNow('shop');
    const { tools, lastError } = (await store.getSite('shop'))!;
    return { status, example: new URL(tools[0].urlTemplate).pathname, heals: await store.listHealEvents(), lastError };
  };
  const run = async (link: string, acceptChange?: boolean) =>
    (await execute((await store.getSite('shop'))!, 'get_item', { url: `${web.baseUrl}${link}` }, { acceptChange, skipCache: true, allowLocalhost: true })).warning;
  return { check, run };
}

describe('A health check whose example item was removed', () => {
  const check = (reply: Reply, isLeft: boolean) =>
    withShop((link) => (isLeft && link === '/p/third' ? { html: page('Third', 'Third') } : reply), (shop) => shop.check());
  it.each([
    ['sends it home', { status: 302, location: '/' }],
    ['says so', { html: page('Shop', 'Product not found') }],
    ['answers 404', { status: 404, html: 'Not found' }],
    ['sends it on to another item', { status: 302, location: '/x/renamed-thing' }],
  ])('moves to another item of the list when the site %s', async (_, reply) => {
    expect(await check(reply, true)).toEqual({ status: 'healthy', example: '/p/third', heals: [], lastError: undefined });
  });
  it('makes no repair from a message below a logo', async () => {
    const left = { html: LOGO('<h2 class="product-name">Third</h2>') };
    const replies = (link: string) => (link === '/p/third' ? left : { html: LOGO('<h2>Product not found</h2>') });
    expect(await withShop(replies, (shop) => shop.check(), NAMED)).toEqual({ status: 'healthy', example: '/p/third', heals: [], lastError: undefined });
  });
  it('keeps the example and says why when no item is left', async () => {
    expect(await check({ status: 302, location: '/' }, false)).toMatchObject({ example: '/p/first', heals: [], lastError: expect.stringContaining('Not found: the site sent') });
  });
});

describe('An example page that is said to be right', () => {
  it.each([
    ['sends the address on', { status: 302, location: '/x/renamed-thing' }],
    ['says it is not found beside the name of the item', { html: page('First Second Third | Shop', 'Product not found') }],
  ])('stays so when the site %s', async (_, reply) => {
    await withShop(() => reply, async (shop) => {
      expect(await shop.check()).toMatchObject({ status: 'degraded', lastError: expect.stringContaining('This may not be the item') });
      expect([await shop.run('/p/first', true), await shop.run('/p/first')]).toEqual([undefined, undefined]);
      expect(await shop.check()).toMatchObject({ status: 'healthy', lastError: undefined });
      expect(await shop.check()).toMatchObject({ status: 'healthy', lastError: undefined });
      expect(await shop.run('/p/second')).toContain('This may not be the item');
      expect([await shop.run('/p/second', true), await shop.run('/p/second'), await shop.run('/p/first')]).toEqual([undefined, undefined, undefined]);
    });
  });
});
