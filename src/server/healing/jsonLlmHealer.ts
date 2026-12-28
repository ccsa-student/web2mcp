import type {
  HealAttempt,
  SelectorDiff,
  ToolSpec,
  ValidationResult,
} from '../../shared/types.js';
import {
  extractJsonToolData,
  isLikelyEmptyOrMaintenanceJson,
  validateExtraction,
} from './contractValidator.js';
import {
  computeJsonToolDiffs,
  deepClone,
  isPlainObject,
} from './jsonPathMapper.js';
import {
  callLlmChatTurn,
  resolveEffectiveLlmConfig,
  type LlmChatMessage,
  type LlmChatTurnResult,
  type Tier3Options,
} from './tier3LlmHealer.js';

export interface JsonLlmHealResult {
  succeeded: boolean;
  repairedTool?: ToolSpec;
  diffs: SelectorDiff[];
  validation?: ValidationResult;
  confidence: number;
  attempt: HealAttempt;
}

interface JsonLlmProposal {
  itemsJsonPath?: string;
  fields?: Array<{
    name: string;
    jsonPath: string;
  }>;
  confidence?: number;
  reasoning?: string;
}

function buildCompactJsonSample(payload: unknown, maxChars = 4500): string {
  const prune = (node: unknown, depth: number): unknown => {
    if (typeof node === 'string') {
      return node.length > 140 ? `${node.slice(0, 137)}...` : node;
    }
    if (typeof node === 'number' || typeof node === 'boolean' || node === null) {
      return node;
    }
    if (depth >= 5) {
      if (Array.isArray(node)) return `[Array(${node.length})]`;
      if (isPlainObject(node)) return '[Object]';
      return undefined;
    }
    if (Array.isArray(node)) {
      return node.slice(0, 3).map((item) => prune(item, depth + 1));
    }
    if (isPlainObject(node)) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node).slice(0, 20)) {
        out[k] = prune(v, depth + 1);
      }
      return out;
    }
    return undefined;
  };

  const raw = JSON.stringify(prune(payload, 0));
  return raw.length > maxChars ? `${raw.slice(0, maxChars - 3)}...` : raw;
}

function extractJsonProposalFromText(raw: string): JsonLlmProposal | null {
  const trimmed = raw.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1)) as JsonLlmProposal;
  } catch {
    return null;
  }
}

function buildJsonRepairPrompt(tool: ToolSpec, compactJsonSample: string): string {
  const specSummary = {
    toolName: tool.name,
    previousItemsJsonPath: tool.itemsJsonPath ?? '$',
    fields: tool.fields.map((f) => ({
      name: f.name,
      valueType: f.valueType,
      required: f.required,
      previousJsonPath: f.jsonPath || f.selector,
      semanticTokens: f.fingerprint.semanticTokens.slice(0, 8),
      baselineSamples: f.fingerprint.sampleValues.slice(0, 3),
    })),
  };

  return [
    'You are a JSON API schema repair engine for web2mcp.',
    'Given a broken JSON extraction recipe and a compact live JSON response sample, propose the new dot-notation itemsJsonPath and relative field jsonPath values.',
    'Rules:',
    '- Return STRICT JSON only (no prose outside JSON).',
    '- Use "$" for itemsJsonPath if the root payload is already the items array, otherwise dot notation like "items" or "payload.records".',
    '- Field jsonPath values must be relative to each item object (e.g. "headline", "pricing.unit_price").',
    '- If the payload is empty or in maintenance mode and the data does not exist, return {"itemsJsonPath": "$", "fields": [], "confidence": 0, "reasoning": "data absent"}.',
    'Output JSON schema:',
    '{"itemsJsonPath": string, "fields": [{"name": string, "jsonPath": string}], "confidence": number, "reasoning": string}',
    '',
    'BROKEN_RECIPE:',
    JSON.stringify(specSummary),
    '',
    'JSON_SAMPLE:',
    compactJsonSample,
  ].join('\n');
}

type JsonProposalEvaluation =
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

function evaluateJsonProposal(
  rawResponse: string,
  tool: ToolSpec,
  jsonPayload: unknown,
  rawJsonText: string,
  baseUrl: string,
): JsonProposalEvaluation {
  const proposal = extractJsonProposalFromText(rawResponse);
  if (!proposal || !Array.isArray(proposal.fields) || proposal.fields.length === 0) {
    if (
      proposal &&
      Array.isArray(proposal.fields) &&
      proposal.fields.length === 0 &&
      proposal.reasoning
    ) {
      return {
        kind: 'declined',
        reason: `LLM declined JSON repair: ${proposal.reasoning}`,
      };
    }
    return {
      kind: 'parse_error',
      reason: 'LLM returned invalid or empty JSON schema repair proposal',
    };
  }

  const candidateTool = deepClone(tool);
  if (typeof proposal.itemsJsonPath === 'string' && proposal.itemsJsonPath.trim().length > 0) {
    candidateTool.itemsJsonPath = proposal.itemsJsonPath.trim();
  }

  for (const proposedField of proposal.fields) {
    if (!proposedField?.name || !proposedField?.jsonPath) continue;
    const idx = candidateTool.fields.findIndex((f) => f.name === proposedField.name);
    if (idx < 0) continue;

    const existing = candidateTool.fields[idx];
    const nextPath = proposedField.jsonPath.trim();
    const prevPath = existing.jsonPath || existing.selector;
    const nextFallbacks =
      prevPath && prevPath !== nextPath
        ? Array.from(new Set([prevPath, ...existing.fallbackSelectors])).slice(0, 5)
        : [...existing.fallbackSelectors];

    candidateTool.fields[idx] = {
      ...existing,
      strategy: 'json_api',
      jsonPath: nextPath,
      selector: nextPath,
      fallbackSelectors: nextFallbacks,
    };
  }

  const diffs = computeJsonToolDiffs(tool, candidateTool);
  if (diffs.length === 0) {
    return {
      kind: 'no_changes',
      reason: 'LLM proposal did not modify any broken JSON paths',
    };
  }

  const extraction = extractJsonToolData(jsonPayload, candidateTool, baseUrl, {});
  const validation = validateExtraction(candidateTool, extraction, rawJsonText);

  if (!validation.valid) {
    return {
      kind: 'validation_failed',
      diffs,
      validation,
      reason: `LLM JSON proposal rejected by contract validator: ${validation.issues.join('; ')}`,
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

function buildJsonRefinementMessage(
  evaluation: Exclude<JsonProposalEvaluation, { kind: 'ok' }>,
): string {
  const details =
    evaluation.kind === 'validation_failed'
      ? `Dry-run validation failed (${evaluation.validation.failureKind}): ${evaluation.validation.issues.join('; ')}`
      : evaluation.reason;
  return [
    'Your previous JSON schema repair proposal failed verification:',
    details,
    'Please fix the JSON paths and return ONLY valid STRICT JSON matching:',
    '{"itemsJsonPath": string, "fields": [{"name": string, "jsonPath": string}], "confidence": number, "reasoning": string}',
  ].join('\n');
}

export async function runTier3JsonLlmHealer(
  jsonPayload: unknown,
  tool: ToolSpec,
  baseUrl: string,
  options: Tier3Options,
): Promise<JsonLlmHealResult> {
  const startedAt = Date.now();
  const { config: llmConfig } = resolveEffectiveLlmConfig(options.llmConfig);

  if (!llmConfig.enabled || llmConfig.provider === 'none') {
    return {
      succeeded: false,
      diffs: [],
      confidence: 0,
      attempt: {
        tier: 3,
        strategyName: 'llm_json_repair',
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
        strategyName: `llm_json_${llmConfig.provider}`,
        succeeded: false,
        confidence: 0,
        durationMs: Date.now() - startedAt,
        reason: `No API key configured for provider "${llmConfig.provider}"`,
      },
    };
  }

  if (isLikelyEmptyOrMaintenanceJson(jsonPayload)) {
    return {
      succeeded: false,
      diffs: [],
      confidence: 0,
      attempt: {
        tier: 3,
        strategyName: `llm_json_${llmConfig.provider}`,
        succeeded: false,
        confidence: 0,
        durationMs: Date.now() - startedAt,
        reason: 'Target JSON payload is empty or in maintenance mode; skipped LLM healing',
      },
    };
  }

  const compactSample = buildCompactJsonSample(jsonPayload, 4500);
  const prompt = buildJsonRepairPrompt(tool, compactSample);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const rawJsonText = JSON.stringify(jsonPayload);
  const messages: LlmChatMessage[] = [
    { role: 'system', content: 'Return strict JSON schema repair proposals only.' },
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
        strategyName: `llm_json_${llmConfig.provider}`,
        succeeded: false,
        confidence: 0,
        durationMs: Date.now() - startedAt,
        reason: `LLM request failed: ${err instanceof Error ? err.message : String(err)}`,
      },
    };
  }

  const eval1 = evaluateJsonProposal(turn1.content, tool, jsonPayload, rawJsonText, baseUrl);
  if (eval1.kind === 'ok') {
    return {
      succeeded: true,
      repairedTool: eval1.candidateTool,
      diffs: eval1.diffs,
      validation: eval1.validation,
      confidence: eval1.confidence,
      attempt: {
        tier: 3,
        strategyName: `llm_json_${llmConfig.provider}`,
        succeeded: true,
        confidence: eval1.confidence,
        durationMs: Date.now() - startedAt,
        reason: `LLM (${llmConfig.provider}) healed ${eval1.diffs.length} JSON path(s) and passed dry-run validation`,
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
        strategyName: `llm_json_${llmConfig.provider}`,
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
    content: buildJsonRefinementMessage(eval1),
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
        strategyName: `llm_json_${llmConfig.provider}`,
        succeeded: false,
        confidence: 0,
        durationMs: Date.now() - startedAt,
        reason: `${eval1.reason}; refinement turn failed: ${err instanceof Error ? err.message : String(err)}`,
        ...(diffs.length > 0 ? { diffs } : {}),
        ...(validation ? { validationSummary: validation } : {}),
      },
    };
  }

  const eval2 = evaluateJsonProposal(turn2.content, tool, jsonPayload, rawJsonText, baseUrl);
  if (eval2.kind === 'ok') {
    return {
      succeeded: true,
      repairedTool: eval2.candidateTool,
      diffs: eval2.diffs,
      validation: eval2.validation,
      confidence: eval2.confidence,
      attempt: {
        tier: 3,
        strategyName: `llm_json_${llmConfig.provider}`,
        succeeded: true,
        confidence: eval2.confidence,
        durationMs: Date.now() - startedAt,
        reason: `LLM (${llmConfig.provider}) healed ${eval2.diffs.length} JSON path(s) after refinement turn and passed dry-run validation`,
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
      strategyName: `llm_json_${llmConfig.provider}`,
      succeeded: false,
      confidence: 0,
      durationMs: Date.now() - startedAt,
      reason: eval2.reason,
      ...(finalDiffs.length > 0 ? { diffs: finalDiffs } : {}),
      ...(finalValidation ? { validationSummary: finalValidation } : {}),
    },
  };
}
