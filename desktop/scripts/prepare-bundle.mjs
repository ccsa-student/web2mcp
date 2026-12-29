import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(currentDir, '..');
const repoRoot = path.resolve(desktopRoot, '..');
const targetDir = path.join(desktopRoot, 'app-dist');

const parts = ['server', 'shared', 'web', 'cli'];

await fs.rm(targetDir, { recursive: true, force: true });
await fs.mkdir(targetDir, { recursive: true });

for (const part of parts) {
  const src = path.join(repoRoot, 'dist', part);
  const dest = path.join(targetDir, part);
  await fs.cp(src, dest, { recursive: true });
}

await fs.writeFile(
  path.join(targetDir, 'package.json'),
  `${JSON.stringify({ type: 'module' }, null, 2)}\n`,
  'utf8',
);

console.log(`Prepared desktop bundle at ${targetDir}`);
