import readline from 'node:readline';
import { startLocalProxy } from '../tests/helpers/localProxy.js';

const PORTS = [8901, 8902, 8903];

async function main(): Promise<void> {
  const proxies = await Promise.all(
    PORTS.map((port, at) =>
      startLocalProxy({ port, login: 'demo:demo', onTunnel: (target) => console.log(`proxy ${at + 1} -> ${target}`) }),
    ),
  );
  console.log('Paste these lines into Settings > Proxies:\n');
  for (const { url } of proxies) console.log(url);
  console.log('\nType 1, 2 or 3 and press Enter to stop or start a proxy. Press Ctrl+C to end.\n');

  const running = proxies.map(() => true);
  const input = readline.createInterface({ input: process.stdin });
  input.on('line', async (line) => {
    const at = Number(line.trim()) - 1;
    if (!proxies[at]) return;
    running[at] = !running[at];
    await (running[at] ? proxies[at].start() : proxies[at].stop());
    console.log(`proxy ${at + 1} ${running[at] ? 'started' : 'stopped'}`);
  });
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
