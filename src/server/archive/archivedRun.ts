import * as cheerio from 'cheerio';
import { effectOf } from '../../shared/requests.js';
import type { ExecutionResult, SiteBlueprint } from '../../shared/types.js';
import { carriesLogin } from '../discovery/fetcher.js';
import { describeTrust } from '../healing/answerTrust.js';
import { isAuthProtectedSite, resolveSessionContext } from '../healing/authGuard.js';
import { extractToolData, validateExtraction } from '../healing/contractValidator.js';
import { judgeEmpty } from '../healing/emptySearch.js';
import { usesBrowser } from '../healing/healingEngine.js';
import { pageText } from '../healing/knownItem.js';
import { withPrices } from '../healing/priceValues.js';
import { buildToolRequestUrl } from '../healing/toolUrlBuilder.js';
import type { SessionVault } from '../store/sessionVault.js';
import { readArchivedCopy, type ArchiveOptions } from './waybackArchive.js';

export type ArchivedResult = ExecutionResult & { archived: { date: string; address: string } };

export async function runArchived(
  blueprint: SiteBlueprint,
  toolName: string,
  params: Record<string, unknown>,
  date: string,
  { sessionVault, ...archive }: ArchiveOptions & { sessionVault?: SessionVault } = {},
): Promise<ArchivedResult> {
  const startedAt = Date.now();
  const tool = blueprint.tools.find(({ name }) => name === toolName);
  if (!tool) throw new Error(`Tool "${toolName}" not found`);
  if (tool.kind === 'action' || effectOf(tool) === 'changes') {
    throw new Error(`"${toolName}" changes the site, so it cannot run on an archived copy. --at works only for tools that read a page.`);
  }
  if (tool.sourceMode === 'json_api') {
    throw new Error(`"${toolName}" reads a JSON API. The archive keeps pages, not API answers, so --at cannot run it.`);
  }
  const session = await resolveSessionContext(sessionVault, blueprint);
  if (isAuthProtectedSite(blueprint, session) || carriesLogin(blueprint.headers)) {
    throw new Error(`"${toolName}" needs a login. Your login is never sent to the archive, so --at cannot run it.`);
  }
  if (tool.kind === 'detail' && params.query && !params.url) {
    throw new Error(`With --at, give "url" for "${toolName}": looking an item up by "query" needs the live list.`);
  }
  const target = buildToolRequestUrl(tool, params);
  if (usesBrowser(blueprint, tool, new URL(target).origin === blueprint.origin)) {
    throw new Error(`"${toolName}" needs a browser to draw its page, and an archived copy is read as plain HTML, so --at cannot run it.`);
  }

  const copy = await readArchivedCopy(target, date, archive);
  const extraction = extractToolData(copy.html, tool, copy.pageUrl, params);
  const empty =
    extraction.rawItemCount === 0
      ? judgeEmpty(tool, params, { text: pageText(cheerio.load(copy.html)), askedUrl: target, finalUrl: copy.pageUrl })
      : undefined;
  const validation = validateExtraction(tool, extraction, copy.html, {
    httpStatus: 200,
    allowEmptySearch: empty?.isAllowed,
  });
  const result: ArchivedResult = {
    ok: validation.valid,
    siteId: blueprint.id,
    toolName,
    url: copy.pageUrl,
    archived: { date: copy.date, address: copy.address },
    sourceMode: 'html',
    blueprintVersion: blueprint.version,
    data: withPrices(extraction.data),
    itemCount: Array.isArray(extraction.data) ? extraction.data.length : extraction.rawItemCount,
    pagesFetched: 1,
    healed: false,
    ...(validation.valid && empty?.isAllowed ? { unreadPage: true as const } : {}),
    validation,
    ...(validation.valid
      ? {}
      : {
          error: `The tool could not read the copy of ${copy.date}: ${validation.issues.join('; ')}. The page may have looked different then.`,
          errorKind: 'dom_drift' as const,
        }),
    durationMs: Date.now() - startedAt,
    executedAt: new Date().toISOString(),
  };
  const firstPageOnly = Number(params.maxPages) > 1 && (tool.kind === 'collection' || tool.kind === 'search') && Boolean(tool.paginationSelector);
  return { ...result, trust: describeTrust(result, { archivedOn: copy.date, firstPageOnly }) };
}
