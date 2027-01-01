import fsp from 'node:fs/promises';
import type { SiteBlueprint, ToolSpec } from '../src/shared/types.js';
import { discoverSite } from '../src/server/discovery/discoverSite.js';
import { closeHeadlessBrowser } from '../src/server/discovery/fetcher.js';
import { fetchWithHeadlessBrowser } from '../src/server/discovery/headlessBrowser.js';
import { executeTool } from '../src/server/healing/healingEngine.js';
import { gradeBest, type Expectation, type Grade, type Item, type Run } from './benchmark-grade.js';
import { closeLivePages, loadLivePage, oncePerUrl } from './benchmark-page.js';

interface SiteResult extends Grade {
  category: string;
  name: string;
  tool?: string;
  toolRank: number;
  items: number;
  durationMs: number;
}

type ToolRun = Run & { tool?: string };

const LEVELS = ['unreachable', 'reachable', 'right list', 'right fields', 'true values'];

function flag(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : undefined;
}

const SITE_TIMEOUT_MS = 120_000;

function listTools(blueprint: SiteBlueprint): ToolSpec[] {
  const lists = blueprint.tools.filter((tool) => tool.kind === 'collection' || tool.sourceMode === 'json_api');
  return lists.length > 0 ? lists : blueprint.tools.slice(0, 1);
}

const isItem = (value: unknown): value is Item => typeof value === 'object' && value !== null && !Array.isArray(value);

async function callTools(site: Expectation): Promise<ToolRun[]> {
  try {
    const blueprint = await discoverSite({
      url: site.url,
      name: site.name,
      useHeadless: site.needsBrowser || undefined,
      compareWithBrowser: true,
      timeoutMs: 18000,
      maxRetries: 1,
    });
    const runs: ToolRun[] = [];
    const headlessAdapter = oncePerUrl(fetchWithHeadlessBrowser);
    for (const tool of listTools(blueprint)) {
      const result = await executeTool({
        blueprint,
        toolName: tool.name,
        params: {},
        autoHeal: false,
        dryRun: true,
        fetchOptions: { timeoutMs: 18000, maxRetries: 1, headlessAdapter },
      });
      runs.push({
        tool: tool.name,
        items: Array.isArray(result.data) ? result.data.filter(isItem) : [],
        images: tool.fields.filter((field) => field.valueType === 'image').map((field) => field.name),
        ...(result.ok ? {} : { error: result.error ?? 'execution failed' }),
      });
    }
    return runs.length > 0 ? runs : [{ items: [], error: 'no tools discovered' }];
  } catch (err) {
    return [{ items: [], error: err instanceof Error ? err.message : String(err) }];
  }
}

async function gradeSite(site: Expectation): Promise<Omit<SiteResult, 'durationMs'>> {
  const runs = await callTools(site);
  const page = runs.some((run) => run.items.length > 0) ? await loadLivePage(site.url) : undefined;
  const { at, ...result } = gradeBest(site, runs, page);
  return { category: site.category, name: site.name, tool: runs[at].tool, toolRank: at + 1, items: runs[at].items.length, ...result };
}

async function runSite(site: Expectation): Promise<SiteResult> {
  const startedAt = Date.now();
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<Omit<SiteResult, 'durationMs'>>((resolve) => {
    timer = setTimeout(
      () =>
        resolve({
          category: site.category,
          name: site.name,
          toolRank: 1,
          items: 0,
          level: 0,
          reason: `no answer within ${SITE_TIMEOUT_MS / 1000} seconds`,
          outOfDate: [],
        }),
      SITE_TIMEOUT_MS,
    );
  });
  const result = await Promise.race([gradeSite(site), late]);
  clearTimeout(timer);
  return { ...result, durationMs: Date.now() - startedAt };
}

function describe(result: SiteResult): string {
  const missed = result.reason ? ` | missed "${LEVELS[result.level + 1]}": ${result.reason}` : '';
  const stale = result.outOfDate.length > 0 ? ` | expectation out of date: ${result.outOfDate.join(', ')}` : '';
  return `[L${result.level}] ${result.name} | ${result.items} items${result.tool ? ` via ${result.tool}${result.toolRank > 1 ? ` (list ${result.toolRank} of the site)` : ''}` : ''}${missed}${stale}`;
}

async function main(): Promise<void> {
  const file = new URL('../benchmark/expectations.json', import.meta.url);
  const { sites } = JSON.parse(await fsp.readFile(file, 'utf8')) as { sites: Expectation[] };
  const only = flag('only')?.toLowerCase();
  const chosen = sites.filter((site) => !only || `${site.category} ${site.name}`.toLowerCase().includes(only));
  const results: SiteResult[] = [];
  let next = 0;
  try {
    await Promise.all(
      Array.from({ length: Number(flag('concurrency') ?? 3) }, async () => {
        while (next < chosen.length) {
          const index = next++;
          results[index] = await runSite(chosen[index]);
          console.log(describe(results[index]));
        }
      }),
    );
  } finally {
    await closeLivePages();
    await closeHeadlessBrowser();
  }

  const reached = (rows: SiteResult[], level: number): number => rows.filter((row) => row.level >= level).length;
  console.log('');
  for (const category of [...new Set(results.map((row) => row.category))]) {
    const rows = results.filter((row) => row.category === category);
    console.log(`${category}: ${reached(rows, 3)} of ${rows.length} with the right fields, ${reached(rows, 4)} with true values`);
  }
  console.log(
    `\nAll ${results.length} sites: ${[1, 2, 3, 4].map((level) => `${reached(results, level)} ${LEVELS[level]}`).join(', ')}`,
  );
  const firstList = results.filter((row) => row.level >= 2 && row.toolRank === 1).length;
  console.log(`Right list from the first list tool: ${firstList}; from another list tool of the same site: ${reached(results, 2) - firstList}`);

  const jsonOut = flag('json-out');
  if (jsonOut) await fsp.writeFile(jsonOut, JSON.stringify({ ranAt: new Date().toISOString(), results }, null, 2), 'utf8');
}

main().then(
  () => process.exit(),
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
