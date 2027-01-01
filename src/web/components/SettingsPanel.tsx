import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  Bell,
  CheckCircle2,
  Cpu,
  KeyRound,
  Loader2,
  Lock,
  Play,
  RefreshCw,
  Save,
  Send,
  Settings,
  ShieldCheck,
  Sparkles,
  Trash2,
  XCircle,
} from 'lucide-react';
import type {
  LlmProviderName,
  PublicAppSettings,
  WebhookConfig,
} from '../../shared/types';
import {
  api,
  type RuntimeStatus,
  type WatchdogStatus,
  type WebhookTestResponse,
} from '../api/client';
import { ProxySettings } from './ProxySettings';
import {
  cn,
  ErrorBanner,
  formatDuration,
  formatRelativeTime,
  SectionHeader,
} from './ui';

interface SettingsPanelProps {
  onToast: (tone: 'success' | 'error' | 'info' | 'warning', title: string, desc?: string) => void;
  onSitesChanged: () => void;
  authTokenPresent?: boolean;
  onTokenCleared?: () => void;
}

const OPENROUTER_MODEL_PRESETS = [
  {
    model: 'deepseek/deepseek-v4.1-flash-1214',
    providerOnly: ['together/spot'],
    allowFallbacks: false,
  },
  {
    model: 'moonshotai/kimi-k3.2-flash',
    providerOnly: [] as string[],
    allowFallbacks: true,
  },
] as const;

const DEFAULT_OPENROUTER_PROVIDER_ONLY = ['together/spot'];

const parseProviderOnly = (raw: string): string[] =>
  raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

const PROVIDER_DEFAULTS: Record<LlmProviderName, { model: string; baseUrl: string; needsKey: boolean; envVar?: string }> = {
  none: { model: '', baseUrl: '', needsKey: false },
  gemini: { model: 'gemini-2.5-flash', baseUrl: '', needsKey: true, envVar: 'GEMINI_API_KEY' },
  openai: { model: 'gpt-4o-mini', baseUrl: '', needsKey: true, envVar: 'OPENAI_API_KEY' },
  anthropic: { model: 'claude-3-5-haiku-latest', baseUrl: '', needsKey: true, envVar: 'ANTHROPIC_API_KEY' },
  openrouter: {
    model: 'deepseek/deepseek-v4.1-flash-1214',
    baseUrl: 'https://openrouter.ai/api/v1',
    needsKey: true,
    envVar: 'OPENROUTER_API_KEY',
  },
  ollama: { model: 'qwen2.5-coder:7b', baseUrl: 'http://127.0.0.1:11434', needsKey: false },
};

export const SettingsPanel: React.FC<SettingsPanelProps> = ({
  onToast,
  onSitesChanged,
  authTokenPresent = false,
  onTokenCleared,
}) => {
  const [settings, setSettings] = useState<PublicAppSettings | null>(null);
  const [watchdog, setWatchdog] = useState<WatchdogStatus | null>(null);
  const [runtime, setRuntime] = useState<RuntimeStatus | null>(null);
  const [checkingRuntime, setCheckingRuntime] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [runningWatchdog, setRunningWatchdog] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [provider, setProvider] = useState<LlmProviderName>('none');
  const [llmEnabled, setLlmEnabled] = useState(false);
  const [model, setModel] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [clearApiKey, setClearApiKey] = useState(false);
  const [llmTimeoutMs, setLlmTimeoutMs] = useState(20000);
  const [providerOnlyInput, setProviderOnlyInput] = useState(
    DEFAULT_OPENROUTER_PROVIDER_ONLY.join(', '),
  );
  const [allowFallbacks, setAllowFallbacks] = useState(false);
  const [reasoningEnabled, setReasoningEnabled] = useState(true);
  const [watchdogEnabled, setWatchdogEnabled] = useState(false);
  const [watchdogInterval, setWatchdogInterval] = useState(60);
  const [allowLocalhost, setAllowLocalhost] = useState(true);
  const [defaultTimeoutMs, setDefaultTimeoutMs] = useState(12000);
  const [maxRetries, setMaxRetries] = useState(2);
  const [respectRobots, setRespectRobots] = useState(false);
  const [answerInAiApp, setAnswerInAiApp] = useState(false);

  const [webhookEnabled, setWebhookEnabled] = useState(false);
  const [webhookUrl, setWebhookUrl] = useState('');
  const [webhookSecretInput, setWebhookSecretInput] = useState('');
  const [clearWebhookSecret, setClearWebhookSecret] = useState(false);
  const [notifyOnHeal, setNotifyOnHeal] = useState(true);
  const [notifyOnFailure, setNotifyOnFailure] = useState(true);
  const [notifyOnAuthExpired, setNotifyOnAuthExpired] = useState(true);
  const [testingWebhook, setTestingWebhook] = useState(false);
  const [webhookTestResult, setWebhookTestResult] = useState<WebhookTestResponse | null>(null);

  const hydrate = (s: PublicAppSettings) => {
    setSettings(s);
    setProvider(s.llm.provider);
    setLlmEnabled(s.llm.enabled);
    const hydratedModel = s.llm.model ?? '';
    setModel(hydratedModel);
    setBaseUrl(s.llm.baseUrl ?? '');
    setLlmTimeoutMs(s.llm.timeoutMs ?? 20000);
    setProviderOnlyInput(
      Array.isArray(s.llm.providerOnly)
        ? s.llm.providerOnly.join(', ')
        : s.llm.provider === 'openrouter' &&
            (!hydratedModel.trim() || hydratedModel.trim().startsWith('deepseek/'))
          ? DEFAULT_OPENROUTER_PROVIDER_ONLY.join(', ')
          : '',
    );
    setAllowFallbacks(s.llm.allowFallbacks ?? false);
    setReasoningEnabled(s.llm.reasoningEnabled ?? true);
    setApiKeyInput('');
    setClearApiKey(false);
    setWatchdogEnabled(s.watchdogEnabled);
    setWatchdogInterval(s.watchdogIntervalSeconds);
    setAllowLocalhost(s.allowLocalhost);
    setDefaultTimeoutMs(s.defaultTimeoutMs);
    setMaxRetries(s.maxRetries);
    setRespectRobots(Boolean(s.respectRobots));
    setAnswerInAiApp(Boolean(s.answerInAiApp));
    setWebhookEnabled(Boolean(s.webhook?.enabled));
    setWebhookUrl(s.webhook?.url ?? '');
    setWebhookSecretInput('');
    setClearWebhookSecret(false);
    setNotifyOnHeal(s.webhook?.notifyOnHeal ?? true);
    setNotifyOnFailure(s.webhook?.notifyOnFailure ?? true);
    setNotifyOnAuthExpired(s.webhook?.notifyOnAuthExpired ?? true);
  };

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [s, w, r] = await Promise.all([
        api.getSettings(),
        api.getWatchdogStatus().catch(() => null),
        api.getRuntimeStatus(),
      ]);
      hydrate(s);
      setWatchdog(w);
      setRuntime(r);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load settings');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleProviderChange = (next: LlmProviderName) => {
    const prev = provider;
    setProvider(next);
    setLlmEnabled(next !== 'none');
    if (
      !model.trim() ||
      Object.values(PROVIDER_DEFAULTS).some((d) => d.model === model) ||
      (next === 'openrouter' && model === 'google/gemini-2.5-flash')
    ) {
      setModel(PROVIDER_DEFAULTS[next].model);
    }
    setBaseUrl(PROVIDER_DEFAULTS[next].baseUrl);
    setApiKeyInput('');
    setClearApiKey(false);
    if (next === 'openrouter' && prev !== 'openrouter') {
      setProviderOnlyInput(DEFAULT_OPENROUTER_PROVIDER_ONLY.join(', '));
      setAllowFallbacks(false);
      setReasoningEnabled(true);
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const llmPatch: {
        provider: LlmProviderName;
        enabled: boolean;
        model?: string;
        baseUrl: string;
        timeoutMs: number;
        apiKey?: string;
        reasoningEnabled?: boolean;
        providerOnly?: string[];
        allowFallbacks?: boolean;
      } = {
        provider,
        enabled: provider === 'none' ? false : llmEnabled,
        model: model.trim() || undefined,
        baseUrl: baseUrl.trim(),
        timeoutMs: Math.max(1000, Number(llmTimeoutMs) || 20000),
      };

      if (provider === 'openrouter') {
        llmPatch.providerOnly = parseProviderOnly(providerOnlyInput);
        llmPatch.allowFallbacks = allowFallbacks;
        llmPatch.reasoningEnabled = reasoningEnabled;
      } else if (settings?.llm) {
        if (settings.llm.providerOnly !== undefined) {
          llmPatch.providerOnly = settings.llm.providerOnly;
        }
        if (settings.llm.allowFallbacks !== undefined) {
          llmPatch.allowFallbacks = settings.llm.allowFallbacks;
        }
        if (settings.llm.reasoningEnabled !== undefined) {
          llmPatch.reasoningEnabled = settings.llm.reasoningEnabled;
        }
      }

      const trimmedKey = apiKeyInput.trim();
      if (clearApiKey) {
        llmPatch.apiKey = '';
      } else if (trimmedKey.length > 0 && !trimmedKey.includes('***')) {
        llmPatch.apiKey = trimmedKey;
      }

      const webhookPatch: Partial<WebhookConfig> = {
        enabled: webhookEnabled,
        url: webhookUrl.trim(),
        notifyOnHeal,
        notifyOnFailure,
        notifyOnAuthExpired,
      };
      const trimmedSecret = webhookSecretInput.trim();
      const maskedSecret = settings?.webhook?.secretMasked;
      const isSecretMask =
        trimmedSecret.includes('***') ||
        trimmedSecret.includes('•••') ||
        (Boolean(maskedSecret) && trimmedSecret === maskedSecret);
      if (clearWebhookSecret) {
        webhookPatch.secret = '';
      } else if (trimmedSecret.length > 0 && !isSecretMask) {
        webhookPatch.secret = trimmedSecret;
      }

      const updated = await api.updateSettings({
        llm: llmPatch,
        webhook: webhookPatch,
        watchdogEnabled,
        watchdogIntervalSeconds: Math.max(5, Number(watchdogInterval) || 60),
        allowLocalhost,
        defaultTimeoutMs: Math.max(1000, Number(defaultTimeoutMs) || 12000),
        maxRetries: Math.min(5, Math.max(0, Number(maxRetries) || 0)),
        respectRobots,
        answerInAiApp,
      });
      hydrate(updated);
      const w = await api.getWatchdogStatus().catch(() => null);
      if (w) setWatchdog(w);
      onToast('success', 'Settings saved');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save settings');
    } finally {
      setSaving(false);
    }
  };

  const handleRefreshRuntime = async () => {
    setCheckingRuntime(true);
    try {
      const r = await api.getRuntimeStatus();
      setRuntime(r);
    } finally {
      setCheckingRuntime(false);
    }
  };

  const handleRunWatchdog = async () => {
    setRunningWatchdog(true);
    setError(null);
    try {
      const res = await api.runWatchdogNow();
      const w = res.status ?? (await api.getWatchdogStatus().catch(() => null));
      if (w) setWatchdog(w);
      onSitesChanged();
      const count = res.results?.length ?? w?.lastSummary?.checkedCount ?? 0;
      onToast('success', 'Watchdog cycle complete', `Checked ${count} registered site(s).`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Watchdog run failed');
    } finally {
      setRunningWatchdog(false);
    }
  };

  const handleTestWebhook = async () => {
    setTestingWebhook(true);
    setWebhookTestResult(null);
    try {
      const res = await api.testWebhook();
      setWebhookTestResult(res);
      if (res.ok) {
        onToast(
          'success',
          'Webhook ping succeeded',
          res.statusCode ? `Received HTTP ${res.statusCode}` : 'Endpoint accepted test payload.',
        );
      } else {
        onToast('error', 'Webhook ping failed', res.error ?? 'Target endpoint rejected request.');
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Webhook test failed';
      setWebhookTestResult({ ok: false, error: msg });
      onToast('error', 'Webhook ping failed', msg);
    } finally {
      setTestingWebhook(false);
    }
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center py-20 text-xs text-[#707781]">
        <Loader2 className="mr-2 h-4 w-4 animate-spin" /> Loading settings…
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <SectionHeader title="Settings" />

      {error && <ErrorBanner message={error} onDismiss={() => setError(null)} />}

      <div className="grid grid-cols-1 gap-6 xl:grid-cols-12">
        <div className="min-w-0 space-y-5 xl:col-span-8">
          <form onSubmit={handleSave} className="space-y-5">
            <div className="rounded-md border border-[#E4E7EC] bg-[#FFFFFF] p-5">
              <div className="mb-4 flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Sparkles className="h-4 w-4 text-[#386BE5]" />
                  <h2 className="text-sm font-semibold text-[#1C1D1F]">Tier-3 LLM Repair Provider</h2>
                </div>
                <label className="flex cursor-pointer items-center gap-2 text-xs text-[#505967]">
                  <input
                    type="checkbox"
                    disabled={provider === 'none'}
                    checked={provider !== 'none' && llmEnabled}
                    onChange={(e) => setLlmEnabled(e.target.checked)}
                    className="h-3.5 w-3.5 rounded border-[#CAD0D9] bg-[#FAFAFB] accent-[#1F2125]"
                  />
                  Enabled
                </label>
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-xs font-medium text-[#707781]">Provider</label>
                  <select
                    value={provider}
                    onChange={(e) => handleProviderChange(e.target.value as LlmProviderName)}
                    className="w-full rounded-md border border-[#CAD0D9] bg-[#FAFAFB] px-3 py-2 text-xs text-[#1C1D1F] focus:border-[#386BE5] focus:outline-none"
                  >
                    <option value="none">None (Tiers 1 & 2 deterministic only)</option>
                    <option value="gemini">Google Gemini</option>
                    <option value="openai">OpenAI</option>
                    <option value="anthropic">Anthropic</option>
                    <option value="openrouter">OpenRouter</option>
                    <option value="ollama">Ollama (Local)</option>
                  </select>
                </div>
                <div>
                  <label className="mb-1 block text-xs font-medium text-[#707781]">Model</label>
                  <input
                    type="text"
                    disabled={provider === 'none'}
                    value={model}
                    onChange={(e) => setModel(e.target.value)}
                    placeholder={PROVIDER_DEFAULTS[provider].model || 'model name'}
                    className="w-full rounded-md border border-[#CAD0D9] bg-[#FAFAFB] px-3 py-2 font-mono text-xs text-[#1C1D1F] disabled:opacity-40 focus:border-[#386BE5] focus:outline-none"
                  />
                </div>
              </div>

              {provider !== 'none' && (
                <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div>
                    <label className="mb-1 flex flex-wrap items-center gap-1.5 text-xs font-medium text-[#707781]">
                      <span className="inline-flex items-center gap-1">
                        <KeyRound className="h-3 w-3" /> API Key
                      </span>
                      {settings?.llm.apiKeyFromEnv && !clearApiKey ? (
                        <span className="ml-auto rounded border border-emerald-500/30 bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[10px] text-emerald-700">
                          Using env key
                          {PROVIDER_DEFAULTS[provider].envVar
                            ? ` (${PROVIDER_DEFAULTS[provider].envVar})`
                            : ''}
                        </span>
                      ) : settings?.llm.hasApiKey && !clearApiKey ? (
                        <span className="ml-auto flex items-center gap-1.5">
                          <span className="rounded border border-sky-500/25 bg-sky-500/10 px-1.5 py-0.5 font-mono text-[10px] text-sky-700">
                            Encrypted locally
                          </span>
                          <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[10px] text-emerald-700">
                            Configured
                          </span>
                        </span>
                      ) : null}
                    </label>
                    <div className="flex gap-1.5">
                      <input
                        type="password"
                        value={apiKeyInput}
                        onChange={(e) => {
                          setApiKeyInput(e.target.value);
                          if (clearApiKey) setClearApiKey(false);
                        }}
                        autoComplete="new-password"
                        placeholder={
                          clearApiKey
                            ? 'Key will be cleared on save'
                            : settings?.llm.hasApiKey
                              ? settings.llm.apiKeyMasked ?? 'Configured (leave blank to keep)'
                              : PROVIDER_DEFAULTS[provider].needsKey
                                ? 'Enter API key…'
                                : 'Optional for Ollama'
                        }
                        className="min-w-0 flex-1 rounded-md border border-[#CAD0D9] bg-[#FAFAFB] px-3 py-2 font-mono text-xs text-[#1C1D1F] placeholder:text-[#949BA5] focus:border-[#386BE5] focus:outline-none"
                      />
                      {settings?.llm.hasApiKey && !settings.llm.apiKeyFromEnv && !clearApiKey && (
                        <button
                          type="button"
                          onClick={() => {
                            setClearApiKey(true);
                            setApiKeyInput('');
                          }}
                          title="Clear saved API key"
                          className="rounded-md border border-[#CAD0D9] bg-[#FFFFFF] px-2.5 text-[#707781] hover:border-rose-500/40 hover:text-rose-300"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                    <p className="mt-1 text-[10px] text-[#707781]">
                      Leave blank to keep stored key.
                    </p>
                  </div>

                  <div>
                    <label className="mb-1 block text-xs font-medium text-[#707781]">
                      Base URL <span className="text-[#707781]">(Ollama / custom)</span>
                    </label>
                    <input
                      type="text"
                      value={baseUrl}
                      onChange={(e) => setBaseUrl(e.target.value)}
                      placeholder={
                        provider === 'openrouter'
                          ? 'https://openrouter.ai/api/v1'
                          : provider === 'ollama'
                            ? 'http://127.0.0.1:11434'
                            : 'Default provider endpoint'
                      }
                      className="w-full rounded-md border border-[#CAD0D9] bg-[#FAFAFB] px-3 py-2 font-mono text-xs text-[#1C1D1F] placeholder:text-[#949BA5] focus:border-[#386BE5] focus:outline-none"
                    />
                  </div>
                </div>
              )}

              {provider === 'openrouter' && (
                <div className="mt-4 space-y-4 rounded-lg border border-[#E4E7EC] bg-[#FAFAFB] p-3.5">
                  <div className="min-w-0">
                    <span className="mb-1.5 block text-xs font-medium text-[#707781]">
                      Quick-pick Presets (convenience defaults)
                    </span>
                    <div className="flex flex-wrap gap-2">
                      {OPENROUTER_MODEL_PRESETS.map((preset) => {
                        const active = model.trim() === preset.model;
                        return (
                          <button
                            key={preset.model}
                            type="button"
                            onClick={() => {
                              setModel(preset.model);
                              setBaseUrl(PROVIDER_DEFAULTS.openrouter.baseUrl);
                              setApiKeyInput('');
                              setClearApiKey(false);
                              setProviderOnlyInput(preset.providerOnly.join(', '));
                              setAllowFallbacks(preset.allowFallbacks);
                            }}
                            className={cn(
                              'max-w-full rounded-full border px-2.5 py-1 text-left font-mono text-[11px] leading-tight transition [overflow-wrap:anywhere]',
                              active
                                ? 'border-[#386BE5]/45 bg-[#EDF2FF] text-[#2458B3]'
                                : 'border-[#CAD0D9] bg-[#FAFAFB] text-[#505967] hover:border-[#386BE5]/40 hover:text-[#1C1D1F]',
                            )}
                          >
                            {preset.model}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="min-w-0">
                    <label className="mb-1 block text-xs font-medium text-[#707781]">
                      Provider Routing (only)
                    </label>
                    <input
                      type="text"
                      value={providerOnlyInput}
                      onChange={(e) => setProviderOnlyInput(e.target.value)}
                      placeholder="together/spot (DeepSeek only)"
                      className="w-full rounded-md border border-[#CAD0D9] bg-[#FAFAFB] px-3 py-2 font-mono text-xs text-[#1C1D1F] placeholder:text-[#949BA5] focus:border-[#386BE5] focus:outline-none"
                    />
                    <p className="mt-1 text-[10px] text-[#707781]">
                      Comma-separated provider slugs (e.g. <span className="font-mono">together/spot</span>).
                    </p>
                  </div>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <label className="flex min-w-0 cursor-pointer items-center gap-2.5 rounded border border-[#E4E7EC] bg-[#FFFFFF] px-3 py-2.5">
                      <input
                        type="checkbox"
                        checked={allowFallbacks}
                        onChange={(e) => setAllowFallbacks(e.target.checked)}
                        className="h-3.5 w-3.5 shrink-0 rounded border-[#CAD0D9] bg-[#FFFFFF] accent-[#1F2125]"
                      />
                      <span className="text-xs font-medium text-[#1C1D1F]">Allow Fallbacks</span>
                    </label>

                    <label className="flex min-w-0 cursor-pointer items-center gap-2.5 rounded border border-[#E4E7EC] bg-[#FFFFFF] px-3 py-2.5">
                      <input
                        type="checkbox"
                        checked={reasoningEnabled}
                        onChange={(e) => setReasoningEnabled(e.target.checked)}
                        className="h-3.5 w-3.5 shrink-0 rounded border-[#CAD0D9] bg-[#FFFFFF] accent-[#1F2125]"
                      />
                      <span className="text-xs font-medium text-[#1C1D1F]">
                        Reasoning Mode (preserve reasoning_details)
                      </span>
                    </label>
                  </div>
                </div>
              )}
            </div>

            <div className="rounded-md border border-[#E4E7EC] bg-[#FFFFFF] p-5">
              <div className="mb-4 flex items-center gap-2">
                <Settings className="h-4 w-4 text-emerald-600" />
                <h2 className="text-sm font-semibold text-[#1C1D1F]">Watchdog & Fetching</h2>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="flex cursor-pointer items-center gap-2.5 rounded border border-[#E4E7EC] bg-[#FAFAFB] px-3 py-2.5">
                  <input
                    type="checkbox"
                    checked={watchdogEnabled}
                    onChange={(e) => setWatchdogEnabled(e.target.checked)}
                    className="h-3.5 w-3.5 rounded border-[#CAD0D9] bg-[#FFFFFF] accent-[#1F2125]"
                  />
                  <span className="text-xs font-medium text-[#1C1D1F]">
                    Enable Auto-Check Watchdog
                  </span>
                </label>

                <label className="flex cursor-pointer items-center gap-2.5 rounded border border-[#E4E7EC] bg-[#FAFAFB] px-3 py-2.5">
                  <input
                    type="checkbox"
                    checked={allowLocalhost}
                    onChange={(e) => setAllowLocalhost(e.target.checked)}
                    className="h-3.5 w-3.5 rounded border-[#CAD0D9] bg-[#FFFFFF] accent-[#1F2125]"
                  />
                  <span className="text-xs font-medium text-[#1C1D1F]">
                    Allow Localhost Targets
                  </span>
                </label>

                <label className="flex cursor-pointer items-center gap-2.5 rounded border border-[#E4E7EC] bg-[#FAFAFB] px-3 py-2.5">
                  <input
                    type="checkbox"
                    checked={respectRobots}
                    onChange={(e) => setRespectRobots(e.target.checked)}
                    className="h-3.5 w-3.5 shrink-0 rounded border-[#CAD0D9] bg-[#FFFFFF] accent-[#1F2125]"
                  />
                  <span className="text-xs font-medium text-[#1C1D1F]">
                    Respect robots.txt
                    <span className="mt-0.5 block text-[10px] font-normal text-[#707781]">
                      Agents stay off pages a site asks robots to avoid, and its sitemaps and API specs there are not
                      read. Health checks and pages you open yourself are not affected. If the file is too long to read
                      fully (over 1,000 rules or 500 KB), agents stay off the whole site.
                    </span>
                  </span>
                </label>

                <label className="flex cursor-pointer items-center gap-2.5 rounded border border-[#E4E7EC] bg-[#FAFAFB] px-3 py-2.5">
                  <input
                    type="checkbox"
                    checked={answerInAiApp}
                    onChange={(e) => setAnswerInAiApp(e.target.checked)}
                    className="h-3.5 w-3.5 shrink-0 rounded border-[#CAD0D9] bg-[#FFFFFF] accent-[#1F2125]"
                  />
                  <span className="text-xs font-medium text-[#1C1D1F]">
                    Also let me answer in my AI app
                    <span className="mt-0.5 block text-[10px] font-normal text-[#707781]">
                      Works with apps that support questions and run web2mcp locally. No picture is shown there, and
                      web2mcp cannot tell whether you or the app answered.
                    </span>
                  </span>
                </label>
              </div>

              <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
                <div>
                  <label className="mb-1 block text-xs font-medium text-[#707781]">
                    Watchdog Interval (s)
                  </label>
                  <input
                    type="number"
                    min={5}
                    max={86400}
                    value={watchdogInterval}
                    onChange={(e) => setWatchdogInterval(Number(e.target.value))}
                    className="w-full rounded-md border border-[#CAD0D9] bg-[#FAFAFB] px-3 py-2 font-mono text-xs text-[#1C1D1F]"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-medium text-[#707781]">
                    Fetch Timeout (ms)
                  </label>
                  <input
                    type="number"
                    min={1000}
                    max={120000}
                    step={500}
                    value={defaultTimeoutMs}
                    onChange={(e) => setDefaultTimeoutMs(Number(e.target.value))}
                    className="w-full rounded-md border border-[#CAD0D9] bg-[#FAFAFB] px-3 py-2 font-mono text-xs text-[#1C1D1F]"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-medium text-[#707781]">Max Retries</label>
                  <input
                    type="number"
                    min={0}
                    max={5}
                    value={maxRetries}
                    onChange={(e) => setMaxRetries(Number(e.target.value))}
                    className="w-full rounded-md border border-[#CAD0D9] bg-[#FAFAFB] px-3 py-2 font-mono text-xs text-[#1C1D1F]"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-medium text-[#707781]">
                    LLM Timeout (ms)
                  </label>
                  <input
                    type="number"
                    min={1000}
                    max={120000}
                    step={1000}
                    value={llmTimeoutMs}
                    onChange={(e) => setLlmTimeoutMs(Number(e.target.value))}
                    className="w-full rounded-md border border-[#CAD0D9] bg-[#FAFAFB] px-3 py-2 font-mono text-xs text-[#1C1D1F]"
                  />
                </div>
              </div>
            </div>

            <div className="min-w-0 rounded-md border border-[#E4E7EC] bg-[#FFFFFF] p-5">
              <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Bell className="h-4 w-4 text-amber-700" />
                  <h2 className="text-sm font-semibold text-[#1C1D1F]">Drift Alert Webhooks</h2>
                </div>
                <label className="flex cursor-pointer items-center gap-2 text-xs text-[#505967]">
                  <input
                    type="checkbox"
                    checked={webhookEnabled}
                    onChange={(e) => setWebhookEnabled(e.target.checked)}
                    className="h-3.5 w-3.5 rounded border-zinc-300/90 bg-[#FAFAFB] text-amber-500"
                  />
                  Enabled
                </label>
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div className="min-w-0">
                  <label className="mb-1 block text-xs font-medium text-[#707781]">
                    Webhook URL
                  </label>
                  <input
                    type="text"
                    value={webhookUrl}
                    onChange={(e) => {
                      setWebhookUrl(e.target.value);
                      if (webhookTestResult) setWebhookTestResult(null);
                    }}
                    placeholder="https://hooks.example.com/web2mcp"
                    className="w-full rounded-md border border-[#CAD0D9] bg-[#FAFAFB] px-3 py-2 font-mono text-xs text-[#1C1D1F] placeholder:text-[#949BA5] focus:border-amber-500 focus:outline-none"
                  />
                </div>

                <div className="min-w-0">
                  <label className="mb-1 flex flex-wrap items-center gap-1.5 text-xs font-medium text-[#707781]">
                    <span className="inline-flex items-center gap-1">
                      <KeyRound className="h-3 w-3" /> Signing Secret
                    </span>
                    {settings?.webhook?.hasSecret && !clearWebhookSecret && (
                      <span className="ml-auto rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[10px] text-emerald-700">
                        Configured
                      </span>
                    )}
                  </label>
                  <div className="flex gap-1.5">
                    <input
                      type="password"
                      value={webhookSecretInput}
                      onChange={(e) => {
                        setWebhookSecretInput(e.target.value);
                        if (clearWebhookSecret) setClearWebhookSecret(false);
                      }}
                      autoComplete="new-password"
                      placeholder={
                        clearWebhookSecret
                          ? 'Secret will be cleared on save'
                          : settings?.webhook?.hasSecret
                            ? settings.webhook.secretMasked ?? 'Configured (leave blank to keep)'
                            : 'Optional HMAC secret…'
                      }
                      className="min-w-0 flex-1 rounded-md border border-[#CAD0D9] bg-[#FAFAFB] px-3 py-2 font-mono text-xs text-[#1C1D1F] placeholder:text-[#949BA5] focus:border-amber-500 focus:outline-none"
                    />
                    {settings?.webhook?.hasSecret && !clearWebhookSecret && (
                      <button
                        type="button"
                        onClick={() => {
                          setClearWebhookSecret(true);
                          setWebhookSecretInput('');
                        }}
                        title="Clear saved webhook secret"
                        className="rounded-md border border-[#CAD0D9] bg-[#FFFFFF] px-2.5 text-[#707781] hover:border-rose-500/40 hover:text-rose-300"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                  <p className="mt-1 text-[10px] text-[#707781]">
                    Leave blank to preserve the stored secret. Masked values are never resent.
                  </p>
                </div>
              </div>

              <div className="mt-4 grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                <label className="flex min-w-0 cursor-pointer items-start gap-2 rounded border border-[#E4E7EC] bg-[#FAFAFB] p-3">
                  <input
                    type="checkbox"
                    checked={notifyOnHeal}
                    onChange={(e) => setNotifyOnHeal(e.target.checked)}
                    className="mt-0.5 h-3.5 w-3.5 shrink-0 rounded border-zinc-300/90 bg-[#FFFFFF] text-amber-500"
                  />
                  <span className="min-w-0">
                    <span className="block text-xs font-medium text-[#1C1D1F]">On Auto-Heal</span>
                    <span className="block text-[10px] text-[#707781]">
                      Notify when selectors repair.
                    </span>
                  </span>
                </label>

                <label className="flex min-w-0 cursor-pointer items-start gap-2 rounded border border-[#E4E7EC] bg-[#FAFAFB] p-3">
                  <input
                    type="checkbox"
                    checked={notifyOnFailure}
                    onChange={(e) => setNotifyOnFailure(e.target.checked)}
                    className="mt-0.5 h-3.5 w-3.5 shrink-0 rounded border-zinc-300/90 bg-[#FFFFFF] text-amber-500"
                  />
                  <span className="min-w-0">
                    <span className="block text-xs font-medium text-[#1C1D1F]">On Failure</span>
                    <span className="block text-[10px] text-[#707781]">
                      Notify on unhealed drift.
                    </span>
                  </span>
                </label>

                <label className="flex min-w-0 cursor-pointer items-start gap-2 rounded border border-[#E4E7EC] bg-[#FAFAFB] p-3">
                  <input
                    type="checkbox"
                    checked={notifyOnAuthExpired}
                    onChange={(e) => setNotifyOnAuthExpired(e.target.checked)}
                    className="mt-0.5 h-3.5 w-3.5 shrink-0 rounded border-zinc-300/90 bg-[#FFFFFF] text-amber-500"
                  />
                  <span className="min-w-0">
                    <span className="block text-xs font-medium text-[#1C1D1F]">On Auth Expired</span>
                    <span className="block text-[10px] text-[#707781]">
                      Notify when sessions expire.
                    </span>
                  </span>
                </label>
              </div>

              <div className="mt-4 flex flex-col gap-3 border-t border-[#E4E7EC] pt-4 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0 flex-1 text-[11px] text-[#707781]">
                  Save settings first if you changed the URL or secret, then send a test ping.
                </div>
                <button
                  type="button"
                  disabled={testingWebhook}
                  onClick={() => void handleTestWebhook()}
                  className="inline-flex w-full shrink-0 items-center justify-center gap-1.5 rounded-lg border border-amber-500/35 bg-amber-500/10 px-3.5 py-2 text-xs font-semibold text-amber-900 transition hover:bg-amber-500/20 disabled:opacity-50 sm:w-auto"
                >
                  {testingWebhook ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Send className="h-3.5 w-3.5" />
                  )}
                  {testingWebhook ? 'Sending Ping…' : 'Send Test Ping'}
                </button>
              </div>

              {webhookTestResult && (
                <div
                  role="status"
                  className={cn(
                    'mt-3 flex items-start gap-2 rounded-lg border px-3 py-2 text-xs',
                    webhookTestResult.ok
                      ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-800'
                      : 'border-rose-500/30 bg-rose-500/10 text-rose-800',
                  )}
                >
                  {webhookTestResult.ok ? (
                    <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-600" />
                  ) : (
                    <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-600" />
                  )}
                  <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                    <span className="font-semibold">
                      {webhookTestResult.ok ? 'Test ping delivered' : 'Test ping failed'}
                    </span>
                    {webhookTestResult.statusCode !== undefined && (
                      <span className="ml-1.5 font-mono text-[11px]">
                        HTTP {webhookTestResult.statusCode}
                      </span>
                    )}
                    {webhookTestResult.durationMs !== undefined && (
                      <span className="ml-1.5 font-mono text-[11px] opacity-80">
                        {formatDuration(webhookTestResult.durationMs)}
                      </span>
                    )}
                    {webhookTestResult.error && (
                      <div className="mt-0.5 text-[11px] opacity-90">{webhookTestResult.error}</div>
                    )}
                  </div>
                </div>
              )}
            </div>

            <div className="flex justify-end">
              <button
                type="submit"
                disabled={saving}
                className="inline-flex items-center gap-2 rounded-lg bg-[#1F2125] px-5 py-2.5 text-xs font-semibold text-white hover:bg-[#111315] disabled:opacity-50"
              >
                {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
                Save Settings
              </button>
            </div>
          </form>
          <ProxySettings onToast={onToast} />
        </div>

        <div className="min-w-0 space-y-5 xl:col-span-4">
          <div className="rounded-md border border-[#E4E7EC] bg-[#FFFFFF] p-5">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <ShieldCheck className="h-4 w-4 text-emerald-600" />
                <h2 className="text-sm font-semibold text-[#1C1D1F]">Security & Access</h2>
              </div>
              <button
                type="button"
                onClick={() => void handleRefreshRuntime()}
                disabled={checkingRuntime}
                title="Refresh security status"
                className="rounded p-1 text-[#707781] transition hover:bg-[#FAFAFB] hover:text-[#1C1D1F] disabled:opacity-50"
              >
                <RefreshCw className={cn('h-3.5 w-3.5', checkingRuntime && 'animate-spin')} />
              </button>
            </div>

            <dl className="space-y-2.5 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-200/75 pb-2">
                <dt className="shrink-0 text-[#707781]">CORS Policy</dt>
                <dd
                  className={cn(
                    'rounded border px-2 py-0.5 font-mono text-[10px] font-medium',
                    runtime?.security?.corsPolicy === 'custom'
                      ? 'border-sky-500/30 bg-sky-500/10 text-sky-700'
                      : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700',
                  )}
                >
                  {runtime?.security?.corsPolicy === 'custom' ? 'Custom' : 'Localhost Only'}
                </dd>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-200/75 pb-2">
                <dt className="shrink-0 text-[#707781]">Host Guard</dt>
                <dd
                  className={cn(
                    'rounded border px-2 py-0.5 font-mono text-[10px] font-medium',
                    runtime?.security?.hostGuardEnabled === false
                      ? 'border-amber-500/30 bg-amber-500/10 text-amber-800'
                      : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700',
                  )}
                >
                  {runtime?.security?.hostGuardEnabled === false ? 'Off' : 'Enabled'}
                </dd>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <dt className="shrink-0 text-[#707781]">Auth Mode</dt>
                <dd
                  className={cn(
                    'rounded border px-2 py-0.5 font-mono text-[10px] font-medium',
                    runtime?.security?.authRequired
                      ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700'
                      : 'border-[#CAD0D9] bg-[#FFFFFF] text-[#505967]',
                  )}
                >
                  {runtime?.security?.authRequired ? 'Bearer Token Active' : 'Open on Loopback'}
                </dd>
              </div>
            </dl>

            {!runtime?.security?.authRequired && (
              <p className="mt-3 rounded border border-amber-500/25 bg-amber-500/5 px-2.5 py-2 text-[11px] leading-relaxed text-amber-900">
                Set <span className="font-mono font-medium">WEB2MCP_API_TOKEN</span> before exposing this server beyond localhost.
              </p>
            )}

            {authTokenPresent && onTokenCleared && (
              <button
                type="button"
                onClick={() => {
                  onTokenCleared();
                  onToast('info', 'Token cleared', 'Removed API token from sessionStorage.');
                }}
                className="mt-4 flex w-full items-center justify-center gap-1.5 rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs font-medium text-amber-900 transition hover:bg-amber-500/20"
              >
                <Lock className="h-3.5 w-3.5" />
                Lock / Clear Token
              </button>
            )}
          </div>

          <div className="rounded-md border border-[#E4E7EC] bg-[#FFFFFF] p-5">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Cpu className="h-4 w-4 text-emerald-600" />
                <h2 className="text-sm font-semibold text-[#1C1D1F]">Headless Browser Engine</h2>
              </div>
              <button
                type="button"
                onClick={() => void handleRefreshRuntime()}
                disabled={checkingRuntime}
                title="Refresh headless browser status"
                className="rounded p-1 text-[#707781] transition hover:bg-[#FAFAFB] hover:text-[#1C1D1F] disabled:opacity-50"
              >
                <RefreshCw className={cn('h-3.5 w-3.5', checkingRuntime && 'animate-spin')} />
              </button>
            </div>

            <div
              className={cn(
                'mb-3 inline-flex max-w-full flex-wrap items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-semibold',
                runtime?.ready
                  ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700'
                  : 'border-amber-500/30 bg-amber-500/10 text-amber-800',
              )}
            >
              <span
                className={cn(
                  'h-1.5 w-1.5 shrink-0 rounded-full',
                  runtime?.ready ? 'bg-emerald-400' : 'bg-amber-400',
                )}
              />
              <span>
                {runtime?.ready
                  ? `Playwright + ${runtime.browserName || 'Chromium'} Ready`
                  : 'Static HTTP Only'}
              </span>
            </div>

            <dl className="space-y-2 text-xs">
              <div className="flex items-center justify-between gap-3 border-b border-zinc-200/75 pb-2">
                <dt className="shrink-0 text-[#707781]">playwright-core</dt>
                <dd className="min-w-0 truncate text-right font-mono text-[#1C1D1F]">
                  {runtime?.playwrightAvailable
                    ? runtime.playwrightVersion
                      ? `v${runtime.playwrightVersion}`
                      : 'installed'
                    : 'missing'}
                </dd>
              </div>
              <div className="flex items-center justify-between gap-3 border-b border-zinc-200/75 pb-2">
                <dt className="shrink-0 text-[#707781]">Browser</dt>
                <dd className="min-w-0 truncate text-right font-mono text-[#1C1D1F]">
                  {runtime?.browserAvailable ? runtime.browserName || 'Chromium' : 'not found'}
                </dd>
              </div>
              {runtime?.browserPath && (
                <div className="space-y-1 pt-0.5">
                  <dt className="text-[#707781]">Binary Path</dt>
                  <dd className="break-all rounded bg-[#FAFAFB] px-2 py-1 font-mono text-[10px] text-[#505967]">
                    {runtime.browserPath}
                  </dd>
                </div>
              )}
            </dl>

            {!runtime?.ready && (
              <p className="mt-3 text-[11px] leading-relaxed text-[#707781]">
                Install <span className="font-mono text-[#1C1D1F]">playwright-core</span> and a
                Chromium browser (Edge or Chrome), or set{' '}
                <span className="font-mono text-[#1C1D1F]">WEB2MCP_BROWSER_PATH</span> to enable JS
                SPA rendering and XHR API capture.
              </p>
            )}
          </div>

          <div className="rounded-md border border-[#E4E7EC] bg-[#FFFFFF] p-5">
            <div className="mb-4 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Activity className="h-4 w-4 text-sky-600" />
                <h2 className="text-sm font-semibold text-[#1C1D1F]">Watchdog Status</h2>
              </div>
              <span
                className={cn(
                  'rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase',
                  watchdog?.running
                    ? 'border-sky-500/30 bg-sky-500/10 text-sky-700'
                    : watchdog?.enabled
                      ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700'
                      : 'border-[#CAD0D9] bg-[#FFFFFF] text-[#707781]',
                )}
              >
                {watchdog?.running ? 'running' : watchdog?.enabled ? 'active' : 'paused'}
              </span>
            </div>

            <dl className="space-y-2.5 text-xs">
              <div className="flex items-center justify-between gap-3 border-b border-zinc-200/75 pb-2">
                <dt className="shrink-0 text-[#707781]">Interval</dt>
                <dd className="text-right font-mono text-[#1C1D1F]">{watchdog?.intervalSeconds ?? watchdogInterval}s</dd>
              </div>
              <div className="flex items-center justify-between gap-3 border-b border-zinc-200/75 pb-2">
                <dt className="shrink-0 text-[#707781]">Last Run</dt>
                <dd className="text-right font-mono text-[#1C1D1F]">
                  {formatRelativeTime(watchdog?.lastRunAt)}
                </dd>
              </div>
              <div className="flex items-center justify-between gap-3 border-b border-zinc-200/75 pb-2">
                <dt className="shrink-0 text-[#707781]">Next Run</dt>
                <dd className="text-right font-mono text-[#1C1D1F]">
                  {watchdog?.nextRunAt ? new Date(watchdog.nextRunAt).toLocaleTimeString() : '—'}
                </dd>
              </div>
              {watchdog?.lastSummary && (
                <div className="flex items-center justify-between gap-3">
                  <dt className="shrink-0 text-[#707781]">Last Duration</dt>
                  <dd className="text-right font-mono text-[#1C1D1F]">
                    {formatDuration(watchdog.lastSummary.durationMs)}
                  </dd>
                </div>
              )}
            </dl>

            <button
              type="button"
              disabled={runningWatchdog}
              onClick={() => void handleRunWatchdog()}
              className="mt-5 flex w-full items-center justify-center gap-2 rounded-lg border border-sky-500/35 bg-sky-500/10 px-4 py-2 text-xs font-semibold text-sky-800 transition hover:bg-sky-500/20 disabled:opacity-50"
            >
              {runningWatchdog ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Play className="h-3.5 w-3.5" />
              )}
              {runningWatchdog ? 'Running Watchdog…' : 'Run Watchdog Now'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
