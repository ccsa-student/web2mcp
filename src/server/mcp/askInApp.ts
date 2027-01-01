import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ActionRequest } from '../../shared/types.js';
import { visible, type RequestDesk } from '../requests/requestDesk.js';

const MAX_QUESTION_LENGTH = 4000;

function questionText({ siteName, toolName, url, values, steps, warning }: ActionRequest): string {
  const lines = [
    ...(warning ? [`Warning: ${warning}`] : []),
    `Site: ${siteName}`,
    `Tool: ${toolName}`,
    `Address: ${url}`,
    ...values.map(({ name, value }) => `Value ${name}: ${value}`),
    ...steps.map((step) => `Step: ${step}`),
  ];
  const details = lines.map((line) => `    ${visible(line)}`).join('\n');
  return `Accept to send this to the website once. Decline to send nothing.\n\n${details}`;
}

export async function askInApp(
  { server }: McpServer,
  request: ActionRequest,
  desk: RequestDesk,
  timeout: number,
): Promise<void> {
  const message = questionText(request);
  if (request.state !== 'waiting' || message.length > MAX_QUESTION_LENGTH) return;
  const question = new AbortController();
  const stopWatching = desk.watch(({ id, state }) => {
    if (id === request.id && state !== 'waiting') question.abort();
  });
  void server.ping().catch(() => undefined);
  try {
    const { action } = await server.elicitInput(
      { message, requestedSchema: { type: 'object', properties: {} } },
      { timeout, signal: question.signal },
    );
    if (action === 'cancel') return;
    await desk.answer(request.id, action === 'accept' ? 'send' : 'decline', 'ai_app').catch((err) => {
      if (err.statusCode === 409) return;
      console.error(`[web2mcp] could not save the answer to request ${request.id}:`, err);
    });
  } catch {
    return;
  } finally {
    stopWatching();
  }
}
