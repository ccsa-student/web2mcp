import http from 'node:http';

interface Reply {
  status?: number;
  location?: string;
  html?: string | Buffer;
  type?: string;
}

export interface CyclicSite {
  baseUrl: string;
  requests: Map<string, number>;
  overrides: Map<string, Reply>;
  answers: Map<string, (query: URLSearchParams) => Reply>;
  total(): number;
  close(): Promise<void>;
}

const LETTERS = ['a', 'b', 'c', 'd', 'e'];
const HOME_LINKS = [
  ...LETTERS.map((letter) => `/cat/${letter}`),
  ...LETTERS.map((letter) => `/mix/${letter}`),
  '/',
  '/index.html',
  '/?utm_source=x',
  '/cal/2026/1',
  '/old',
  '/blank1',
  '/blank2',
  '/logout',
  '/members',
  '/away',
  '/gone',
  '/flaky',
  '/doc/1',
  '/doc/2',
  '/docs',
];

const range = (start: number, length: number) => Array.from({ length }, (_, index) => start + index);

function page(title: string, links: string[], main: string): string {
  const nav = links.map((href) => `<a href="${href}">Go to ${href}</a>`).join('');
  return `<html><head><title>${title}</title></head><body><nav>${nav}</nav><main>${main}</main></body></html>`;
}

function list(title: string, items: number[], links: string[]): string {
  const cards = items.map(
    (item) =>
      `<article class="card"><h2><a href="/item/${item}">Item number ${item}</a></h2>` +
      `<p class="summary">Everything worth knowing about item ${item}</p></article>`,
  );
  return page(title, links, `<h1>${title}</h1><div class="cards">${cards.join('')}</div>`);
}

function article(title: string, links: string[]): string {
  return page(
    title,
    links,
    `<h1>${title}</h1><p>${title} is described here in one long and plain sentence without any list.</p>`,
  );
}

export function redesignedList(title: string, items: number[]): string {
  const rows = items.map(
    (item) =>
      `<li class="row"><h3 class="name"><a class="go" href="/item/${item}">Item number ${item}</a></h3>` +
      `<div class="about">Everything worth knowing about item ${item}</div></li>`,
  );
  return page(title, ['/'], `<h1>${title}</h1><ul class="rows">${rows.join('')}</ul>`);
}

function render(path: string, visits: number, port: number): Reply {
  const [, section, value, month] = path.split('/');
  const position = LETTERS.indexOf(value);
  if (path === '/' || path === '/index.html') return { html: list('Shop', range(1, 10), HOME_LINKS) };
  if (path === '/copy') return { html: list('Copy', range(1, 10), ['/']) };
  if (path === '/old') return { status: 302, location: '/' };
  if (path === '/members') return { status: 302, location: '/login' };
  if (path === '/away') return { status: 302, location: `http://localhost:${port}/` };
  if (path === '/docs') return { status: 302, location: '/docs/intro' };
  if (path === '/docs/intro') return { html: article('Introduction', ['/docs/intro', '/docs/intro?page=2', '/']) };
  if (path === '/cat/e/page/2') return { html: list('Category e, page 2', range(501, 8), ['/']) };
  if (path === '/cat/a/page/2') return { status: 404, html: 'Not found' };
  if (path === '/login') return { html: article('Please sign in', ['/']) };
  if (path === '/blank1' || path === '/blank2') return { html: '<html><body></body></html>' };
  if (path === '/flaky' && visits === 1) return { html: list('Flaky', range(900, 5), ['/']) };
  if (path === '/flaky') return { status: 503, html: 'Busy' };
  if (section === 'cat' && position >= 0) {
    return { html: list(`Category ${value}`, range(11 + position * 6, 6), ['/']) };
  }
  if (path === '/mix/e') return { html: article('Mix e', ['/']) };
  if (section === 'mix' && position >= 0) {
    return { html: list(`Mix ${value}`, range(101 + position * 6, 6), ['/']) };
  }
  if (path === '/doc/1') return { html: list('Document 1', range(201, 6), ['/']) };
  if (path === '/doc/2') return { html: article('Document 2', ['/']) };
  if (path === '/100%-free') return { html: list('Free', range(301, 5), ['/']) };
  if (path === '/caf%E9/list' || path === '/tag/caf%E9') return { html: list('Menu', range(401, 5), ['/']) };
  if (section === 'item') {
    return { html: article(`Item number ${value}`, [`/cat/${LETTERS[Number(value) % 5]}`, '/', '/copy']) };
  }
  if (section === 'cal') {
    return { html: article(`Month ${month} of ${value}`, [`/cal/${value}/${Number(month) + 1}`, '/']) };
  }
  return { status: 404, html: 'Not found' };
}

export async function startCyclicSite(): Promise<CyclicSite> {
  const requests = new Map<string, number>();
  const overrides = new Map<string, Reply>();
  const answers: CyclicSite['answers'] = new Map();
  const server = http.createServer((req, res) => {
    const { pathname, searchParams } = new URL(req.url!, 'http://localhost');
    const visits = (requests.get(pathname) ?? 0) + 1;
    requests.set(pathname, visits);
    const reply =
      overrides.get(pathname) ??
      answers.get(pathname)?.(searchParams) ??
      render(pathname, visits, req.socket.localPort!);
    const { status = 200, location, html = '', type = 'text/html' } = reply;
    res.writeHead(status, { 'content-type': type, ...(location ? { location } : {}) });
    res.end(html);
  });
  server.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    requests,
    overrides,
    answers,
    total: () => [...requests.values()].reduce((sum, count) => sum + count, 0),
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
