import fsp from 'node:fs/promises';
import { archivedPairs } from './benchmark-repair-archive.js';
import { describeTotals, type PagePair, type RepairGrade } from './benchmark-repair-grade.js';
import { madePairs } from './benchmark-repair-pages.js';
import { runPair } from './benchmark-repair-run.js';

const RECORD = new URL('../benchmark/repair-results.txt', import.meta.url);

const describe = ({ page, change }: PagePair, { outcome, reason }: RepairGrade): string =>
  `[${outcome}] ${page} | ${change}${reason ? ` | ${reason}` : ''}`;

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const only = args.includes('--only') ? args[args.indexOf('--only') + 1]?.toLowerCase() : undefined;
  const record = args.includes('--record');
  if (record && only) throw new Error('--record needs every page pair, so leave out --only');
  const withArchive = args.includes('--archive');
  const file = withArchive ? args[args.indexOf('--archive') + 1] : undefined;
  if (withArchive && !file) throw new Error('--archive needs a file');
  if (record && file) throw new Error('--record keeps only the made pairs, so leave out --archive');
  const wanted = (label: string): boolean => !only || label.toLowerCase().includes(only);
  const archived = file
    ? await archivedPairs(file, { baseUrl: process.env.WEB2MCP_ARCHIVE_URL?.trim() || undefined }, wanted)
    : [];

  const pairs = [...madePairs().filter(({ page, change }) => wanted(`${page} ${change}`)), ...archived];
  const grades: RepairGrade[] = [];
  for (const pair of pairs) grades.push(await runPair(pair));

  const report = `${pairs.map((pair, at) => describe(pair, grades[at])).join('\n')}\n\n${describeTotals(grades)}`;
  console.log(report);
  if (record) await fsp.writeFile(RECORD, `${report}\n`, 'utf8');
}

main().then(
  () => process.exit(),
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
