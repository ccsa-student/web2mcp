import fsp from 'node:fs/promises';
import path from 'node:path';
import type { SiteBlueprint, ToolSpec } from '../src/shared/types.js';
import { discoverSite } from '../src/server/discovery/discoverSite.js';
import { closeHeadlessBrowser } from '../src/server/discovery/fetcher.js';
import { executeTool } from '../src/server/healing/healingEngine.js';

interface EvalSiteTarget {
  label: string;
  url: string;
  category: 'html_list' | 'html_table' | 'html_dl' | 'js_spa' | 'json_spa';
  useHeadless?: boolean;
}

interface EvalSiteResult {
  label: string;
  url: string;
  category: EvalSiteTarget['category'];
  discoveryOk: boolean;
  executionOk: boolean;
  itemCount: number;
  uniqueRatio: number;
  toolCount: number;
  primaryToolName?: string;
  primarySourceMode?: string;
  selectorCleanRatio: number;
  fieldCleanRatio: number;
  capturedApiCount: number;
  promotedApiCount: number;
  durationMs: number;
  error?: string;
}

const EVAL_TARGETS: EvalSiteTarget[] = [
  {
    label: 'Books to Scrape',
    url: 'https://books.toscrape.com/',
    category: 'html_list',
  },
  {
    label: 'Quotes to Scrape',
    url: 'https://quotes.toscrape.com/',
    category: 'html_list',
  },
  {
    label: 'Hacker News',
    url: 'https://news.ycombinator.com/',
    category: 'html_table',
  },
  {
    label: 'Lobsters',
    url: 'https://lobste.rs/',
    category: 'html_list',
  },
  {
    label: 'Quotes JS SPA',
    url: 'https://quotes.toscrape.com/js/',
    category: 'js_spa',
    useHeadless: true,
  },
  {
    label: 'Crates.io Crates',
    url: 'https://crates.io/crates',
    category: 'json_spa',
    useHeadless: true,
  },
  {
    label: 'OpenRouter Models',
    url: 'https://openrouter.ai/models',
    category: 'json_spa',
    useHeadless: true,
  },
  {
    label: 'Scrape This Site Countries',
    url: 'https://www.scrapethissite.com/pages/simple/',
    category: 'html_list',
  },
  {
    label: 'Scrape This Site Hockey Table',
    url: 'https://www.scrapethissite.com/pages/forms/',
    category: 'html_table',
  },
  {
    label: 'HTTPBin HTML',
    url: 'https://httpbin.org/html',
    category: 'html_dl',
  },
  {
    label: 'Claude Articles',
    url: 'https://claude.com/resources/articles',
    category: 'html_list',
  },
  {
    label: 'Linear Changelog',
    url: 'https://linear.app/changelog',
    category: 'html_list',
  },
];

function parseCliArgs(argv: string[]): {
  maxSites?: number;
  spasOnly: boolean;
  jsonOut?: string;
} {
  let maxSites: number | undefined;
  let spasOnly = false;
  let jsonOut: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--spas-only') {
      spasOnly = true;
    } else if (arg === '--max-sites' && argv[i + 1]) {
      const parsed = Number.parseInt(argv[i + 1], 10);
      if (Number.isFinite(parsed) && parsed > 0) {
        maxSites = parsed;
      }
      i++;
    } else if (arg.startsWith('--max-sites=')) {
      const parsed = Number.parseInt(arg.slice('--max-sites='.length), 10);
      if (Number.isFinite(parsed) && parsed > 0) {
        maxSites = parsed;
      }
    } else if (arg === '--json-out' && argv[i + 1]) {
      jsonOut = argv[i + 1];
      i++;
    } else if (arg.startsWith('--json-out=')) {
      jsonOut = arg.slice('--json-out='.length);
    }
  }

  return { maxSites, spasOnly, jsonOut };
}

function isCleanSelector(selector: string | undefined): boolean {
  if (!selector) return true;
  const trimmed = selector.trim().toLowerCase();
  if (!trimmed) return false;
  if (trimmed === 'div' || trimmed === 'span') return false;
  if (/:nth-of-type\(\d+\)/i.test(trimmed)) return false;
  return true;
}

function scoreBlueprintCleanliness(bp: SiteBlueprint): {
  selectorCleanRatio: number;
  fieldCleanRatio: number;
} {
  let totalSelectors = 0;
  let cleanSelectors = 0;
  let totalFields = 0;
  let cleanFields = 0;

  for (const tool of bp.tools) {
    if (tool.sourceMode !== 'json_api' && tool.containerSelector) {
      totalSelectors++;
      if (isCleanSelector(tool.containerSelector)) {
        cleanSelectors++;
      }
    }
    for (const field of tool.fields) {
      totalFields++;
      if (!/^field_\d+$/i.test(field.name)) {
        cleanFields++;
      }
      if (field.strategy === 'css') {
        totalSelectors++;
        if (isCleanSelector(field.selector)) {
          cleanSelectors++;
        }
      }
    }
  }

  return {
    selectorCleanRatio: totalSelectors > 0 ? cleanSelectors / totalSelectors : 1,
    fieldCleanRatio: totalFields > 0 ? cleanFields / totalFields : 1,
  };
}

function pickPrimaryTool(bp: SiteBlueprint): ToolSpec | undefined {
  return (
    bp.tools.find((t) => t.sourceMode === 'json_api') ??
    bp.tools.find((t) => t.kind === 'collection') ??
    bp.tools[0]
  );
}

async function evaluateTarget(target: EvalSiteTarget): Promise<EvalSiteResult> {
  const startedAt = Date.now();
  try {
    const blueprint = await discoverSite({
      url: target.url,
      name: target.label,
      useHeadless: target.useHeadless,
      timeoutMs: 18000,
      maxRetries: 1,
    });

    const primaryTool = pickPrimaryTool(blueprint);
    const { selectorCleanRatio, fieldCleanRatio } = scoreBlueprintCleanliness(blueprint);
    const capturedApiCount = blueprint.capturedApis?.length ?? 0;
    const promotedApiCount = blueprint.tools.filter((t) => t.sourceMode === 'json_api').length;

    if (!primaryTool) {
      return {
        label: target.label,
        url: target.url,
        category: target.category,
        discoveryOk: true,
        executionOk: false,
        itemCount: 0,
        uniqueRatio: 0,
        toolCount: blueprint.tools.length,
        selectorCleanRatio,
        fieldCleanRatio,
        capturedApiCount,
        promotedApiCount,
        durationMs: Date.now() - startedAt,
        error: 'No tools discovered',
      };
    }

    const execRes = await executeTool({
      blueprint,
      toolName: primaryTool.name,
      params: {},
      autoHeal: false,
      dryRun: true,
      fetchOptions: { timeoutMs: 18000, maxRetries: 1 },
    });

    return {
      label: target.label,
      url: target.url,
      category: target.category,
      discoveryOk: true,
      executionOk: execRes.ok,
      itemCount: execRes.itemCount,
      uniqueRatio: Number(computeUniqueRatio(execRes.data).toFixed(3)),
      toolCount: blueprint.tools.length,
      primaryToolName: primaryTool.name,
      primarySourceMode: primaryTool.sourceMode ?? 'html',
      selectorCleanRatio,
      fieldCleanRatio,
      capturedApiCount,
      promotedApiCount,
      durationMs: Date.now() - startedAt,
      ...(execRes.ok ? {} : { error: execRes.error ?? 'Execution failed' }),
    };
  } catch (err) {
    return {
      label: target.label,
      url: target.url,
      category: target.category,
      discoveryOk: false,
      executionOk: false,
      itemCount: 0,
      uniqueRatio: 0,
      toolCount: 0,
      selectorCleanRatio: 0,
      fieldCleanRatio: 0,
      capturedApiCount: 0,
      promotedApiCount: 0,
      durationMs: Date.now() - startedAt,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function computeUniqueRatio(data: unknown): number {
  if (!Array.isArray(data) || data.length === 0) return 0;
  const seen = new Set<string>();
  for (const item of data) {
    if (item && typeof item === 'object') {
      const rec = item as Record<string, unknown>;
      const rawUrl = typeof rec.url === 'string' ? rec.url.trim().toLowerCase() : '';
      seen.add(rawUrl.length > 0 ? `url:${rawUrl}` : `json:${JSON.stringify(rec)}`);
    } else {
      seen.add(String(item));
    }
  }
  return seen.size / data.length;
}

function formatPct(ratio: number): string {
  return `${Math.round(ratio * 100)}%`;
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  let targets = args.spasOnly
    ? EVAL_TARGETS.filter((t) => t.category === 'js_spa' || t.category === 'json_spa')
    : [...EVAL_TARGETS];

  if (args.maxSites !== undefined) {
    targets = targets.slice(0, args.maxSites);
  }

  const results: EvalSiteResult[] = [];
  try {
    for (const target of targets) {
      const res = await evaluateTarget(target);
      results.push(res);
      const statusTag = res.discoveryOk && res.executionOk ? 'PASS' : 'FAIL';
      console.log(
        `[${statusTag}] ${res.label} (${res.category}) | tools=${res.toolCount} items=${res.itemCount} uniq=${formatPct(res.uniqueRatio)} mode=${res.primarySourceMode ?? '-'} sel=${formatPct(res.selectorCleanRatio)} fields=${formatPct(res.fieldCleanRatio)} xhr=${res.capturedApiCount}/${res.promotedApiCount} (${res.durationMs}ms)${res.error ? ` | ${res.error}` : ''}`,
      );
    }
  } finally {
    await closeHeadlessBrowser();
  }

  const total = results.length;
  const discoveryPassed = results.filter((r) => r.discoveryOk).length;
  const executionPassed = results.filter((r) => r.executionOk).length;
  const discoveredResults = results.filter((r) => r.discoveryOk);
  const avgSelectorClean =
    discoveredResults.length > 0
      ? discoveredResults.reduce((sum, r) => sum + r.selectorCleanRatio, 0) /
        discoveredResults.length
      : 0;
  const avgFieldClean =
    discoveredResults.length > 0
      ? discoveredResults.reduce((sum, r) => sum + r.fieldCleanRatio, 0) / discoveredResults.length
      : 0;
  const totalCapturedApis = results.reduce((sum, r) => sum + r.capturedApiCount, 0);
  const totalPromotedApis = results.reduce((sum, r) => sum + r.promotedApiCount, 0);

  const summary = {
    timestamp: new Date().toISOString(),
    totalSites: total,
    discoveryOk: discoveryPassed,
    executionOk: executionPassed,
    avgSelectorCleanRatio: Number(avgSelectorClean.toFixed(3)),
    avgFieldCleanRatio: Number(avgFieldClean.toFixed(3)),
    totalCapturedApis,
    totalPromotedApis,
    results,
  };

  console.log('\n=== web2mcp Live Evaluation Summary ===');
  console.log(
    `Sites: ${total} | Discovery OK: ${discoveryPassed}/${total} | Execution OK: ${executionPassed}/${total}`,
  );
  console.log(
    `Avg Selector Cleanliness: ${formatPct(avgSelectorClean)} | Avg Field Cleanliness: ${formatPct(avgFieldClean)}`,
  );
  console.log(`Captured XHR APIs: ${totalCapturedApis} | Promoted API Tools: ${totalPromotedApis}`);

  if (args.jsonOut) {
    const outPath = path.resolve(process.cwd(), args.jsonOut);
    await fsp.mkdir(path.dirname(outPath), { recursive: true });
    await fsp.writeFile(outPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
    console.log(`JSON report written to ${outPath}`);
  }
}

void main();
