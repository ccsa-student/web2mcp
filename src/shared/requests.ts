import type { ToolEffect, ToolSpec } from './types.js';

export function effectOf({ kind, effect }: Pick<ToolSpec, 'kind' | 'effect'>): ToolEffect {
  return effect ?? (kind === 'action' ? 'changes' : 'reads');
}
