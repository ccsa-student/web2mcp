import { isDeepStrictEqual } from 'node:util';
import { effectOf } from '../../shared/requests.js';
import type { HealEvent, HealPolicy, SiteBlueprint, ToolSpec, ValidationResult } from '../../shared/types.js';
import type { BlueprintStore } from '../store/blueprintStore.js';
import {
  findQuietChanges,
  isUsualCall,
  learn,
  referenceFor,
  repairQuietChange,
  type PageReader,
  type QuietRepair,
} from './quietChange.js';

const LEARN_EVERY_MS = 60 * 60 * 1000;

interface HealOutcome {
  healed: boolean;
  pending?: boolean;
  updatedTool?: ToolSpec;
  updatedBlueprint?: SiteBlueprint;
  healEvent?: HealEvent;
}

export interface QuietWatchOptions {
  blueprint: SiteBlueprint;
  tool: ToolSpec;
  params: Record<string, unknown>;
  validation: ValidationResult;
  reader: PageReader;
  store?: BlueprintStore;
  persistStore?: BlueprintStore;
  mayRepair: boolean;
  healPolicy: HealPolicy;
  acceptChange?: boolean;
  heal: (repair: QuietRepair, reason: string) => Promise<HealOutcome>;
}

export interface QuietWatchResult {
  tool: ToolSpec;
  blueprint: SiteBlueprint;
  validation: ValidationResult;
  healed: boolean;
  healEvent?: HealEvent;
  pendingHealEvent?: HealEvent;
  warning?: string;
}

async function repairOf(
  { blueprint, tool, persistStore, mayRepair, healPolicy, heal }: QuietWatchOptions,
  repair: QuietRepair | undefined,
  reason: string,
): Promise<HealOutcome> {
  const isProposal = healPolicy === 'propose';
  if (!repair || !mayRepair || healPolicy === 'off' || (isProposal && !persistStore)) return { healed: false };
  const [last] = (await persistStore?.listHealEvents({ siteId: blueprint.id, toolName: tool.name, limit: 1 })) ?? [];
  if (last && isDeepStrictEqual(last.diffs, repair.diffs)) {
    return last.status === 'pending' ? { healed: false, pending: true, healEvent: last } : { healed: false };
  }
  return heal(repair, reason);
}

export async function watchQuietChanges(options: QuietWatchOptions): Promise<QuietWatchResult> {
  const { blueprint, tool, params, validation, reader, store, persistStore } = options;
  const same: QuietWatchResult = { tool, blueprint, validation, healed: false };
  if (effectOf(tool) === 'changes' || tool.kind === 'structured' || !isUsualCall(tool, params)) return same;

  const view = reader.read(tool);
  if (view.rows.length === 0) return same;
  const stored = options.acceptChange ? undefined : await store?.getReference(blueprint.id, tool.id);
  const reference = options.acceptChange ? undefined : referenceFor(tool, stored);
  const findings = reference ? findQuietChanges(tool, view, reference) : [];
  const now = new Date();

  if (findings.length === 0) {
    const isCurrent = reference === stored && stored && now.getTime() - Date.parse(stored.learnedAt) < LEARN_EVERY_MS;
    if (persistStore && !isCurrent) {
      await persistStore.saveReference(blueprint.id, tool.id, learn(tool, view, now.toISOString(), reference));
    }
    if (persistStore && tool.needsLook) await persistStore.markTool(blueprint.id, tool.id, undefined);
    return same;
  }

  const repair = repairQuietChange(tool, view, findings, reference!, reader);
  const outcome = await repairOf(options, repair, findings.map(({ text }) => text).join('; '));
  const current = outcome.healed ? outcome.updatedTool! : tool;
  const left = outcome.healed ? findQuietChanges(current, reader.read(current), reference!) : findings;
  const issues = left.map(({ text }) => text);
  const warning = issues.length > 0 ? `This may be wrong: ${issues.join('; ')}` : undefined;
  if (persistStore && warning && (outcome.healed || warning !== tool.needsLook)) {
    await persistStore.markTool(blueprint.id, tool.id, warning);
  }

  const checked = outcome.healed ? repair!.validation : validation;
  return {
    tool: current,
    blueprint: outcome.updatedBlueprint ?? blueprint,
    validation: { ...checked, issues: [...checked.issues, ...issues] },
    healed: outcome.healed,
    healEvent: outcome.healEvent,
    ...(outcome.pending ? { pendingHealEvent: outcome.healEvent } : {}),
    warning,
  };
}

export function describeWatch({ healed, healEvent, pendingHealEvent, validation, warning }: QuietWatchResult) {
  return {
    healed,
    ...(healEvent ? { healEvent } : {}),
    ...(pendingHealEvent ? { pendingHealEvent } : {}),
    validation,
    ...(warning ? { warning } : {}),
  };
}
