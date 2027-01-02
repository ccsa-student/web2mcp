import { discoverSite } from '../src/server/discovery/discoverSite.js';
import type { FetchOptions } from '../src/server/discovery/fetcher.js';
import { extractToolData } from '../src/server/healing/contractValidator.js';
import { executeTool } from '../src/server/healing/healingEngine.js';
import type { Item } from './benchmark-grade.js';
import { gradeRepair, type PagePair, type RepairGrade } from './benchmark-repair-grade.js';

const serve = (url: string, html: string) =>
  ({
    maxRetries: 0,
    useHeadless: false,
    lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
    fetchImpl: async (input) =>
      String(input) === url
        ? new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } })
        : new Response('Not found', { status: 404 }),
  }) satisfies FetchOptions;

const rowsOf = (data: unknown): Item[] => (Array.isArray(data) ? data : data ? [data as Item] : []);

export async function runPair(pair: PagePair): Promise<RepairGrade> {
  const blueprint = await discoverSite({
    url: pair.url,
    readPublished: false,
    aiAssist: false,
    ...serve(pair.url, pair.before),
  });
  const tool =
    blueprint.tools.find(({ kind }) => kind === 'collection') ?? blueprint.tools.find(({ kind }) => kind === 'detail');
  if (!tool) return { needed: false, outcome: 'not measured', reason: 'no tool was found on the old page' };
  const read = (html: string): Item[] => rowsOf(extractToolData(html, tool, pair.url).data);
  const result = await executeTool({
    blueprint,
    toolName: tool.name,
    dryRun: true,
    disableLlm: true,
    fetchOptions: serve(pair.url, pair.after),
  });
  return gradeRepair(pair, read(pair.before), read(pair.after), {
    ok: result.ok,
    healed: result.healed,
    items: rowsOf(result.data),
    issues: result.validation.issues,
  });
}
