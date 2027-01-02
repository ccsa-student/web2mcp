import type { CheerioAPI } from 'cheerio';
import type {
  HealAttempt,
  LlmProviderConfig,
  LlmProviderName,
  SelectorDiff,
  ToolSpec,
  ValidationResult,
} from '../../shared/types.js';
import {
  extractToolData,
  isLikelyEmptyOrMaintenancePage,
  validateExtraction,
} from './contractValidator.js';
import { buildDomSkeleton } from './selectorUtils.js';

export const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';
export const DEFAULT_OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';
export const DEFAULT_OPENROUTER_MODEL = 'deepseek/deepseek-v4.1-flash-1214';
export const OPENROUTER_PRESET_MODELS = [
  'deepseek/deepseek-v4.1-flash-1214',
  'moonshotai/kimi-k3.2-flash',
] as const;
export const OPENROUTER_REFERER = 'https://github.com/ccsa-student/unlatch';
export const OPENROUTER_TITLE = 'unlatch';

export interface LlmChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
  reasoning_details?: unknown;
}

export interface LlmChatTurnResult {
  content: string;
  reasoningDetails?: unknown;
}

export interface EffectiveLlmConfigResult {
  config: LlmProviderConfig;
  apiKeyFromEnv: boolean;
}

export function resolveEnvApiKeyForProvider(provider: LlmProviderName): string | undefined {
  let providerKey: string | undefined;
  switch (provider) {
    case 'openrouter':
      providerKey = process.env.OPENROUTER_API_KEY;
      break;
    case 'gemini':
      providerKey = process.env.GEMINI_API_KEY;
      break;
    case 'openai':
      providerKey = process.env.OPENAI_API_KEY;
      break;
    case 'anthropic':
      providerKey = process.env.ANTHROPIC_API_KEY;
      break;
    case 'ollama':
    case 'none':
    default:
      return undefined;
  }

  const trimmedProvider = providerKey?.trim();
  if (trimmedProvider) {
    return trimmedProvider;
  }

  const fallback = process.env.UNLATCH_LLM_API_KEY?.trim();
  return fallback || undefined;
}

export function resolveEffectiveLlmConfig(
  config: LlmProviderConfig,
): EffectiveLlmConfigResult {
  const explicitKey = config.apiKey?.trim();
  if (explicitKey) {
    return {
      config: { ...config, apiKey: explicitKey },
      apiKeyFromEnv: false,
    };
  }

  const envKey = resolveEnvApiKeyForProvider(config.provider);
  if (envKey) {
    return {
      config: { ...config, apiKey: envKey },
      apiKeyFromEnv: true,
    };
  }

  return {
    config: { ...config },
    apiKeyFromEnv: false,
  };
}

export interface Tier3Options {
  llmConfig: LlmProviderConfig;
  fetchImpl?: typeof fetch;
}

export interface Tier3Result {
  succeeded: boolean;
  repairedTool?: ToolSpec;
  diffs: SelectorDiff[];
  validation?: ValidationResult;
  confidence: number;
  attempt: HealAttempt;
}

interface LlmRepairProposal {
  containerSelector?: string;
  fields?: Array<{
    name: string;
    selector: string;
    attribute?: string;
    strategy?: 'css' | 'attribute';
  }>;
  confidence?: number;
  reasoning?: string;
}

function deepClone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

function buildRepairPrompt(tool: ToolSpec, domSkeleton: string): string {
  const specSummary = {
    toolName: tool.name,
    kind: tool.kind,
    brokenContainerSelector: tool.containerSelector ?? null,
    fields: tool.fields.map((f) => ({
      name: f.name,
      valueType: f.valueType,
      required: f.required,
      previousSelector: f.selector,
      attribute: f.attribute ?? null,
      semanticTokens: f.fingerprint.semanticTokens.slice(0, 8),
      baselineSamples: f.fingerprint.sampleValues.slice(0, 3),
    })),
  };

  return [
    'You are a CSS selector repair engine for unlatch.',
    'Given a broken extraction recipe and a compact sanitized HTML DOM skeleton, propose clean CSS selectors that accurately extract the same semantic fields.',
    'Rules:',
    '- Return STRICT JSON only (no prose outside JSON).',
    '- Avoid brittle hashed CSS-in-JS classes (like .card_x8f2a); prefer semantic classes, [class*="prefix"], data-testid, itemprop, or clean structural selectors.',
    '- For collection/search tools, field selectors MUST be relative to containerSelector.',
    '- If the page is empty or in maintenance mode and the data does not exist, return {"fields": [], "confidence": 0, "reasoning": "data absent"}.',
    'Output JSON schema:',
    '{"containerSelector": string | null, "fields": [{"name": string, "selector": string, "attribute"?: string}], "confidence": number, "reasoning": string}',
    '',
    'BROKEN_RECIPE:',
    JSON.stringify(specSummary),
    '',
    'DOM_SKELETON:',
    domSkeleton,
  ].join('\n');
}

function extractJsonFromText(raw: string): LlmRepairProposal | null {
  const trimmed = raw.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1)) as LlmRepairProposal;
  } catch {
    return null;
  }
}

async function callOpenAiCompatibleChat(
  options: {
    baseUrl: string;
    model: string;
    apiKey: string;
    messages: LlmChatMessage[];
    extraHeaders?: Record<string, string>;
    extraBody?: Record<string, unknown>;
    allowRetryWithoutResponseFormat: boolean;
    providerLabel: string;
    signal: AbortSignal;
  },
  fetchImpl: typeof fetch,
): Promise<LlmChatTurnResult> {
  const endpoint = `${options.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    authorization: `Bearer ${options.apiKey}`,
    ...(options.extraHeaders ?? {}),
  };

  const buildPayload = (includeResponseFormat: boolean): Record<string, unknown> => ({
    model: options.model,
    temperature: 0.1,
    ...(includeResponseFormat ? { response_format: { type: 'json_object' } } : {}),
    ...(options.extraBody ?? {}),
    messages: options.messages.map((msg) => {
      const serialized: Record<string, unknown> = {
        role: msg.role,
        content: msg.content,
      };
      if (msg.reasoning_details !== undefined) {
        serialized.reasoning_details = msg.reasoning_details;
      }
      return serialized;
    }),
  });

  let res = await fetchImpl(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(buildPayload(true)),
    signal: options.signal,
  });

  if (res.status === 400 && options.allowRetryWithoutResponseFormat) {
    res = await fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(buildPayload(false)),
      signal: options.signal,
    });
  }

  if (!res.ok) {
    throw new Error(`${options.providerLabel} API returned HTTP ${res.status}`);
  }

  const data = (await res.json()) as {
    choices?: Array<{
      message?: { content?: string; reasoning_details?: unknown };
    }>;
  };
  const message = data.choices?.[0]?.message;
  const result: LlmChatTurnResult = {
    content: message?.content ?? '',
  };
  if (message && message.reasoning_details !== undefined) {
    result.reasoningDetails = message.reasoning_details;
  }
  return result;
}

export async function callLlmChatTurn(
  config: LlmProviderConfig,
  messages: LlmChatMessage[],
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<LlmChatTurnResult> {
  const timeoutMs = config.timeoutMs ?? 20000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    if (config.provider === 'gemini') {
      const model = config.model || 'gemini-2.5-flash';
      const base = (config.baseUrl || 'https://generativelanguage.googleapis.com/v1beta').replace(
        /\/+$/,
        '',
      );
      const url = `${base}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(config.apiKey ?? '')}`;
      const conversation = messages.filter((m) => m.role !== 'system');
      const contents =
        conversation.length === 1
          ? [{ parts: [{ text: conversation[0].content }] }]
          : conversation.map((m) => ({
              role: m.role === 'assistant' ? 'model' : 'user',
              parts: [{ text: m.content }],
            }));
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          contents,
          generationConfig: {
            temperature: 0.1,
            responseMimeType: 'application/json',
          },
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`Gemini API returned HTTP ${res.status}`);
      }
      const data = (await res.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      };
      return { content: data.candidates?.[0]?.content?.parts?.[0]?.text ?? '' };
    }

    if (config.provider === 'openrouter') {
      const model = config.model || DEFAULT_OPENROUTER_MODEL;
      const base = (config.baseUrl || DEFAULT_OPENROUTER_BASE_URL).replace(/\/+$/, '');
      const extraBody: Record<string, unknown> = {};
      if (config.reasoningEnabled !== false) {
        extraBody.reasoning = { enabled: true };
      }
      const explicitProviderOnly =
        config.providerOnly !== undefined
          ? config.providerOnly.map((item) => item.trim()).filter(Boolean)
          : undefined;
      const effectiveProviderOnly =
        explicitProviderOnly !== undefined
          ? explicitProviderOnly
          : model.startsWith('deepseek/')
            ? ['together/spot']
            : [];
      if (effectiveProviderOnly.length > 0) {
        extraBody.provider = {
          only: effectiveProviderOnly,
          allow_fallbacks: config.allowFallbacks ?? false,
        };
      }
      return await callOpenAiCompatibleChat(
        {
          baseUrl: base,
          model,
          apiKey: config.apiKey ?? '',
          messages,
          extraHeaders: {
            'HTTP-Referer': OPENROUTER_REFERER,
            'X-Title': OPENROUTER_TITLE,
          },
          extraBody,
          allowRetryWithoutResponseFormat: true,
          providerLabel: 'OpenRouter',
          signal: controller.signal,
        },
        fetchImpl,
      );
    }

    if (config.provider === 'openai') {
      const model = config.model || 'gpt-4o-mini';
      const normalizedCustomBase = config.baseUrl?.trim().replace(/\/+$/, '');
      const base = normalizedCustomBase || DEFAULT_OPENAI_BASE_URL;
      const isCustomBase = Boolean(normalizedCustomBase && normalizedCustomBase !== DEFAULT_OPENAI_BASE_URL);
      return await callOpenAiCompatibleChat(
        {
          baseUrl: base,
          model,
          apiKey: config.apiKey ?? '',
          messages,
          allowRetryWithoutResponseFormat: isCustomBase,
          providerLabel: 'OpenAI',
          signal: controller.signal,
        },
        fetchImpl,
      );
    }

    if (config.provider === 'anthropic') {
      const model = config.model || 'claude-3-5-haiku-latest';
      const base = (config.baseUrl || 'https://api.anthropic.com/v1').replace(/\/+$/, '');
      const conversation = messages
        .filter((m) => m.role !== 'system')
        .map((m) => ({
          role: m.role === 'assistant' ? 'assistant' : 'user',
          content: m.content,
        }));
      const res = await fetchImpl(`${base}/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': config.apiKey ?? '',
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model,
          max_tokens: 1024,
          temperature: 0.1,
          messages: conversation,
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`Anthropic API returned HTTP ${res.status}`);
      }
      const data = (await res.json()) as {
        content?: Array<{ type?: string; text?: string }>;
      };
      return { content: data.content?.find((c) => c.type === 'text')?.text ?? '' };
    }

    if (config.provider === 'ollama') {
      const model = config.model || 'llama3.2';
      const base = (config.baseUrl || 'http://127.0.0.1:11434').replace(/\/+$/, '');
      const conversation = messages
        .filter((m) => m.role !== 'system')
        .map((m) => ({
          role: m.role,
          content: m.content,
        }));
      const res = await fetchImpl(`${base}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model,
          stream: false,
          format: 'json',
          messages: conversation,
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`Ollama API returned HTTP ${res.status}`);
      }
      const data = (await res.json()) as {
        message?: { content?: string };
      };
      return { content: data.message?.content ?? '' };
    }

    throw new Error(`Unsupported LLM provider "${config.provider}"`);
  } finally {
    clearTimeout(timer);
  }
}

export async function callLlmProvider(
  config: LlmProviderConfig,
  prompt: string,
  fetchImpl: typeof fetch = globalThis.fetch,
  systemPrompt = 'Return strict JSON selector repair proposals only.',
): Promise<string> {
  const turn = await callLlmChatTurn(
    config,
    [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: prompt },
    ],
    fetchImpl,
  );
  return turn.content;
}

type DomProposalEvaluation =
  | {
      kind: 'ok';
      candidateTool: ToolSpec;
      diffs: SelectorDiff[];
      validation: ValidationResult;
      confidence: number;
    }
  | {
      kind: 'declined';
      reason: string;
    }
  | {
      kind: 'parse_error';
      reason: string;
    }
  | {
      kind: 'no_changes';
      reason: string;
    }
  | {
      kind: 'validation_failed';
      diffs: SelectorDiff[];
      validation: ValidationResult;
      reason: string;
    };

function evaluateDomProposal(
  rawResponse: string,
  tool: ToolSpec,
  $: CheerioAPI,
  html: string,
  baseUrl: string,
): DomProposalEvaluation {
  const proposal = extractJsonFromText(rawResponse);
  if (!proposal || !Array.isArray(proposal.fields) || proposal.fields.length === 0) {
    if (proposal && Array.isArray(proposal.fields) && proposal.fields.length === 0 && proposal.reasoning) {
      return {
        kind: 'declined',
        reason: `LLM declined repair: ${proposal.reasoning}`,
      };
    }
    return {
      kind: 'parse_error',
      reason: 'LLM returned invalid or empty selector repair proposal',
    };
  }

  const candidateTool = deepClone(tool);
  const diffs: SelectorDiff[] = [];

  if (
    (candidateTool.kind === 'collection' || candidateTool.kind === 'search') &&
    typeof proposal.containerSelector === 'string' &&
    proposal.containerSelector.trim().length > 0 &&
    proposal.containerSelector.trim() !== (candidateTool.containerSelector ?? '')
  ) {
    const nextContainer = proposal.containerSelector.trim();
    diffs.push({
      toolName: candidateTool.name,
      target: 'container',
      before: candidateTool.containerSelector ?? '',
      after: nextContainer,
    });
    candidateTool.containerSelector = nextContainer;
  }

  for (const proposedField of proposal.fields) {
    if (!proposedField?.name || !proposedField?.selector) continue;
    const idx = candidateTool.fields.findIndex((f) => f.name === proposedField.name);
    if (idx < 0) continue;

    const existing = candidateTool.fields[idx];
    const nextSel = proposedField.selector.trim();
    const nextAttr = proposedField.attribute ?? existing.attribute;
    const nextStrategy = proposedField.strategy ?? (nextAttr ? 'attribute' : 'css');

    if (nextSel !== existing.selector || nextStrategy !== existing.strategy) {
      diffs.push({
        toolName: candidateTool.name,
        fieldName: existing.name,
        target: 'field',
        before: existing.selector,
        after: nextSel,
        beforeStrategy: existing.strategy,
        afterStrategy: nextStrategy,
      });
    }

    candidateTool.fields[idx] = {
      ...existing,
      selector: nextSel,
      strategy: nextStrategy,
      ...(nextAttr ? { attribute: nextAttr } : {}),
    };
  }

  if (diffs.length === 0) {
    return {
      kind: 'no_changes',
      reason: 'LLM proposal did not modify any broken selectors',
    };
  }

  const extraction = extractToolData(html, candidateTool, baseUrl, {}, $);
  const validation = validateExtraction(candidateTool, extraction, html);

  if (!validation.valid) {
    return {
      kind: 'validation_failed',
      diffs,
      validation,
      reason: `LLM selector proposal rejected by contract validator: ${validation.issues.join('; ')}`,
    };
  }

  const reportedConfidence =
    typeof proposal.confidence === 'number' && proposal.confidence > 0 && proposal.confidence <= 1
      ? proposal.confidence
      : 0.82;
  const confidence = Math.min(
    0.95,
    Math.round(
      (reportedConfidence * 0.5 + validation.requiredCoverage * 0.3 + validation.typeAccuracy * 0.2) *
        1000,
    ) / 1000,
  );

  return {
    kind: 'ok',
    candidateTool,
    diffs,
    validation,
    confidence,
  };
}

function buildDomRefinementMessage(
  evaluation: Exclude<DomProposalEvaluation, { kind: 'ok' }>,
): string {
  const details =
    evaluation.kind === 'validation_failed'
      ? `Dry-run validation failed (${evaluation.validation.failureKind}): ${evaluation.validation.issues.join('; ')}`
      : evaluation.reason;
  return [
    'Your previous selector repair proposal failed verification:',
    details,
    'Please fix the selectors and return ONLY valid STRICT JSON matching:',
    '{"containerSelector": string | null, "fields": [{"name": string, "selector": string, "attribute"?: string}], "confidence": number, "reasoning": string}',
  ].join('\n');
}

export async function runTier3LlmHealer(
  $: CheerioAPI,
  html: string,
  tool: ToolSpec,
  baseUrl: string,
  options: Tier3Options,
): Promise<Tier3Result> {
  const startedAt = Date.now();
  const { config: llmConfig } = resolveEffectiveLlmConfig(options.llmConfig);

  if (!llmConfig.enabled || llmConfig.provider === 'none') {
    return {
      succeeded: false,
      diffs: [],
      confidence: 0,
      attempt: {
        tier: 3,
        strategyName: 'llm_repair',
        succeeded: false,
        confidence: 0,
        durationMs: Date.now() - startedAt,
        reason: 'Tier 3 LLM healing is disabled',
      },
    };
  }

  if (llmConfig.provider !== 'ollama' && (!llmConfig.apiKey || llmConfig.apiKey.trim() === '')) {
    return {
      succeeded: false,
      diffs: [],
      confidence: 0,
      attempt: {
        tier: 3,
        strategyName: `llm_${llmConfig.provider}`,
        succeeded: false,
        confidence: 0,
        durationMs: Date.now() - startedAt,
        reason: `No API key configured for provider "${llmConfig.provider}"`,
      },
    };
  }

  if (isLikelyEmptyOrMaintenancePage(html, $)) {
    return {
      succeeded: false,
      diffs: [],
      confidence: 0,
      attempt: {
        tier: 3,
        strategyName: `llm_${llmConfig.provider}`,
        succeeded: false,
        confidence: 0,
        durationMs: Date.now() - startedAt,
        reason: 'Target page is empty or in maintenance mode; skipped LLM healing',
      },
    };
  }

  const domSkeleton = buildDomSkeleton($, 5500);
  const prompt = buildRepairPrompt(tool, domSkeleton);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const messages: LlmChatMessage[] = [
    { role: 'system', content: 'Return strict JSON selector repair proposals only.' },
    { role: 'user', content: prompt },
  ];

  let turn1: LlmChatTurnResult;
  try {
    turn1 = await callLlmChatTurn(llmConfig, messages, fetchImpl);
  } catch (err) {
    return {
      succeeded: false,
      diffs: [],
      confidence: 0,
      attempt: {
        tier: 3,
        strategyName: `llm_${llmConfig.provider}`,
        succeeded: false,
        confidence: 0,
        durationMs: Date.now() - startedAt,
        reason: `LLM request failed: ${err instanceof Error ? err.message : String(err)}`,
      },
    };
  }

  const eval1 = evaluateDomProposal(turn1.content, tool, $, html, baseUrl);
  if (eval1.kind === 'ok') {
    return {
      succeeded: true,
      repairedTool: eval1.candidateTool,
      diffs: eval1.diffs,
      validation: eval1.validation,
      confidence: eval1.confidence,
      attempt: {
        tier: 3,
        strategyName: `llm_${llmConfig.provider}`,
        succeeded: true,
        confidence: eval1.confidence,
        durationMs: Date.now() - startedAt,
        reason: `LLM (${llmConfig.provider}) healed ${eval1.diffs.length} selector(s) and passed dry-run validation`,
        diffs: eval1.diffs,
        validationSummary: eval1.validation,
      },
    };
  }

  if (eval1.kind === 'declined') {
    return {
      succeeded: false,
      diffs: [],
      confidence: 0,
      attempt: {
        tier: 3,
        strategyName: `llm_${llmConfig.provider}`,
        succeeded: false,
        confidence: 0,
        durationMs: Date.now() - startedAt,
        reason: eval1.reason,
      },
    };
  }

  const assistantMessage: LlmChatMessage = {
    role: 'assistant',
    content: turn1.content,
    ...(turn1.reasoningDetails !== undefined ? { reasoning_details: turn1.reasoningDetails } : {}),
  };
  const refinementMessage: LlmChatMessage = {
    role: 'user',
    content: buildDomRefinementMessage(eval1),
  };

  let turn2: LlmChatTurnResult;
  try {
    turn2 = await callLlmChatTurn(
      llmConfig,
      [...messages, assistantMessage, refinementMessage],
      fetchImpl,
    );
  } catch (err) {
    const diffs = eval1.kind === 'validation_failed' ? eval1.diffs : [];
    const validation = eval1.kind === 'validation_failed' ? eval1.validation : undefined;
    return {
      succeeded: false,
      diffs,
      ...(validation ? { validation } : {}),
      confidence: 0,
      attempt: {
        tier: 3,
        strategyName: `llm_${llmConfig.provider}`,
        succeeded: false,
        confidence: 0,
        durationMs: Date.now() - startedAt,
        reason: `${eval1.reason}; refinement turn failed: ${err instanceof Error ? err.message : String(err)}`,
        ...(diffs.length > 0 ? { diffs } : {}),
        ...(validation ? { validationSummary: validation } : {}),
      },
    };
  }

  const eval2 = evaluateDomProposal(turn2.content, tool, $, html, baseUrl);
  if (eval2.kind === 'ok') {
    return {
      succeeded: true,
      repairedTool: eval2.candidateTool,
      diffs: eval2.diffs,
      validation: eval2.validation,
      confidence: eval2.confidence,
      attempt: {
        tier: 3,
        strategyName: `llm_${llmConfig.provider}`,
        succeeded: true,
        confidence: eval2.confidence,
        durationMs: Date.now() - startedAt,
        reason: `LLM (${llmConfig.provider}) healed ${eval2.diffs.length} selector(s) after refinement turn and passed dry-run validation`,
        diffs: eval2.diffs,
        validationSummary: eval2.validation,
      },
    };
  }

  const finalEval =
    eval2.kind === 'validation_failed'
      ? eval2
      : eval1.kind === 'validation_failed'
        ? eval1
        : eval2;
  const finalDiffs = finalEval.kind === 'validation_failed' ? finalEval.diffs : [];
  const finalValidation = finalEval.kind === 'validation_failed' ? finalEval.validation : undefined;

  return {
    succeeded: false,
    diffs: finalDiffs,
    ...(finalValidation ? { validation: finalValidation } : {}),
    confidence: 0,
    attempt: {
      tier: 3,
      strategyName: `llm_${llmConfig.provider}`,
      succeeded: false,
      confidence: 0,
      durationMs: Date.now() - startedAt,
      reason: eval2.reason,
      ...(finalDiffs.length > 0 ? { diffs: finalDiffs } : {}),
      ...(finalValidation ? { validationSummary: finalValidation } : {}),
    },
  };
}
