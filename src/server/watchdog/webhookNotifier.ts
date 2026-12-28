import crypto from 'node:crypto';
import type { SiteStatus, WebhookConfig } from '../../shared/types.js';
import { assertSafeResolvedUrl, type DnsLookupFn } from '../discovery/fetcher.js';

export type DriftWebhookEventType = 'healed' | 'failure' | 'auth_expired' | 'test';

export interface DriftWebhookPayload {
  event: DriftWebhookEventType;
  timestamp: string;
  siteId?: string;
  siteName?: string;
  siteSlug?: string;
  status?: SiteStatus;
  blueprintVersion?: number;
  healedAny?: boolean;
  message?: string;
  errors?: string[];
}

export interface SendDriftWebhookOptions {
  allowLocalhost?: boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  lookupImpl?: DnsLookupFn;
}

export interface SendDriftWebhookResult {
  ok: boolean;
  statusCode?: number;
  error?: string;
}

const DEFAULT_WEBHOOK_TIMEOUT_MS = 5_000;

export async function sendDriftWebhook(
  config: WebhookConfig,
  payload: DriftWebhookPayload,
  options: SendDriftWebhookOptions = {},
): Promise<SendDriftWebhookResult> {
  const rawUrl = config.url?.trim();
  if (!rawUrl) {
    return { ok: false, error: 'Webhook URL is not configured.' };
  }

  let validatedUrl: URL;
  try {
    validatedUrl = await assertSafeResolvedUrl(rawUrl, {
      allowLocalhost: options.allowLocalhost,
      lookupImpl: options.lookupImpl,
    });
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Invalid webhook URL.',
    };
  }

  const body = JSON.stringify(payload);
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'user-agent': 'web2mcp-watchdog/1.0',
  };

  const secret = config.secret?.trim();
  if (secret) {
    const digest = crypto.createHmac('sha256', secret).update(body).digest('hex');
    headers['X-Web2MCP-Signature'] = `sha256=${digest}`;
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs =
    typeof options.timeoutMs === 'number' && options.timeoutMs > 0
      ? Math.min(options.timeoutMs, DEFAULT_WEBHOOK_TIMEOUT_MS)
      : DEFAULT_WEBHOOK_TIMEOUT_MS;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  try {
    const response = await fetchImpl(validatedUrl.toString(), {
      method: 'POST',
      headers,
      body,
      redirect: 'manual',
      signal: controller.signal,
    });

    if (response.status >= 300 && response.status < 400) {
      return {
        ok: false,
        statusCode: response.status,
        error: `Webhook endpoint returned redirect HTTP ${response.status}`,
      };
    }

    if (!response.ok) {
      return {
        ok: false,
        statusCode: response.status,
        error: `Webhook endpoint returned HTTP ${response.status}`,
      };
    }

    return {
      ok: true,
      statusCode: response.status,
    };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      return { ok: false, error: `Webhook request timed out after ${timeoutMs}ms` };
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Webhook request failed',
    };
  } finally {
    clearTimeout(timer);
  }
}
