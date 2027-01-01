import crypto from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { isFinished, REQUEST_LIMITS } from '../../shared/requests.js';
import { liveTools } from '../../shared/siteTree.js';
import type { ActionRequest, ActionStep, AnswerPlace, SiteBlueprint, ToolSpec } from '../../shared/types.js';
import { resolveStepInputValue } from '../discovery/actionRunner.js';
import { getSameOriginHeaders, type UrlCheck } from '../discovery/fetcher.js';
import { stableSerialize } from '../healing/responseCache.js';
import { buildToolRequestBody, buildToolRequestUrl, isPostOrGraphqlTool } from '../healing/toolUrlBuilder.js';
import type { McpToolExecutor } from '../mcp/mcpServerFactory.js';
import type { BlueprintStore } from '../store/blueprintStore.js';
import { hidingHeaders } from '../store/headerPrivacy.js';
import { createRequestFiles, type Outcome, type StoredRequest } from './requestFiles.js';

export class RequestError extends Error {
  constructor(
    readonly statusCode: 400 | 404 | 409 | 429,
    message: string,
  ) {
    super(message);
  }
}

export interface RequestDesk {
  propose(
    site: SiteBlueprint,
    toolName: string,
    params: Record<string, unknown>,
    from: { origin: string; checkUrl?: UrlCheck },
  ): Promise<ActionRequest>;
  answer(id: string, answer: 'send' | 'decline', where: AnswerPlace): Promise<ActionRequest>;
  waitFor(id: string, ms: number): Promise<ActionRequest>;
  get(id: string): Promise<ActionRequest | undefined>;
  list(): Promise<ActionRequest[]>;
  clearFinished(): Promise<void>;
  watch(onChange: (request: ActionRequest) => void, everyMs?: number): () => void;
  idle(): Promise<void>;
}

const POLL_MS = 250;
const UNSEEN = /\r\n|(?!\uFE0F)[\p{C}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}]/gu;

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function visible(text: string): string {
  return text.replace(UNSEEN, (found) =>
    found.endsWith('\n') ? '↵' : `[U+${found.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}]`,
  );
}

function shown({ params, recipe, ...request }: StoredRequest): ActionRequest {
  return request;
}

function liveTool(site: SiteBlueprint, toolName: string): ToolSpec | undefined {
  const tool = site.tools.find(({ name }) => name === toolName);
  return tool && liveTools(site).includes(tool) ? tool : undefined;
}

function recipeOf(tool: ToolSpec, site: SiteBlueprint, url: string): string {
  const { kind, sourceMode, isGraphql, method, urlTemplate, params } = tool;
  const { requestBodyTemplate, jsonPagination, actionSteps } = tool;
  const target = [headerStep(site, url), kind, sourceMode, isGraphql, method, urlTemplate, params];
  const recipe = stableSerialize([...target, requestBodyTemplate, jsonPagination, actionSteps]);
  return crypto.createHash('sha256').update(recipe).digest('hex');
}

function paramsToSend(tool: ToolSpec, given: Record<string, unknown>): Record<string, unknown> {
  const params: Record<string, unknown> = {};
  for (const { name, type, required, defaultValue } of tool.params) {
    const value = given[name] ?? defaultValue;
    if (value === undefined && required) throw new RequestError(400, `Missing: ${name}`);
    if (value === undefined) continue;
    if (type === 'number' ? !Number.isFinite(value) : typeof value !== type) {
      throw new RequestError(400, `"${name}" must be a ${type}`);
    }
    params[name] = value;
  }
  if (tool.kind === 'detail' && tool.sourceMode !== 'json_api' && params.query) {
    throw new RequestError(400, 'Give the address of the page as "url" instead of "query"');
  }
  return params;
}

function addressOf(tool: ToolSpec, params: Record<string, unknown>): string {
  try {
    return new URL(buildToolRequestUrl(tool, params)).href;
  } catch (err) {
    throw new RequestError(400, messageOf(err));
  }
}

function describeStep(step: ActionStep, params: Record<string, unknown>): string[] {
  const element = step.description || step.selector;
  const target = step.paramName ?? element;
  const value = `"${resolveStepInputValue(step, params)}"`;
  if (step.type === 'fill') return [`Fill ${target} with ${value}`];
  if (step.type === 'select') return [`Choose ${value} for ${target}`];
  return step.type === 'click' ? [`Click ${element}`] : [];
}

function stepsOf(tool: ToolSpec, params: Record<string, unknown>): string[] {
  if (tool.kind === 'action') return (tool.actionSteps ?? []).flatMap((step) => describeStep(step, params));
  return tool.sourceMode === 'json_api' && isPostOrGraphqlTool(tool)
    ? [`Send ${buildToolRequestBody(tool, params).body}`]
    : [];
}

function headerStep({ origin, headers }: SiteBlueprint, url: string): string[] {
  const names = Object.keys(getSameOriginHeaders(url, origin, headers) ?? {});
  return names.length > 0 ? [`Use the saved headers ${names.join(', ')}`] : [];
}

function repeatWarning(requests: ActionRequest[], now: number): string | undefined {
  const sent = requests.find(
    ({ state, answeredAt, finishedAt = answeredAt }) =>
      (state === 'accepted' || state === 'unclear') && now - Date.parse(finishedAt!) <= REQUEST_LIMITS.repeatMs,
  );
  if (!sent) return undefined;
  const time = new Date(sent.answeredAt!).toTimeString().slice(0, 5);
  return `The same values were sent at ${time}. Result: ${sent.state}.`;
}

export function createRequestDesk({
  store,
  executeToolFn,
  now = Date.now,
}: {
  store: BlueprintStore;
  executeToolFn: McpToolExecutor;
  now?: () => number;
}): RequestDesk {
  const files = createRequestFiles(store.dataDir, now);
  const execute = hidingHeaders(executeToolFn);
  const sends = new Set<Promise<void>>();
  let lastProposal: Promise<unknown> = Promise.resolve();

  async function load(id: string): Promise<StoredRequest> {
    const request = await files.get(id);
    if (!request) throw new RequestError(404, `Request ${id} not found`);
    return request;
  }

  async function proposeNow(
    site: SiteBlueprint,
    toolName: string,
    given: Record<string, unknown>,
    { origin, checkUrl }: { origin: string; checkUrl?: UrlCheck },
  ): Promise<ActionRequest> {
    const tool = liveTool(site, toolName);
    if (!tool) throw new RequestError(404, `Tool "${toolName}" was switched off or removed`);
    const params = paramsToSend(tool, given);
    const url = addressOf(tool, params);
    checkUrl?.(url);

    const recipe = recipeOf(tool, site, url);
    const ofSite = (await files.list()).filter(({ siteId }) => siteId === site.id);
    const same = ofSite.filter(
      (request) => request.toolName === toolName && isDeepStrictEqual(request.params, params),
    );
    const open = same.find(
      (request) => request.state === 'sending' || (request.state === 'waiting' && request.recipe === recipe),
    );
    if (open) return shown(open);
    if (ofSite.filter(({ state }) => state === 'waiting').length >= REQUEST_LIMITS.waitingPerSite) {
      throw new RequestError(
        429,
        `${REQUEST_LIMITS.waitingPerSite} requests for ${site.name} are waiting for the user's answer in web2mcp`,
      );
    }
    return shown(
      await files.create({
        siteId: site.id,
        siteSlug: site.slug,
        siteName: site.name,
        toolName,
        description: tool.description,
        url,
        values: Object.entries(params).map(([name, value]) => ({ name, value: visible(String(value)) })),
        steps: [...headerStep(site, url), ...stepsOf(tool, params)].map(visible),
        origin,
        warning: repeatWarning(same, now()),
        params,
        recipe,
      }),
    );
  }

  async function run(request: StoredRequest): Promise<Outcome> {
    const { siteId, toolName, url, params, recipe, answeredAt } = request;
    let hasActed = false;
    const onAct = () => {
      if (now() - Date.parse(answeredAt!) >= REQUEST_LIMITS.sendingMs) {
        throw new Error('It took too long to start');
      }
      hasActed = true;
    };
    const failed = () => (hasActed ? 'unclear' : 'not_sent');
    try {
      const site = await store.getSite(siteId);
      const tool = site && liveTool(site, toolName);
      if (!tool) throw new Error('The tool no longer exists');
      if (recipeOf(tool, site, url) !== recipe) throw new Error('The tool or its site changed after you were asked');
      const result = await execute(site, toolName, params, { approval: { onAct } });
      const { ok, url: answerUrl, data, error, note } = result;
      return { state: ok ? 'accepted' : failed(), answerUrl, data, error, note };
    } catch (err) {
      return { state: failed(), error: messageOf(err) };
    }
  }

  function send(request: StoredRequest): void {
    const saved = run(request)
      .then((outcome) => files.finish(request.id, outcome))
      .catch((err) => console.error(`[web2mcp] could not save the result of request ${request.id}:`, err));
    const tooLong = new Promise<void>((resolve) => setTimeout(resolve, REQUEST_LIMITS.sendingMs).unref());
    const sending = Promise.race([saved, tooLong]).finally(() => sends.delete(sending));
    sends.add(sending);
  }

  return {
    propose(...args) {
      const proposal = lastProposal.then(() => proposeNow(...args));
      lastProposal = proposal.catch(() => undefined);
      return proposal;
    },

    async answer(id, answer, where) {
      await load(id);
      if (!(await files.claim(id, answer, where))) {
        throw new RequestError(409, `Request ${id} was already answered or has expired`);
      }
      const request = await load(id);
      if (answer === 'send') send(request);
      return shown(request);
    },

    async waitFor(id, ms) {
      const deadline = performance.now() + ms;
      let request = await load(id);
      while (!isFinished(request.state) && performance.now() < deadline) {
        await wait(POLL_MS);
        request = await load(id);
      }
      return shown(request);
    },

    async get(id) {
      const request = await files.get(id);
      return request && shown(request);
    },

    list: async () => (await files.list()).map(shown),
    clearFinished: files.clearFinished,

    watch(onChange, everyMs = 1000) {
      let known: Map<string, string> | undefined;
      let timer: NodeJS.Timeout | undefined;
      let isStopped = false;
      const look = async () => {
        const requests = await files.list().catch(() => undefined);
        if (isStopped) return;
        timer = setTimeout(look, everyMs).unref();
        if (!requests) return;
        const before = known;
        known = new Map(requests.map(({ id, state, finishedAt }) => [id, `${state} ${finishedAt}`]));
        for (const request of requests) {
          const isNews = before ? before.get(request.id) !== known.get(request.id) : request.state === 'waiting';
          if (!isNews) continue;
          try {
            onChange(shown(request));
          } catch (err) {
            console.error(`[web2mcp] could not announce request ${request.id}:`, err);
          }
        }
      };
      void look();
      return () => {
        isStopped = true;
        clearTimeout(timer);
      };
    },

    async idle() {
      while (sends.size > 0) await Promise.all(sends);
    },
  };
}
