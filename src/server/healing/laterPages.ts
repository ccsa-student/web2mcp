import type { CheerioAPI } from 'cheerio';
import type { PageStop, ToolSpec } from '../../shared/types.js';
import { extractReadableText } from '../discovery/domTextUtils.js';
import { settleDates } from '../discovery/writtenDates.js';
import { hasPasswordLoginWall, isRedirectedToAuthUrl } from './authGuard.js';
import { dedupeCollectionItems, isExplicitMaintenanceJson, isLikelyEmptyOrMaintenancePage, MAINTENANCE_PATTERNS, type ExtractionOutput } from './contractValidator.js';
import { resolvePathAllowingRoot } from './jsonPathMapper.js';

export function gatherPages(first: ExtractionOutput, tool: ToolSpec) {
  let items = dedupeCollectionItems(first.items, tool.fields);
  let dates = [...(first.writtenDates ?? [])];
  return {
    items: () => items,
    add(page: ExtractionOutput): boolean {
      const allDates = [...dates, ...(page.writtenDates ?? [])];
      settleDates(allDates);
      const merged = dedupeCollectionItems([...items, ...page.items], tool.fields);
      if (merged.length <= items.length) return false;
      items = merged;
      dates = allDates;
      return true;
    },
  };
}

export function isSamePage(one: Record<string, unknown>[], other: Record<string, unknown>[]): boolean {
  const name = ['url', 'id', 'title', 'name'].find((key) => new Set(one.flatMap((item) => item[key] ?? [])).size === one.length);
  const nameOf = (item: Record<string, unknown>) => JSON.stringify(name ? item[name] : item);
  const names = new Set(one.map(nameOf));
  return other.filter((item) => names.has(nameOf(item))).length > other.length / 2;
}

const linksOf = ($: CheerioAPI) => $('a[href]').toArray().map((link) => $(link).attr('href'));

export function judgePage(asked: string, page: { url: string; html: string }, $: CheerioAPI, hasItems = false, $before?: CheerioAPI): PageStop | undefined {
  const hadLoginBox = $before !== undefined && hasPasswordLoginWall('', $before);
  if (isRedirectedToAuthUrl(asked, page.url) || (hasPasswordLoginWall(page.html, $) && !hadLoginBox)) return 'login';
  const linksBefore = new Set($before && linksOf($before));
  const keepsLinks = linksOf($).some((href) => linksBefore.has(href));
  if (hasItems && keepsLinks) return undefined;
  const text = extractReadableText($, $('body'));
  if (text.length < 600 && MAINTENANCE_PATTERNS.some((pattern) => pattern.test(text))) return 'maintenance';
  return hasItems || (keepsLinks && !isLikelyEmptyOrMaintenancePage(page.html, $)) ? undefined : 'failed';
}

function namesError(payload: unknown): boolean {
  const { error, errors } = (payload ?? {}) as { error?: unknown; errors?: unknown };
  return (Array.isArray(errors) && errors.length > 0) || (Array.isArray(error) ? error.length > 0 : Boolean(error));
}

export function judgeEmptyAnswer(payload: unknown, { itemsJsonPath = '$' }: ToolSpec): PageStop | undefined {
  if (payload === null) return undefined;
  if (isExplicitMaintenanceJson(payload)) return 'maintenance';
  const rows = resolvePathAllowingRoot(payload, itemsJsonPath);
  const isEmpty = rows === null || (Array.isArray(rows) && rows.length === 0);
  return isEmpty && !namesError(payload) ? undefined : 'failed';
}
