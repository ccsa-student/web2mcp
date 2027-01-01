import * as cheerio from 'cheerio';
import type { Element } from 'domhandler';
import type { ActionStep, Approval, CapturedApiEndpoint } from '../../shared/types.js';
import { buildCleanSelector, splitIdentifierTokens } from '../healing/selectorUtils.js';
import type { PlaywrightStorageState } from '../store/sessionVault.js';
import { assertSafeResolvedUrl, UnsafeUrlError, type DnsLookupFn, type UrlCheck } from './fetcher.js';
import {
  withPooledPlaywrightPage,
  type PlaywrightPage,
  type PlaywrightRequest,
} from './headlessBrowser.js';
import { isRecordedHost } from './recordedCall.js';

export interface RunActionToolOptions {
  url: string;
  steps: ActionStep[];
  params?: Record<string, unknown>;
  timeoutMs?: number;
  headers?: Record<string, string>;
  allowLocalhost?: boolean;
  storageState?: PlaywrightStorageState;
  maxCapture?: number;
  lookupImpl?: DnsLookupFn;
  checkUrl?: UrlCheck;
  approval?: Approval;
  actsByOpening?: boolean;
  healedSteps?: HealedActionStep[];
}

export interface HealedActionStep {
  stepIndex: number;
  beforeSelector: string;
  afterSelector: string;
  strategy: 'fallback_selector' | 'semantic_recovery';
}

export interface RunActionToolResult {
  ok: boolean;
  url: string;
  html: string;
  text: string;
  statusCode: number;
  capturedApis: CapturedApiEndpoint[];
  updatedSteps: ActionStep[];
  error?: string;
}

const STOPWORD_TOKENS = new Set([
  'the',
  'a',
  'an',
  'to',
  'of',
  'in',
  'on',
  'for',
  'and',
  'or',
  'with',
  'by',
  'input',
  'button',
  'select',
  'div',
  'span',
  'form',
  'field',
  'element',
  'click',
  'fill',
  'wait',
  'scroll',
  'data',
  'testid',
  'class',
  'type',
  'name',
  'id',
]);

function extractActionHintTokens(step: ActionStep): string[] {
  const rawParts: string[] = [];
  if (step.description) rawParts.push(step.description);
  if (step.paramName) rawParts.push(step.paramName);
  if (step.selector) rawParts.push(step.selector);
  if (step.fallbackSelectors) {
    rawParts.push(...step.fallbackSelectors);
  }

  const tokens = new Set<string>();
  for (const part of rawParts) {
    for (const tok of splitIdentifierTokens(part)) {
      if (tok.length >= 2 && !STOPWORD_TOKENS.has(tok)) {
        tokens.add(tok);
      }
    }
  }
  return Array.from(tokens);
}

function getCandidateQueryForStepType(stepType: ActionStep['type']): string {
  switch (stepType) {
    case 'fill':
      return 'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="checkbox"]):not([type="radio"]), textarea, [contenteditable="true"]';
    case 'select':
      return 'select';
    case 'click':
      return 'button, a[href], [role="button"], input[type="submit"], input[type="button"], [data-action], summary, label';
    case 'wait':
    case 'scroll':
      return '[id], [data-testid], [data-action], [aria-label], [role], main, section, article, ul, ol, table';
  }
}

function getAssociatedLabelText($: cheerio.CheerioAPI, el: Element): string {
  const parts: string[] = [];
  const id = el.attribs?.id?.trim();
  if (id) {
    const escaped = id.replace(/["\\]/g, '\\$&');
    const $forLabel = $(`label[for="${escaped}"]`).first();
    if ($forLabel.length > 0) {
      parts.push($forLabel.text().replace(/\s+/g, ' ').trim());
    }
  }
  const $parentLabel = $(el).closest('label');
  if ($parentLabel.length > 0) {
    parts.push($parentLabel.text().replace(/\s+/g, ' ').trim());
  }
  const labelledBy = el.attribs?.['aria-labelledby']?.trim();
  if (labelledBy) {
    for (const refId of labelledBy.split(/\s+/)) {
      const escaped = refId.replace(/["\\]/g, '\\$&');
      const txt = $(`#${escaped}`).first().text().replace(/\s+/g, ' ').trim();
      if (txt) parts.push(txt);
    }
  }
  return parts.join(' ').trim();
}

function scoreTokenOverlap(haystack: string, hintTokens: string[], weight: number): number {
  if (!haystack || hintTokens.length === 0) return 0;
  const hayTokens = new Set(splitIdentifierTokens(haystack));
  const lowerHay = haystack.toLowerCase();
  let score = 0;
  for (const tok of hintTokens) {
    if (hayTokens.has(tok)) {
      score += weight;
    } else if (tok.length >= 3 && lowerHay.includes(tok)) {
      score += Math.round(weight * 0.6);
    }
  }
  return score;
}

function findSemanticActionSelector(
  html: string,
  step: ActionStep,
): string | undefined {
  const hintTokens = extractActionHintTokens(step);
  if (hintTokens.length === 0) return undefined;

  const $ = cheerio.load(html);
  const candidates = $(getCandidateQueryForStepType(step.type))
    .toArray()
    .filter((node): node is Element => node.type === 'tag');
  if (candidates.length === 0) return undefined;

  let bestEl: Element | undefined;
  let bestScore = 0;

  for (const el of candidates) {
    const labelText = getAssociatedLabelText($, el);
    const ariaLabel = el.attribs?.['aria-label'] ?? '';
    const dataAction = el.attribs?.['data-action'] ?? '';
    const dataTestId = el.attribs?.['data-testid'] ?? '';
    const nameAttr = el.attribs?.name ?? '';
    const idAttr = el.attribs?.id ?? '';
    const placeholder = el.attribs?.placeholder ?? '';
    const titleAttr = el.attribs?.title ?? '';
    const roleAttr = el.attribs?.role ?? '';
    const clsAttr = el.attribs?.class ?? '';
    const valueAttr = el.attribs?.value ?? '';
    const textContent = $(el).text().replace(/\s+/g, ' ').trim().slice(0, 120);

    let score = 0;
    score += scoreTokenOverlap(labelText, hintTokens, 40);
    score += scoreTokenOverlap(ariaLabel, hintTokens, 36);
    score += scoreTokenOverlap(dataAction, hintTokens, 38);
    score += scoreTokenOverlap(dataTestId, hintTokens, 36);
    score += scoreTokenOverlap(nameAttr, hintTokens, 34);
    score += scoreTokenOverlap(idAttr, hintTokens, 32);
    score += scoreTokenOverlap(textContent, hintTokens, 30);
    score += scoreTokenOverlap(valueAttr, hintTokens, 26);
    score += scoreTokenOverlap(placeholder, hintTokens, 25);
    score += scoreTokenOverlap(titleAttr, hintTokens, 22);
    score += scoreTokenOverlap(roleAttr, hintTokens, 16);
    score += scoreTokenOverlap(clsAttr, hintTokens, 14);

    if (score > bestScore) {
      bestScore = score;
      bestEl = el;
    }
  }

  if (!bestEl || bestScore < 24) {
    return undefined;
  }

  const selector = buildCleanSelector($, bestEl);
  return selector || undefined;
}

async function selectorExistsOnPage(
  page: PlaywrightPage,
  selector: string,
  waitMs: number,
): Promise<boolean> {
  try {
    if (typeof page.$ === 'function') {
      const existing = await page.$(selector);
      if (existing) return true;
    }
    if (waitMs > 0 && typeof page.waitForSelector === 'function') {
      const found = await page
        .waitForSelector(selector, { timeout: waitMs })
        .catch(() => null);
      return Boolean(found);
    }
  } catch {
    return false;
  }
  return false;
}

function recordHealedStep(
  updatedSteps: ActionStep[],
  healedSteps: HealedActionStep[],
  stepIndex: number,
  beforeSelector: string,
  afterSelector: string,
  strategy: 'fallback_selector' | 'semantic_recovery',
): void {
  healedSteps.push({
    stepIndex,
    beforeSelector,
    afterSelector,
    strategy,
  });

  const existing = updatedSteps[stepIndex];
  const nextFallbacks = [
    ...(existing.fallbackSelectors ?? []).filter((fb) => fb !== afterSelector),
  ];
  if (beforeSelector && beforeSelector !== afterSelector && !nextFallbacks.includes(beforeSelector)) {
    nextFallbacks.unshift(beforeSelector);
  }
  updatedSteps[stepIndex] = {
    ...existing,
    selector: afterSelector,
    fallbackSelectors: nextFallbacks.slice(0, 6),
  };
}

async function resolveStepSelector(
  page: PlaywrightPage,
  step: ActionStep,
  stepIndex: number,
  stepTimeoutMs: number,
  updatedSteps: ActionStep[],
  healedSteps: HealedActionStep[],
): Promise<string> {
  const primary = step.selector?.trim();
  const primaryWaitMs = Math.min(stepTimeoutMs, 1500);

  if (primary) {
    const foundPrimary = await selectorExistsOnPage(page, primary, primaryWaitMs);
    if (foundPrimary) {
      return primary;
    }
  }

  for (const fallback of step.fallbackSelectors ?? []) {
    const trimmed = fallback.trim();
    if (!trimmed || trimmed === primary) continue;
    const foundFallback = await selectorExistsOnPage(page, trimmed, 300);
    if (foundFallback) {
      if (primary) {
        recordHealedStep(
          updatedSteps,
          healedSteps,
          stepIndex,
          primary,
          trimmed,
          'fallback_selector',
        );
      }
      return trimmed;
    }
  }

  const html = await page.content();
  const recovered = findSemanticActionSelector(html, step);
  if (recovered) {
    const verified = await selectorExistsOnPage(page, recovered, 300);
    if (verified) {
      recordHealedStep(
        updatedSteps,
        healedSteps,
        stepIndex,
        primary ?? '',
        recovered,
        'semantic_recovery',
      );
      return recovered;
    }
  }

  throw new Error(
    `Could not resolve selector "${primary ?? '(none)'}" for action step #${stepIndex + 1} (${step.type})`,
  );
}

export function resolveStepInputValue(
  step: ActionStep,
  params?: Record<string, unknown>,
): string {
  if (step.paramName && params && params[step.paramName] !== undefined && params[step.paramName] !== null) {
    return String(params[step.paramName]);
  }
  return step.value ?? '';
}

export async function runActionTool(
  opts: RunActionToolOptions,
): Promise<RunActionToolResult> {
  const parsedInitial = await assertSafeResolvedUrl(opts.url, {
    allowLocalhost: opts.allowLocalhost,
    lookupImpl: opts.lookupImpl,
  });

  const timeoutMs = opts.timeoutMs ?? 20000;
  const updatedSteps: ActionStep[] = opts.steps.map((s) => ({
    ...s,
    ...(s.fallbackSelectors ? { fallbackSelectors: [...s.fallbackSelectors] } : {}),
  }));
  const healedSteps = opts.healedSteps ?? [];
  const isChange = (request: PlaywrightRequest) =>
    !['GET', 'HEAD'].includes(request.method()) &&
    request.resourceType() !== 'ping' &&
    isRecordedHost(request.url(), parsedInitial.href, []);

  return withPooledPlaywrightPage(
    {
      initialUrl: parsedInitial,
      timeoutMs,
      headers: opts.headers,
      allowLocalhost: opts.allowLocalhost,
      storageState: opts.storageState,
      maxCapture: opts.maxCapture,
      lookupImpl: opts.lookupImpl,
      checkUrl: opts.checkUrl,
      isChange: opts.approval && isChange,
    },
    async (session) => {
      const { page } = session;
      const startedAt = Date.now();
      const remainingMs = () => Math.max(250, timeoutMs - (Date.now() - startedAt));

      let statusCode = 200;
      let hasActed = false;
      const reportAct = () => {
        if (!hasActed) opts.approval?.onAct();
        hasActed = true;
      };
      const act = () => {
        reportAct();
        session.startAct();
      };
      const settle = async (mustSend = false) => {
        const status = await session.settle(remainingMs(), mustSend).catch((err) => {
          if (opts.approval) statusCode = 0;
          throw err;
        });
        statusCode = status ?? statusCode;
        if (status !== undefined && status >= 400) {
          throw new Error(`The site answered with HTTP ${status}`);
        }
      };

      let question: string | undefined;
      if (opts.approval) {
        page.on('dialog', (dialog) => {
          if (dialog.type() === 'confirm' || dialog.type() === 'prompt') question ??= dialog.message();
          const answer = dialog.type() === 'beforeunload' ? dialog.accept() : dialog.dismiss();
          answer.catch(() => undefined);
        });
      }
      const stopIfUnseen = () => {
        if (question !== undefined) {
          const asked = question.replace(/\s+/g, ' ').slice(0, 200);
          throw new Error(`The page asked "${asked}" and web2mcp answered no.`);
        }
        if (opts.approval && session.hasOpenedWindow()) {
          throw new Error('The answer opened in a new window, which web2mcp cannot read.');
        }
      };

      try {
        if (opts.approval && opts.actsByOpening) {
          const onlyOpens = updatedSteps.every(({ type }) => type === 'wait' || type === 'scroll');
          if (onlyOpens) act();
          else reportAct();
        }
        const navResponse = await session.navigate(parsedInitial.toString(), remainingMs());
        statusCode = navResponse?.status() ?? 200;

        await page
          .waitForLoadState('networkidle', { timeout: Math.min(1500, remainingMs()) })
          .catch(() => undefined);

        for (let i = 0; i < updatedSteps.length; i++) {
          stopIfUnseen();
          const step = updatedSteps[i];
          const stepBudget = Math.min(step.timeoutMs ?? 5000, remainingMs());

          if (step.type === 'wait') {
            if (step.selector) {
              await resolveStepSelector(page, step, i, stepBudget, updatedSteps, healedSteps);
            } else {
              const waitDuration = Math.min(step.timeoutMs ?? 500, remainingMs());
              await new Promise<void>((resolve) => setTimeout(resolve, waitDuration));
            }
            continue;
          }

          if (step.type === 'scroll') {
            if (step.selector) {
              const sel = await resolveStepSelector(
                page,
                step,
                i,
                stepBudget,
                updatedSteps,
                healedSteps,
              );
              if (typeof page.$ === 'function') {
                const handle = await page.$(sel);
                if (handle && typeof handle.scrollIntoViewIfNeeded === 'function') {
                  await handle.scrollIntoViewIfNeeded({ timeout: stepBudget });
                }
              }
            } else if (typeof page.evaluate === 'function') {
              const parsedAmount = step.value ? Number.parseInt(step.value, 10) : Number.NaN;
              if (Number.isFinite(parsedAmount)) {
                await page.evaluate(`window.scrollBy(0, ${parsedAmount})`);
              } else {
                await page.evaluate(
                  'window.scrollTo(0, (document.body && document.body.scrollHeight) || 1200)',
                );
              }
            }
            await new Promise<void>((resolve) =>
              setTimeout(resolve, Math.min(250, remainingMs())),
            );
            continue;
          }

          if (step.type === 'fill') {
            const sel = await resolveStepSelector(
              page,
              step,
              i,
              stepBudget,
              updatedSteps,
              healedSteps,
            );
            const value = resolveStepInputValue(step, opts.params);
            if (typeof page.fill === 'function') {
              act();
              await page.fill(sel, value, { timeout: stepBudget });
            } else {
              throw new Error('Playwright page.fill is unavailable');
            }
            continue;
          }

          if (step.type === 'select') {
            const sel = await resolveStepSelector(
              page,
              step,
              i,
              stepBudget,
              updatedSteps,
              healedSteps,
            );
            const value = resolveStepInputValue(step, opts.params);
            if (typeof page.selectOption === 'function') {
              act();
              await page.selectOption(sel, value, { timeout: stepBudget });
            } else {
              throw new Error('Playwright page.selectOption is unavailable');
            }
            if (opts.approval) await settle();
            continue;
          }

          if (step.type === 'click') {
            const sel = await resolveStepSelector(
              page,
              step,
              i,
              stepBudget,
              updatedSteps,
              healedSteps,
            );
            if (typeof page.click === 'function') {
              act();
              await page.click(sel, { timeout: stepBudget }).catch((err: Error) => {
                if (!err.message.includes('- click action done')) throw err;
              });
            } else {
              throw new Error('Playwright page.click is unavailable');
            }
            await settle();
            await page
              .waitForLoadState('networkidle', { timeout: Math.min(800, remainingMs()) })
              .catch(() => undefined);
            continue;
          }
        }

        stopIfUnseen();
        if (opts.approval && hasActed) await settle(true).finally(stopIfUnseen);
        const ssrfErr = session.getSsrfError();
        if (ssrfErr) {
          throw ssrfErr;
        }

        await session.flushCaptureTasks(400);

        const read = async () => ({
          html: await page.content(),
          text: String((await page.evaluate?.('document.body?.innerText')) ?? ''),
        });
        const answer = await read().catch(async () => {
          await settle();
          return read();
        });

        const finalUrl = page.url() || parsedInitial.toString();
        await assertSafeResolvedUrl(finalUrl, {
          allowLocalhost: opts.allowLocalhost,
          lookupImpl: opts.lookupImpl,
        });

        return {
          ok: true,
          url: finalUrl,
          ...answer,
          statusCode,
          capturedApis: session.getCapturedApis(),
          updatedSteps,
        };
      } catch (err) {
        if (err instanceof UnsafeUrlError) {
          throw err;
        }
        await session.flushCaptureTasks(200).catch(() => undefined);
        const openUrl = page.url();
        const currentUrl = openUrl.startsWith('http') ? openUrl : parsedInitial.toString();
        const html = await page.content().catch(() => '');
        return {
          ok: false,
          url: currentUrl,
          html,
          text: '',
          statusCode,
          capturedApis: session.getCapturedApis(),
          updatedSteps,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
  );
}
