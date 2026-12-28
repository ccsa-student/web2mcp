import type { CheerioAPI } from 'cheerio';
import type {
  HealAttempt,
  LlmProviderConfig,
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
    'You are a CSS selector repair engine for web2mcp.',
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

async function callLlmProvider(
  config: LlmProviderConfig,
  prompt: string,
  fetchImpl: typeof fetch,
): Promise<string> {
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
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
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
      return data.candidates?.[0]?.content?.parts?.[0]?.text ?? '';
    }

    if (config.provider === 'openai') {
      const model = config.model || 'gpt-4o-mini';
      const base = (config.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
      const res = await fetchImpl(`${base}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${config.apiKey ?? ''}`,
        },
        body: JSON.stringify({
          model,
          temperature: 0.1,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: 'Return strict JSON selector repair proposals only.' },
            { role: 'user', content: prompt },
          ],
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`OpenAI API returned HTTP ${res.status}`);
      }
      const data = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      return data.choices?.[0]?.message?.content ?? '';
    }

    if (config.provider === 'anthropic') {
      const model = config.model || 'claude-3-5-haiku-latest';
      const base = (config.baseUrl || 'https://api.anthropic.com/v1').replace(/\/+$/, '');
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
          messages: [{ role: 'user', content: prompt }],
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`Anthropic API returned HTTP ${res.status}`);
      }
      const data = (await res.json()) as {
        content?: Array<{ type?: string; text?: string }>;
      };
      return data.content?.find((c) => c.type === 'text')?.text ?? '';
    }

    if (config.provider === 'ollama') {
      const model = config.model || 'llama3.2';
      const base = (config.baseUrl || 'http://127.0.0.1:11434').replace(/\/+$/, '');
      const res = await fetchImpl(`${base}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model,
          stream: false,
          format: 'json',
          messages: [{ role: 'user', content: prompt }],
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`Ollama API returned HTTP ${res.status}`);
      }
      const data = (await res.json()) as {
        message?: { content?: string };
      };
      return data.message?.content ?? '';
    }

    throw new Error(`Unsupported LLM provider "${config.provider}"`);
  } finally {
    clearTimeout(timer);
  }
}

export async function runTier3LlmHealer(
  $: CheerioAPI,
  html: string,
  tool: ToolSpec,
  baseUrl: string,
  options: Tier3Options,
): Promise<Tier3Result> {
  const startedAt = Date.now();
  const { llmConfig } = options;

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

  let rawResponse: string;
  try {
    rawResponse = await callLlmProvider(llmConfig, prompt, fetchImpl);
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

  const proposal = extractJsonFromText(rawResponse);
  if (!proposal || !Array.isArray(proposal.fields) || proposal.fields.length === 0) {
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
        reason: proposal?.reasoning
          ? `LLM declined repair: ${proposal.reasoning}`
          : 'LLM returned invalid or empty selector repair proposal',
      },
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
      succeeded: false,
      diffs: [],
      confidence: 0,
      attempt: {
        tier: 3,
        strategyName: `llm_${llmConfig.provider}`,
        succeeded: false,
        confidence: 0,
        durationMs: Date.now() - startedAt,
        reason: 'LLM proposal did not modify any broken selectors',
      },
    };
  }

  // Strictly dry-run validate every LLM proposal against Cheerio + contractValidator
  const extraction = extractToolData(html, candidateTool, baseUrl, {}, $);
  const validation = validateExtraction(candidateTool, extraction, html);

  if (!validation.valid) {
    return {
      succeeded: false,
      diffs,
      validation,
      confidence: 0,
      attempt: {
        tier: 3,
        strategyName: `llm_${llmConfig.provider}`,
        succeeded: false,
        confidence: 0,
        durationMs: Date.now() - startedAt,
        reason: `LLM selector proposal rejected by contract validator: ${validation.issues.join('; ')}`,
        diffs,
        validationSummary: validation,
      },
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
    succeeded: true,
    repairedTool: candidateTool,
    diffs,
    validation,
    confidence,
    attempt: {
      tier: 3,
      strategyName: `llm_${llmConfig.provider}`,
      succeeded: true,
      confidence,
      durationMs: Date.now() - startedAt,
      reason: `LLM (${llmConfig.provider}) healed ${diffs.length} selector(s) and passed dry-run validation`,
      diffs,
      validationSummary: validation,
    },
  };
}
