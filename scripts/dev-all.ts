import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

interface ProcessSpec {
  name: string;
  script: string;
  args: string[];
}

function prefixStream(name: string, stream: NodeJS.ReadableStream | null, target: NodeJS.WriteStream): void {
  if (!stream) return;
  const rl = readline.createInterface({ input: stream });
  rl.on('line', (line) => {
    target.write(`[${name}] ${line}\n`);
  });
}

function terminateChild(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.killed || child.exitCode !== null) return;
  try {
    child.kill(signal);
  } catch {
    void 0;
  }
}

function main(): void {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(currentDir, '..');
  const tsxBin = path.join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const viteBin = path.join(repoRoot, 'node_modules', 'vite', 'bin', 'vite.js');

  const specs: ProcessSpec[] = [
    { name: 'server', script: tsxBin, args: ['watch', 'src/server/index.ts'] },
    { name: 'web', script: viteBin, args: [] },
  ];

  const children: ChildProcess[] = [];
  let shuttingDown = false;

  const shutdown = (signal: NodeJS.Signals, exitCode: number) => {
    if (shuttingDown) return;
    shuttingDown = true;
    for (const child of children) {
      terminateChild(child, signal);
    }
    const forceTimer = setTimeout(() => {
      for (const child of children) {
        terminateChild(child, 'SIGKILL');
      }
      process.exit(exitCode);
    }, 3000);
    forceTimer.unref();

    let remaining = children.filter((c) => c.exitCode === null).length;
    if (remaining === 0) {
      clearTimeout(forceTimer);
      process.exit(exitCode);
      return;
    }
    for (const child of children) {
      if (child.exitCode !== null) continue;
      child.once('exit', () => {
        remaining -= 1;
        if (remaining <= 0) {
          clearTimeout(forceTimer);
          process.exit(exitCode);
        }
      });
    }
  };

  for (const spec of specs) {
    const child = spawn(process.execPath, [spec.script, ...spec.args], {
      cwd: repoRoot,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    prefixStream(spec.name, child.stdout, process.stdout);
    prefixStream(spec.name, child.stderr, process.stderr);

    child.on('error', (err) => {
      process.stderr.write(`[${spec.name}] failed to start: ${err.message}\n`);
      shutdown('SIGTERM', 1);
    });

    child.on('exit', (code, signal) => {
      if (shuttingDown) return;
      const reason = signal ? `signal ${signal}` : `code ${code ?? 0}`;
      process.stderr.write(`[${spec.name}] exited with ${reason}\n`);
      shutdown('SIGTERM', code ?? 0);
    });
  }

  process.on('SIGINT', () => shutdown('SIGINT', 0));
  process.on('SIGTERM', () => shutdown('SIGTERM', 0));
}

main();
