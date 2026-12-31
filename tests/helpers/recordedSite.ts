import http from 'node:http';
import { gzipSync } from 'node:zlib';

const LOGIN = 'sid=MARKER-COOKIE';

const PAGE = `<!doctype html><html><head><title>Lamp shop</title></head><body>
<h1>Lamp shop</h1>
<form id="order"><input name="note"><button>Order</button></form>
<form id="search"><input name="q"><button>Search</button></form>
<ul></ul>
<script>
const send = (path, body) => fetch(path, body && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const submit = (id, action) => document.getElementById(id).addEventListener('submit', (event) => {
  event.preventDefault();
  action(new FormData(event.target));
});
submit('order', (form) => send('/api/orders', { note: form.get('note') }));
submit('search', (form) => send('/api/items?q=' + encodeURIComponent(form.get('q'))));
send('/api/items').then((answer) => answer.json()).then(({ items }) => {
  document.querySelector('ul').innerHTML = items.map(({ name }) => '<li>' + name + '</li>').join('');
});
fetch('/api/stream');
</script></body></html>`;

const SIGN_IN = `<!doctype html><html><head><title>Sign in</title></head><body>
<form method="post"><input name="password" type="password"><button>Sign in</button></form></body></html>`;

const ITEMS = ['Lamp', 'Desk', 'Chair'].map((name, at) => ({ id: at + 1, name, price: 10 * (at + 1) }));

export interface SeenRequest {
  method: string;
  path: string;
  agent: string;
  cookie: string;
  body: string;
}

export interface RecordedSite {
  url: string;
  requests: SeenRequest[];
  close(): Promise<void>;
}

export async function startRecordedSite(): Promise<RecordedSite> {
  const requests: SeenRequest[] = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { method = 'GET', url: path = '/', headers } = req;
    const cookie = headers.cookie ?? '';
    requests.push({ method, path, agent: headers['user-agent'] ?? '', cookie, body });

    const json = (value: unknown, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
      res.end(JSON.stringify(value));
    };
    const { pathname } = new URL(path, 'http://site.test');
    const id = Number(pathname.split('/').at(-1));
    if (pathname === '/signin' && method === 'POST') {
      res.writeHead(302, { location: '/', 'set-cookie': 'readable=MARKER-COOKIE; Path=/' }).end();
    } else if (pathname === '/logout') {
      res.writeHead(302, { location: '/', 'set-cookie': 'readable=; Path=/' }).end();
    } else if (pathname === '/auth/back') {
      res.writeHead(302, { location: '/', 'set-cookie': 'visit=MARKER-COOKIE; HttpOnly; Path=/' }).end();
    } else if (pathname === '/renewing') {
      res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': `visit=${requests.length}; HttpOnly; Path=/` }).end(PAGE);
    } else if (pathname === '/login' && method === 'POST') {
      res.writeHead(302, { location: '/', 'set-cookie': `${LOGIN}; HttpOnly; Path=/` }).end();
    } else if (['/', '/login', '/signin'].includes(pathname)) {
      res.writeHead(200, { 'content-type': 'text/html' }).end(pathname === '/' ? PAGE : SIGN_IN);
    } else if (pathname === '/graphql') {
      const { query = '', variables = {} } = JSON.parse(body) as { query: string; variables?: { text?: string } };
      const found = ITEMS.filter(({ name }) => !variables.text || name.includes(variables.text));
      json({ data: query.startsWith('mutation') ? { buy: { ok: true } } : { items: found } });
    } else if (pathname === '/api/stream') {
      res.writeHead(200, { 'content-type': 'application/json' }).write('{');
    } else if (pathname === '/api/hop') {
      res.writeHead(302, { location: '/api/items' }).end();
    } else if (pathname === '/api/huge') {
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
      res.end(gzipSync(JSON.stringify({ items: [{ text: 'a'.repeat(3_000_000) }] })));
    } else if (pathname === '/api/orders' && method === 'POST') {
      json({ id: 88123 }, 201);
    } else if (pathname.startsWith('/api/orders/')) {
      if (cookie.includes(LOGIN)) json({ id, item: 'Lamp', note: 'MARKER-ANSWER' });
      else json({ error: 'Sign in first' }, 401);
    } else if (pathname === '/any/shown') {
      const lamp = { id: 1, name: 'Lamp' };
      const answers = [
        { groups: { lamps: [lamp] } },
        { groups: { MARKER: [lamp] } },
        { groups: { lamps: [{ ...lamp, MARKER: 1 }] }, paging: { MARKER: { next: '/any/shown?page=2' } } },
      ];
      json(answers[requests.filter(({ path }) => path === '/any/shown').length - 1]);
    } else if (pathname === '/any/keyed') {
      json({ MARKERKEY: ITEMS });
    } else if (pathname === '/api/items' || pathname.startsWith('/any/')) {
      json({ items: ITEMS });
    } else if (pathname.startsWith('/api/items/')) {
      json(ITEMS[id - 1] ?? ITEMS[0]);
    } else {
      json({ error: 'Not found' }, 404);
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
