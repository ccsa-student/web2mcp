import { isDeepStrictEqual } from 'node:util';
import type { ActionStep, FieldRecipe, SelectorDiff, ToolSpec } from '../../shared/types.js';
import { recipeOf } from './quietChange.js';
import type {
  BlueprintStore,
  UpdateSiteToolMutation,
  UpdateSiteToolResult,
} from '../store/blueprintStore.js';

const SOURCE = ['urlTemplate', 'containerSelector', 'itemsJsonPath'] as const;
const FIELD_PLACE = ['strategy', 'selector', 'attribute', 'jsonPath'] as const;
const STEP_PLACE = ['type', 'selector'] as const;

export interface AppliedRepair {
  tool: ToolSpec;
  diffs: SelectorDiff[];
  notes: string[];
}

function isSame<T>(keys: readonly (keyof T)[], a: T, b: T): boolean {
  return keys.every((key) => isDeepStrictEqual(a[key], b[key]));
}

function repairPart<T extends { fallbackSelectors?: string[] }>(
  place: readonly (keyof T)[],
  before: T,
  after: T,
  latest: T,
): T | undefined {
  if (!isSame(place, latest, before) && !isSame(place, latest, after)) return undefined;
  const next = { ...latest };
  for (const key of place) next[key] = after[key];
  if (isSame(['fallbackSelectors'], latest, before)) next.fallbackSelectors = after.fallbackSelectors;
  return next;
}

function findStep(steps: ActionStep[], before: ActionStep, after: ActionStep, index: number): number {
  const matches = steps.flatMap((step, i) =>
    isSame(STEP_PLACE, step, before) || isSame(STEP_PLACE, step, after) ? [i] : [],
  );
  if (matches.includes(index)) return index;
  return matches.length === 1 ? matches[0] : -1;
}

export function applyRepair(
  base: ToolSpec,
  repaired: ToolSpec,
  latest: ToolSpec,
  diffs: SelectorDiff[],
): AppliedRepair | undefined {
  if (SOURCE.some((key) => !isSame([key], latest, base) && !isSame([key], latest, repaired))) {
    return undefined;
  }
  const moved = SOURCE.filter((key) => !isSame([key], base, repaired));

  const fields = [...latest.fields];
  const steps = [...(latest.actionSteps ?? [])];
  const kept: string[] = [];
  let isApplied = moved.length > 0;

  const repair = <T extends ActionStep | FieldRecipe>(
    place: readonly (keyof T)[],
    before: T,
    after: T,
    parts: T[],
    index: number,
    label: string,
  ) => {
    const next = parts[index] && repairPart(place, before, after, parts[index]);
    if (next) parts[index] = next;
    if (isSame(place, before, after)) return;
    if (next) isApplied = true;
    else kept.push(label);
  };

  for (const after of repaired.fields) {
    const isIt = ({ name }: FieldRecipe) => name === after.name;
    const before = base.fields.find(isIt);
    if (before) repair(FIELD_PLACE, before, after, fields, fields.findIndex(isIt), after.name);
  }
  repaired.actionSteps?.forEach((after, index) => {
    const before = base.actionSteps?.[index];
    if (before) {
      repair(STEP_PLACE, before, after, steps, findStep(steps, before, after, index), `step[${index}]`);
    }
  });
  if (!isApplied) return undefined;

  const tool: ToolSpec = {
    ...latest,
    fields,
    actionSteps: latest.actionSteps && steps,
    lastVerifiedAt: repaired.lastVerifiedAt,
    needsLook: undefined,
  };
  for (const key of [...SOURCE, 'paginationSelector'] as const) {
    if (isSame([key], latest, base)) Object.assign(tool, { [key]: repaired[key] });
  }
  if (tool.paginationSelector) {
    const known = [...base.params, ...latest.params].map(({ name }) => name);
    tool.params = [...latest.params, ...repaired.params.filter(({ name }) => !known.includes(name))];
  }
  return {
    tool,
    diffs: diffs.filter(({ fieldName }) => !fieldName || !kept.includes(fieldName)),
    notes: kept.length > 0 ? [`Left as changed or removed meanwhile: ${kept.join(', ')}`] : [],
  };
}

export async function saveRepair(
  store: BlueprintStore,
  siteId: string,
  repair: { base: ToolSpec; repaired: ToolSpec; diffs: SelectorDiff[] },
  describe: (diffs: SelectorDiff[]) => Omit<UpdateSiteToolMutation, 'tool'>,
): Promise<(UpdateSiteToolResult & AppliedRepair) | 'removed' | 'changed'> {
  const { base, repaired, diffs } = repair;
  const outcome: { applied?: AppliedRepair; failure: 'removed' | 'changed' } = { failure: 'removed' };
  const saved = await store.updateSiteToolAtomic(siteId, base.name, (_, latest) => {
    if (latest?.id !== base.id) return null;
    outcome.failure = 'changed';
    outcome.applied = applyRepair(base, repaired, latest, diffs);
    return outcome.applied
      ? { ...describe(outcome.applied.diffs), tool: outcome.applied.tool }
      : null;
  });
  if (!saved || !outcome.applied) return outcome.failure;
  const reference = await store.getReference(siteId, base.id);
  if (reference?.recipe === recipeOf(base)) {
    await store.saveReference(siteId, base.id, { ...reference, recipe: recipeOf(repaired) });
  }
  return { ...saved, ...outcome.applied };
}
