import http from 'node:http';
import type { ToolSpec } from '../../src/shared/types.js';

const orderPage = (form = '', extra = '') => `<!doctype html><title>Lamp shop</title>
<form method="post" ${form}><label>Note <input name="note"></label><button id="place-order">Place order</button></form>${extra}`;

const frameOrder = orderPage('target="answer"', '<iframe name="answer"></iframe>');
const sendOrder = `fetch(location.href, { method: 'POST', body: new URLSearchParams(new FormData(this)) })`;
const fetchOrder = orderPage(`onsubmit="event.preventDefault(); ${sendOrder}"`);

const listPage = (action: string) =>
  orderPage(
    '',
    `<form method="post" action="${action}"><select onchange="this.form.submit()"><option>1<option>2</select></form>`,
  );

const overtakenOrder = orderPage(`onsubmit="setTimeout(() => (location.href = '/thanks'), 200)"`);

const PAGES: Record<string, string> = {
  fetch: fetchOrder,
  'fetch 500': fetchOrder,
  'fetch never': fetchOrder,
  'fetch json': fetchOrder,
  'thanks never': orderPage(
    `onsubmit="event.preventDefault(); setTimeout(() => ${sendOrder}.then(() => (location.href = '/thanks')), 1500)"`,
  ),
  late: orderPage(
    `onsubmit="event.preventDefault(); fetch('/token').then(() => setTimeout(() => this.submit(), 1000))"`,
  ),
  token: orderPage(
    `onsubmit="event.preventDefault(); fetch('/token', { method: 'POST' }).then(() => setTimeout(() => this.submit(), 600))"`,
  ),
  nothing: orderPage('onsubmit="event.preventDefault()"'),
  'list never': orderPage('', '<select onchange="document.forms[0].submit()"><option>1<option>2</select>'),
  'list cut': listPage('/cut'),
  'list 404': listPage('/gone'),
  quick: orderPage(
    '',
    `<script>document.forms[0].onsubmit = async (event) => {
      event.preventDefault();
      for (let sent = 0; sent < 6; sent++) {
        await fetch('/token', { method: 'POST' });
        await new Promise((resolve) => setTimeout(resolve, 700));
      }
      event.target.submit();
    }</script>`,
  ),
  aside: orderPage(
    `onsubmit="event.preventDefault(); ${sendOrder}; navigator.sendBeacon('/gone'); fetch('//localhost:' + location.port, { method: 'POST', mode: 'no-cors' })"`,
  ),
  moved: orderPage(
    'onsubmit="event.preventDefault(); setTimeout(() => this.submit(), 150)"',
    `<script>onload = () => setTimeout(() => (location.href = '/moved'), 50)</script>`,
  ),
  overtaken: overtakenOrder,
  'overtaken broken': overtakenOrder,
  'link 500': '<input name="note"><a id="place-order" href="/broken">Place order</a>',
  covered: orderPage('', '<div style="position: fixed; inset: 0">click action done</div>'),
  frame: frameOrder,
  'frame 500': frameOrder,
  confirm: orderPage(`onsubmit="return confirm('Sure? '.repeat(50))"`),
  prompt: orderPage(`onsubmit="return prompt('How many\\nlamps?') !== null"`),
  alert: orderPage(`onsubmit="alert('Thank you')"`),
  leaving: orderPage('onsubmit="window.onbeforeunload = (event) => event.preventDefault()"'),
  window: orderPage('target="_blank"'),
  blank: orderPage(`onsubmit="window.open('')"`),
};

export interface OrderSite {
  url: string;
  orders: { note: string }[];
  tool: ToolSpec;
  release(): void;
  close(): Promise<void>;
}

export async function startOrderSite(): Promise<OrderSite> {
  const orders: { note: string }[] = [];
  const held: http.ServerResponse[] = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const note = new URLSearchParams(body).get('note');
    const { pathname, searchParams } = new URL(req.url!, 'http://site.test');
    const answer = searchParams.get('answer') ?? '';
    const show = (html: string, status = 200) =>
      res.writeHead(status, { 'content-type': 'text/html' }).end(html);
    const redirect = (status: number, location: string) => res.writeHead(status, { location });

    if (pathname === '/thanks') {
      if (note !== null) orders.push({ note });
      const thanked = /note=([^;]*)/.exec(req.headers.cookie ?? '')?.[1];
      show(`<p>${thanked ? `Thank you, ${decodeURIComponent(thanked)}` : 'Nothing ordered'}</p><p hidden>Hidden</p>`);
    } else if (pathname === '/login') {
      show('<p>Please log in</p>');
    } else if (pathname === '/token') {
      res.end();
    } else if (pathname === '/gone') {
      redirect(303, '/nowhere').end();
    } else if (pathname === '/cut') {
      req.socket.destroy();
    } else if (pathname === '/broken') {
      show(`<script>location.href = '/thanks'</script>`, 500);
    } else if (pathname === '/loop') {
      redirect(302, '/loop').end();
    } else if (pathname === '/moved') {
      redirect(302, '/order').end();
    } else if (pathname !== '/order') {
      show('Not found', 404);
    } else if (req.method === 'GET') {
      show(`${PAGES[answer] ?? orderPage()}<p>Orders: ${orders.length}</p>`, answer === 'page 404' ? 404 : 200);
    } else if (answer === '307') {
      redirect(307, '/order').end();
    } else {
      orders.push({ note: note ?? '' });
      if (answer.endsWith('500')) {
        show(answer === 'moving 500' ? `<script>location.href = '/thanks'</script>` : '<p>Broken</p>', 500);
      } else if (answer === 'fetch json') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify([{ note }]));
      } else if (answer === 'drop') {
        req.socket.destroy();
      } else if (answer === 'hash') {
        redirect(303, '/order?answer=hash#done').end();
      } else if (answer === 'login') {
        redirect(303, '/login').end();
      } else if (answer === 'cut') {
        redirect(303, '/cut').end();
      } else if (answer === 'blocked') {
        redirect(303, 'http://169.254.169.254/').end();
      } else {
        res.setHeader('set-cookie', `note=${encodeURIComponent(note ?? '')}; Path=/`);
        redirect(303, answer === 'overtaken broken' ? '/broken' : '/thanks');
        if (answer.endsWith('never') || answer === 'window') held.push(res);
        else if (answer.startsWith('overtaken')) setTimeout(() => res.end(), 1000);
        else res.end();
      }
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  const url = `http://127.0.0.1:${port}`;
  return {
    url,
    orders,
    tool: {
      id: 'tool_place_order',
      name: 'place_order',
      description: 'Order a lamp',
      kind: 'action',
      method: 'GET',
      urlTemplate: `${url}/order`,
      params: [{ name: 'note', type: 'string', description: 'Note', required: true }],
      fields: [],
      actionSteps: [
        { type: 'fill', selector: '[name="note"]', paramName: 'note' },
        { type: 'click', selector: '#place-order', description: 'Place order' },
      ],
    },
    release: () => held.splice(0).forEach((res) => res.end()),
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
