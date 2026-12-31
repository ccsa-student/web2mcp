import http from 'node:http';
import net from 'node:net';

type Mode = 'ok' | 'silent' | 'bad gateway' | 'dropping';

export interface LocalProxyOptions {
  mode?: Mode;
  port?: number;
  login?: string;
  routes?: Record<string, number>;
  onTunnel?(target: string): void;
}

export interface LocalProxy {
  readonly url: string;
  readonly port: number;
  readonly tunnels: string[];
  mode: Mode;
  stop(): Promise<void>;
  start(): Promise<void>;
  close(): Promise<void>;
}

export async function startLocalProxy({
  port = 0,
  login,
  routes = {},
  onTunnel,
  mode = 'ok',
}: LocalProxyOptions = {}): Promise<LocalProxy> {
  const sockets = new Set<net.Socket>();
  const tunnels: string[] = [];
  const expected = login && `Basic ${Buffer.from(login).toString('base64')}`;
  const track = (socket: net.Socket) => {
    sockets.add(socket);
    socket.on('error', () => socket.destroy()).on('close', () => sockets.delete(socket));
  };

  const note = (target: string) => {
    tunnels.push(target);
    onTunnel?.(target);
  };
  const problemOf = (req: http.IncomingMessage) => {
    if (expected && req.headers['proxy-authorization'] !== expected) return 407;
    return proxy.mode === 'bad gateway' ? 502 : undefined;
  };

  const server = http.createServer((req, res) => {
    if (proxy.mode === 'silent') return;
    const problem = problemOf(req);
    if (problem || !URL.canParse(req.url!)) {
      res.writeHead(problem ?? 400, { 'proxy-authenticate': 'Basic realm="proxy"' }).end();
      return;
    }
    const { hostname, port: sitePort, pathname, search } = new URL(req.url!);
    const target = `${hostname}:${sitePort || 80}`;
    const { 'proxy-authorization': _, 'proxy-connection': __, ...headers } = req.headers;
    const forwarded = http.request(
      {
        host: routes[target] ? '127.0.0.1' : hostname,
        port: routes[target] ?? (sitePort || 80),
        path: pathname + search,
        method: req.method,
        headers,
        agent: false,
      },
      (answer) => {
        res.writeHead(answer.statusCode!, answer.headers);
        answer.pipe(res);
      },
    );
    note(target);
    forwarded.on('error', () => res.destroy());
    req.pipe(forwarded);
  });
  server.on('connection', track);
  server.on('connect', (req: http.IncomingMessage, client: net.Socket, head: Buffer) => {
    const target = req.url!;
    const refuse = (status: number) =>
      client.end(
        `HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nproxy-authenticate: Basic realm="proxy"\r\ncontent-length: 0\r\n\r\n`,
      );
    if (proxy.mode === 'silent') return;
    const problem = problemOf(req);
    if (problem) return refuse(problem);
    if (proxy.mode === 'dropping') {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n', () => setTimeout(() => client.destroy(), 5));
      return;
    }
    const { hostname, port: targetPort } = new URL(`tunnel://${target}`);
    const upstream = routes[target]
      ? net.connect(routes[target], '127.0.0.1')
      : net.connect(Number(targetPort), hostname.replace(/^\[|\]$/g, ''));
    track(upstream);
    upstream.once('connect', () => {
      note(target);
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.write(head);
      client.pipe(upstream).pipe(client);
    });
    upstream.on('close', () => client.destroy());
    client.on('close', () => upstream.destroy());
    upstream.once('error', () => client.writable && refuse(502));
  });

  const listen = (at: number) =>
    new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(at, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
  const stop = () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
      for (const socket of sockets) socket.destroy();
    });

  await listen(port);
  const { port: used } = server.address() as net.AddressInfo;
  const proxy: LocalProxy = {
    url: `http://${login ? `${login}@` : ''}127.0.0.1:${used}`,
    port: used,
    tunnels,
    mode,
    stop,
    start: () => listen(used),
    close: stop,
  };
  return proxy;
}
