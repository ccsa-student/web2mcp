import http from 'node:http';
import type { ToolSpec } from '../../src/shared/types.js';

const orderPage = (form = '', extra = '') => `<!doctype html><title>Lamp shop</title>
<form method="post" ${form}><label>Note <input name="note"></label><button id="place-order">Place order</button></form>${extra}`;

const PAGES: Record<string, string> = {
  covered: orderPage('', '<div style="position: fixed; inset: 0">click action done</div>'),
  frame: orderPage('target="answer"', '<iframe name="answer"></iframe>'),
  confirm: orderPage(`onsubmit="return confirm('Sure? '.repeat(50))"`),
  prompt: orderPage(`onsubmit="return prompt('How many?') !== null"`),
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
    } else if (pathname !== '/order') {
      show('Not found', 404);
    } else if (req.method === 'GET') {
      show(`${PAGES[answer] ?? orderPage()}<p>Orders: ${orders.length}</p>`);
    } else if (answer === '307') {
      redirect(307, '/order').end();
    } else {
      orders.push({ note: note ?? '' });
      if (answer === '500') {
        show('<p>Broken</p>', 500);
      } else if (answer === 'drop') {
        req.socket.destroy();
      } else if (answer === 'hash') {
        redirect(303, '/order?answer=hash#done').end();
      } else {
        res.setHeader('set-cookie', `note=${encodeURIComponent(note ?? '')}; Path=/`);
        redirect(303, '/thanks');
        if (answer === 'never' || answer === 'window') held.push(res);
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
