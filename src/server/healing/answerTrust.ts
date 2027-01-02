import type { AnswerTrust, Certainty, ExecutionResult, PageStop } from '../../shared/types.js';
import { MOST_PAGES } from './toolUrlBuilder.js';

export const TRUST_NOTE =
  'The answer\'s "trust" says when the data was read from the site, whether it came from the cache, and how certain it is (high, medium or low) with reasons.';

const STOP_REASONS: Record<PageStop, string> = {
  limit: `One run reads at most ${MOST_PAGES} pages, and there may be more.`,
  failed: 'A later page could not be found or read, so the list may be incomplete.',
  login: 'The site asked for a login in place of a later page, so the list may be incomplete.',
  maintenance: 'The site showed a maintenance notice in place of a later page, so the list may be incomplete.',
  repeated: 'A later page only repeated items already read, so reading stopped there and the list may be incomplete.',
};

export function describeTrust(
  result: ExecutionResult,
  {
    marked = false,
    archivedOn,
    firstPageOnly = false,
    hasPages = false,
    list,
  }: { marked?: boolean; archivedOn?: string; firstPageOnly?: boolean; hasPages?: boolean; list?: { result: ExecutionResult; marked?: boolean } } = {},
): AnswerTrust {
  const { ok, warning, validation, itemCount } = result;
  const hasRows = ok && itemCount > 0;
  const mayHaveMore = result.hasMorePages ?? (hasPages && validation.itemCount > 0);
  const askForMore = (result.pagesFetched ?? 1) < MOST_PAGES ? ' Ask for more with maxPages.' : '';
  const own = (
    [
      [!ok, 'low', 'The run did not succeed, so the data may be missing or incomplete.'],
      [warning, 'low', 'Some values may be wrong. The warning says which.'],
      [marked && !warning, 'medium', 'An earlier run of this tool looked wrong, and nobody has checked it since.'],
      [result.pendingHealEvent, 'medium', 'A repair of this tool is waiting for your approval.'],
      [result.healed, 'medium', 'The page had changed and the tool repaired itself during this run.'],
      [ok && result.note, 'medium', 'A part of the page had moved, so the tool used another way to find it.'],
      [result.fallbackUsed, 'medium', "The site's data address did not answer as expected, so the web page was read instead."],
      [result.filteredFromList, 'medium', "The site's search gave nothing usable, so only the first page of the list was read and filtered."],
      [result.emptyList, 'medium', 'The search found nothing, but no item could be read from the full list either, so this may not mean that nothing matches.'],
      [result.uncheckedList, 'medium', 'The search found nothing, and the full list could not be read to check this.'],
      [result.unreadPage, 'medium', 'No item could be read from the answer, so this may not mean that nothing matches.'],
      [result.stoppedEarly, 'medium', result.stoppedEarly && STOP_REASONS[result.stoppedEarly]],
      [
        ok && itemCount === 0 && mayHaveMore && !result.stoppedEarly,
        'medium',
        `Nothing matched on the pages read, but the site ${result.hasMorePages ? 'has' : 'may have'} more pages.${askForMore}`,
      ],
      [ok && firstPageOnly, 'medium', 'Only the first page was read, because further pages are not read from an archived copy.'],
      [hasRows && validation.requiredCoverage < 1, 'medium', 'Some items lack values the tool expects.'],
      [hasRows && validation.typeAccuracy < 1, 'medium', 'Some values do not look like the expected kind.'],
      [archivedOn, 'medium', 'This is a saved copy from the Internet Archive, not the live page.'],
    ] as [unknown, Certainty, string][]
  ).filter(([applies]) => applies);
  const doubts = list ? [...own, ...listDoubts(list.result, list.marked)] : own;
  return {
    readAt: archivedOn ?? result.executedAt,
    fromCache: result.cached === true,
    certainty: doubts.some(([, level]) => level === 'low') ? 'low' : doubts.length > 0 ? 'medium' : 'high',
    reasons: doubts.length > 0 ? doubts.map(([, , reason]) => reason) : ['The checks passed.'],
  };
}

function listDoubts(result: ExecutionResult, marked?: boolean): [unknown, Certainty, string][] {
  const { certainty, reasons } = describeTrust(result, { marked });
  if (certainty === 'high') return [];
  return reasons.map((reason) => [
    true,
    certainty,
    `From ${result.toolName}, used to find the item: ${reason.replace('The warning says which.', `Run ${result.toolName} to see which.`)}`,
  ]);
}
