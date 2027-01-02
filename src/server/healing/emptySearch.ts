import { effectOf } from '../../shared/requests.js';
import type { ExecutionResult, SiteBlueprint, ToolSpec } from '../../shared/types.js';
import type { ExecuteToolOptions } from './healingEngine.js';
import {
  isAnswerOf,
  knownIn,
  NOTHING_FOUND_RE,
  pickKnown,
  savedTitles,
  showsKnown,
  wordInputOf,
  type KnownItem,
} from './knownItem.js';
import { isUsualCall, recipeOf } from './quietChange.js';
import { ToolResponseCache } from './responseCache.js';
import { defaultParamsOf, hasActiveSearchFilter } from './toolUrlBuilder.js';

export const BROKEN_SEARCH = 'The search gave no results because the tool can no longer read them: a test search for an item that the site has did not work either.';

const TESTED_FOR_SECONDS = 10 * 60;

const tests = new ToolResponseCache();
const running = new Map<string, Promise<SearchRun | undefined>>();

export interface SearchRun extends ExecutionResult {
  emptySearch?: true;
  repaired?: SiteBlueprint;
}

export type RunTool = (rest: Partial<ExecuteToolOptions> & { known?: KnownItem }) => Promise<SearchRun>;

export function judgeEmpty(
  tool: ToolSpec, params: Record<string, unknown>, { text, askedUrl, finalUrl, known }: { text: string; askedUrl: string; finalUrl: string; known?: KnownItem },
): { isAllowed: boolean; emptySearch?: true } {
  const isHere = isAnswerOf(askedUrl, finalUrl, params);
  const isMissed = Boolean(known) && isHere && showsKnown(text, known!);
  const isSaid = tool.sourceMode !== 'json_api' && NOTHING_FOUND_RE.test(text);
  const isAllowed = hasActiveSearchFilter(tool, params) && !isMissed && (isSaid || !isUsualCall(tool, params));
  return { isAllowed, ...(isAllowed && isHere ? { emptySearch: true } : {}) };
}

function listFor({ tools }: SiteBlueprint, search: ToolSpec): ToolSpec | undefined {
  const lists = tools.filter((tool) => tool.kind === 'collection' && tool.branchId === search.branchId && effectOf(tool) === 'reads' && defaultParamsOf(tool));
  const saved = savedTitles(search);
  return lists.find((list) => savedTitles(list).some((title) => saved.includes(title))) ?? lists[0];
}

function savedKnown(blueprint: SiteBlueprint, tool: ToolSpec): KnownItem | undefined {
  const list = listFor(blueprint, tool);
  return pickKnown(savedTitles(tool)) ?? (list && pickKnown(savedTitles(list)));
}

export function canTestSearch(blueprint: SiteBlueprint, tool: ToolSpec): boolean {
  const input = wordInputOf(tool);
  return Boolean(input && defaultParamsOf(tool, input) && savedKnown(blueprint, tool));
}

async function runTest({ blueprint, autoHeal, skipHealing }: ExecuteToolOptions, tool: ToolSpec, runTool: RunTool): Promise<SearchRun | undefined> {
  const input = wordInputOf(tool);
  const others = defaultParamsOf(tool, input);
  if (!others) return undefined;
  if (!input) return tool.sourceMode === 'json_api' ? runTool({ params: others, skipCache: true }) : undefined;
  const list = listFor(blueprint, tool);
  const listed = list && (await runTool({ toolName: list.name, params: defaultParamsOf(list), skipCache: true }));
  const current = listed?.ok && !listed.warning ? knownIn(list!, tool, listed.data) : undefined;
  const known = current ?? savedKnown(blueprint, tool);
  if (!known) return undefined;
  const usual = defaultParamsOf(tool);
  const ask = (rest: Parameters<RunTool>[0]) => runTool({ params: { ...others, [input.name]: known.word }, known, skipCache: true, ...rest });
  let test = await ask(usual ? { skipHealing: true } : {});
  if (usual && isBroken(test)) {
    if (test.validation.itemCount > 0) {
      const all = await runTool({ params: usual, skipHealing: true, skipCache: true });
      if (all.ok && all.itemCount > 0) return all;
    }
    if (autoHeal !== false && !skipHealing && blueprint.healPolicy !== 'off') test = await ask({});
  }
  if (isBroken(test) && known.titles.length === 1 && usual) {
    const all = await runTool({ params: usual, known: { ...known, word: '' }, skipCache: true });
    if (all.healed || all.pendingHealEvent) return all;
  }
  if (!current || !test.ok || !test.emptySearch) return test;
  return { ...test, warning: `A test search for "${known.word}", a word from the site's own list, gave nothing that the tool can read. The search may be broken.` };
}

function isBroken({ errorKind, validation }: SearchRun): boolean { return errorKind === 'dom_drift' && validation.failureKind !== 'empty_page'; }

async function testSearch(options: ExecuteToolOptions, tool: ToolSpec, runTool: RunTool): Promise<SearchRun | undefined> {
  const { blueprint, store, autoHeal, skipHealing, dryRun, skipCache } = options;
  const key = JSON.stringify([blueprint.id, blueprint.version, blueprint.healPolicy, tool.id, recipeOf(tool), Boolean(store), autoHeal, skipHealing, dryRun]);
  const earlier = skipCache && !options.testSearch ? undefined : tests.get(key);
  if (earlier) return earlier.result;
  const pending = running.get(key) ?? runTest(options, tool, runTool)
    .then((test) => {
      if (test && (test.ok || isBroken(test))) tests.set(key, test, TESTED_FOR_SECONDS);
      return test;
    })
    .finally(() => running.delete(key));
  running.set(key, pending);
  return pending;
}

function unmarked({ emptySearch: _e, repaired: _r, ...result }: SearchRun): ExecutionResult { return result; }

function withoutDoubt({ emptyList: _e, uncheckedList: _u, unreadPage: _p, ...result }: SearchRun): ExecutionResult { return unmarked(result); }

export async function checkSearch(options: ExecuteToolOptions, tool: ToolSpec, runTool: RunTool): Promise<ExecutionResult> {
  const test = await testSearch(options, tool, runTool);
  if (!test) throw new Error('There is no word to test this search with');
  return isBroken(test) ? { ...unmarked(test), error: BROKEN_SEARCH } : unmarked(test);
}

export async function settleEmptySearch(
  options: ExecuteToolOptions, tool: ToolSpec, run: SearchRun, runTool: RunTool, readPageInstead: () => Promise<ExecutionResult | undefined>,
): Promise<ExecutionResult> {
  const result = unmarked(run);
  if (!run.emptySearch || options.approval) return result;
  const test = await testSearch(options, tool, runTool).catch(() => undefined);
  if (test?.healed) {
    const again = await runTool({ blueprint: test.repaired ?? options.blueprint });
    return { ...withoutDoubt(again), healed: true, healEvent: test.healEvent };
  }
  const page = test?.ok && test.fallbackUsed ? await readPageInstead() : undefined;
  if (page) return unmarked(page);
  if (result.itemCount > 0) return result;
  if (test && isBroken(test)) {
    const { validation, healEvent, pendingHealEvent } = test;
    return { ...withoutDoubt(result), ok: false, validation, healEvent, pendingHealEvent, error: BROKEN_SEARCH, errorKind: 'dom_drift' };
  }
  const isProven = test?.ok && test.validation.itemCount > 0 && !test.filteredFromList;
  return isProven ? withoutDoubt(result) : result;
}
