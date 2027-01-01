import type { ActionRequest, RequestState, ToolEffect, ToolSpec } from './types.js';

export const REQUEST_LIMITS = {
  callMs: 45_000,
  expiresMs: 900_000,
  waitingPerSite: 5,
  repeatMs: 600_000,
  sendingMs: 120_000,
  answerMs: 20_000,
  kept: 200,
};

export function effectOf({ kind, effect }: Pick<ToolSpec, 'kind' | 'effect'>): ToolEffect {
  return effect ?? (kind === 'action' ? 'changes' : 'reads');
}

export function isFinished(state: RequestState): boolean {
  return state !== 'waiting' && state !== 'sending';
}

export function requestMessage({ id, state, error }: ActionRequest): string {
  const messages: Record<RequestState, string> = {
    waiting: `Nothing has been sent. The user must open web2mcp and answer request ${id} there.`,
    sending: 'The user said yes and it is being sent.',
    accepted: 'Sent. All steps ran. See the answer for what the site said.',
    unclear: 'It may or may not have worked. Do not send it again. Ask the user to check the site first.',
    not_sent: `Nothing was sent: ${error}`,
    declined: 'The user said no. Nothing was sent.',
    expired: 'Nobody answered within 15 minutes. Nothing was sent.',
  };
  return messages[state];
}
