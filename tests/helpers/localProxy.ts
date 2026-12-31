import http from 'node:http';
import net from 'node:net';

export interface LocalProxyOptions {
  port?: number;
  login?: string;
  routes?: Record<string, number>;
  onTunnel?(target: string): void;
}

export interface LocalProxy {
  readonly url: string;
  readonly port: number;
  readonly tunnels: string[];
  mode: 'ok' | 'silent' | 'bad gateway';
  stop(): Promise<void>;
  start(): Promise<void>;
  close(): Promise<void>;
}

export async function startLocalProxy({
  port = 0,
  login,
  routes = {},
  onTunnel,
}: LocalProxyOptions = {}): Promise<LocalProxy> {
  const sockets = new Set<net.Socket>();
  const tunnels: string[] = [];
  const expected = login && `Basic ${Buffer.from(login).toString('base64')}`;
  const track = (socket: net.Socket) => {
    sockets.add(socket);
    socket.on('error', () => socket.destroy()).on('close', () => sockets.delete(socket));
  };

  const server = http.createServer((_req, res) => res.writeHead(405).end());
  server.on('connection', track);
  server.on('connect', (req: http.IncomingMessage, client: net.Socket, head: Buffer) => {
    const target = req.url!;
    const refuse = (status: string) => client.end(`HTTP/1.1 ${status}\r\ncontent-length: 0\r\n\r\n`);
    if (proxy.mode === 'silent') return;
    if (expected && req.headers['proxy-authorization'] !== expected) return refuse('407 Proxy Authentication Required');
    if (proxy.mode === 'bad gateway') return refuse('502 Bad Gateway');
    const { hostname, port: targetPort } = new URL(`tunnel://${target}`);
    const upstream = routes[target]
      ? net.connect(routes[target], '127.0.0.1')
      : net.connect(Number(targetPort), hostname.replace(/^\[|\]$/g, ''));
    track(upstream);
    upstream.once('connect', () => {
      tunnels.push(target);
      onTunnel?.(target);
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.write(head);
      client.pipe(upstream).pipe(client);
    });
    upstream.on('close', () => client.destroy());
    client.on('close', () => upstream.destroy());
    upstream.once('error', () => client.writable && refuse('502 Bad Gateway'));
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
    mode: 'ok',
    stop,
    start: () => listen(used),
    close: stop,
  };
  return proxy;
}
