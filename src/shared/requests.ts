import type { RequestState, ToolEffect, ToolSpec } from './types.js';

export const REQUEST_LIMITS = {
  callMs: 45_000,
  expiresMs: 900_000,
  waitingPerSite: 5,
  repeatMs: 600_000,
  sendingMs: 120_000,
  kept: 200,
};

export function effectOf({ kind, effect }: Pick<ToolSpec, 'kind' | 'effect'>): ToolEffect {
  return effect ?? (kind === 'action' ? 'changes' : 'reads');
}

export function isFinished(state: RequestState): boolean {
  return state !== 'waiting' && state !== 'sending';
}
