import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Code2,
  ExternalLink,
  FileJson,
  KeyRound,
  Loader2,
  Play,
  ShieldAlert,
  Sparkles,
  Table as TableIcon,
  Terminal,
  XCircle,
} from 'lucide-react';
import type { ExecutionResult, SiteBlueprint, ToolSpec } from '../../shared/types';
import {
  api,
  buildCurlSnippet,
  buildDefaultMcpConfigs,
  type McpConfigResponse,
} from '../api/client';
import {
  CanaryBadge,
  cn,
  CopyButton,
  EmptyState,
  ErrorBanner,
  formatDuration,
  SectionHeader,
  StatusBadge,
  TierBadge,
  ToolModeBadges,
} from './ui';

interface ToolPlaygroundProps {
  site: SiteBlueprint | null;
  onSiteUpdated: (site: SiteBlueprint) => void;
  onOpenDiscover: () => void;
  onJumpToHealLog?: () => void;
}

type ResultViewMode = 'table' | 'json';
type SnippetTab = 'curl' | 'claude' | 'cursor' | 'antigravity' | 'openapi';

function extractRows(data: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(data)) {
    return data.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object' && !Array.isArray(x)));
  }
  if (data && typeof data === 'object') {
    const rec = data as Record<string, unknown>;
    if (Array.isArray(rec.items)) {
      return rec.items.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object' && !Array.isArray(x)));
    }
    return [rec];
  }
  return [];
}

function renderCellValue(val: unknown): React.ReactNode {
  if (val === null || val === undefined) {
    return <span className="text-zinc-600">null</span>;
  }
  if (typeof val === 'boolean') {
    return (
      <span className={cn('font-mono text-[11px]', val ? 'text-emerald-400' : 'text-zinc-500')}>
        {String(val)}
      </span>
    );
  }
  if (typeof val === 'string' && /^data:image\//i.test(val)) {
    return (
      <div className="flex min-w-0 max-w-[180px] items-center gap-2" title={val.slice(0, 160)}>
        <img
          src={val}
          alt="Inline preview"
          className="h-7 w-10 shrink-0 rounded border border-zinc-800 bg-zinc-900 object-contain"
        />
        <span className="truncate font-mono text-[10px] text-zinc-400">inline image</span>
      </div>
    );
  }
  if (typeof val === 'string' && /^https?:\/\//i.test(val)) {
    return (
      <a
        href={val}
        target="_blank"
        rel="noreferrer"
        title={val}
        className="inline-flex max-w-[220px] items-center gap-1 whitespace-nowrap font-mono text-[11px] text-sky-400 hover:underline"
      >
        <span className="block truncate">{val}</span>
        <ExternalLink className="h-3 w-3 shrink-0" />
      </a>
    );
  }
  if (typeof val === 'number') {
    return <span className="whitespace-nowrap font-mono text-xs text-zinc-200">{String(val)}</span>;
  }
  if (typeof val === 'object') {
    return (
      <span className="block min-w-[160px] max-w-[240px] break-words font-mono text-[11px] text-zinc-400">
        {JSON.stringify(val).slice(0, 80)}
      </span>
    );
  }
  const str = String(val);
  if (str.length <= 28) {
    return <span className="whitespace-nowrap text-xs text-zinc-200">{str}</span>;
  }
  return (
    <span className="block min-w-[180px] max-w-[260px] break-words text-xs leading-relaxed text-zinc-200">
      {str.length > 110 ? `${str.slice(0, 110)}…` : str}
    </span>
  );
}

export const ToolPlayground: React.FC<ToolPlaygroundProps> = ({
  site,
  onSiteUpdated,
  onOpenDiscover,
  onJumpToHealLog,
}) => {
  const [selectedToolName, setSelectedToolName] = useState<string>('');
  const [paramValues, setParamValues] = useState<Record<string, string | boolean>>({});
  const [skipHealing, setSkipHealing] = useState(false);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<ExecutionResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<ResultViewMode>('table');
  const [snippetTab, setSnippetTab] = useState<SnippetTab>('curl');
  const [mcpConfig, setMcpConfig] = useState<McpConfigResponse | null>(null);
  const [openApiJson, setOpenApiJson] = useState<Record<string, unknown> | null>(null);
  const [loadingOpenApi, setLoadingOpenApi] = useState(false);

  const activeTool: ToolSpec | null = useMemo(() => {
    if (!site || site.tools.length === 0) return null;
    return site.tools.find((t) => t.name === selectedToolName) ?? site.tools[0];
  }, [site, selectedToolName]);

  useEffect(() => {
    if (!site) {
      setSelectedToolName('');
      setResult(null);
      setError(null);
      setMcpConfig(null);
      setOpenApiJson(null);
      return;
    }
    if (!site.tools.some((t) => t.name === selectedToolName)) {
      setSelectedToolName(site.tools[0]?.name ?? '');
    }
    setResult(null);
    setError(null);
    setOpenApiJson(null);
    void api.getMcpConfig(site.slug).then(setMcpConfig).catch(() => {
      setMcpConfig(buildDefaultMcpConfigs(site.slug, window.location.origin, site.url));
    });
  }, [site?.slug]);

  useEffect(() => {
    if (!activeTool) {
      setParamValues({});
      return;
    }
    const defaults: Record<string, string | boolean> = {};
    for (const p of activeTool.params) {
      if (p.type === 'boolean') {
        defaults[p.name] = Boolean(p.defaultValue ?? false);
      } else if (p.defaultValue !== undefined) {
        defaults[p.name] = String(p.defaultValue);
      } else {
        defaults[p.name] = '';
      }
    }
    setParamValues(defaults);
    setResult(null);
    setError(null);
  }, [activeTool?.id]);

  useEffect(() => {
    if (snippetTab === 'openapi' && site && !openApiJson && !loadingOpenApi) {
      setLoadingOpenApi(true);
      void api
        .getOpenApi(site.slug)
        .then(setOpenApiJson)
        .catch(() => setOpenApiJson({ error: 'OpenAPI endpoint unavailable' }))
        .finally(() => setLoadingOpenApi(false));
    }
  }, [snippetTab, site, openApiJson, loadingOpenApi]);

  const typedParams = useMemo(() => {
    const out: Record<string, unknown> = {};
    if (!activeTool) return out;
    for (const p of activeTool.params) {
      const raw = paramValues[p.name];
      if (p.type === 'boolean') {
        out[p.name] = Boolean(raw);
      } else if (p.type === 'number') {
        if (typeof raw === 'string' && raw.trim() !== '') {
          const num = Number(raw);
          if (!Number.isNaN(num)) out[p.name] = num;
        }
      } else if (typeof raw === 'string' && raw.trim() !== '') {
        out[p.name] = raw.trim();
      }
    }
    return out;
  }, [activeTool, paramValues]);

  const handleInvoke = async () => {
    if (!site || !activeTool) return;
    setRunning(true);
    setError(null);
    try {
      const res = await api.invokeTool(site.slug, activeTool.name, {
        params: typedParams,
        skipHealing,
      });
      setResult(res);
      try {
        const refreshed = await api.getSite(site.slug);
        onSiteUpdated(refreshed);
      } catch {
        void 0;
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Tool invocation failed');
    } finally {
      setRunning(false);
    }
  };

  const rows = useMemo(() => (result ? extractRows(result.data) : []), [result]);
  const columns = useMemo(() => {
    const keys = new Set<string>();
    if (activeTool) {
      for (const f of activeTool.fields) keys.add(f.name);
    }
    for (const r of rows.slice(0, 20)) {
      for (const k of Object.keys(r)) keys.add(k);
    }
    return Array.from(keys);
  }, [activeTool, rows]);

  if (!site) {
    return (
      <EmptyState
        icon={<Play className="h-5 w-5" />}
        title="No site selected"
        description="Discover a website or quick-launch the built-in Drift Lab to invoke live MCP tools, inspect extraction contracts, and copy client configs."
        action={
          <button
            type="button"
            onClick={onOpenDiscover}
            className="inline-flex items-center gap-1.5 rounded-md bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-emerald-500"
          >
            Discover Site
          </button>
        }
      />
    );
  }

  const effectiveMcp = mcpConfig ?? buildDefaultMcpConfigs(site.slug, window.location.origin, site.url);
  const instantCliCommand = effectiveMcp.instantCommand
    ? [effectiveMcp.instantCommand.command, ...effectiveMcp.instantCommand.args].join(' ')
    : `npx web2mcp mcp ${site.url}`;
  const openApiUrl = `${window.location.origin}/api/sites/${encodeURIComponent(site.slug)}/openapi.json`;

  const snippetContent = (() => {
    if (!activeTool) return '';
    switch (snippetTab) {
      case 'curl':
        return buildCurlSnippet(site.slug, activeTool, typedParams, skipHealing);
      case 'claude':
        return JSON.stringify(effectiveMcp.claudeDesktop, null, 2);
      case 'cursor':
        return JSON.stringify(effectiveMcp.cursor, null, 2);
      case 'antigravity':
        return JSON.stringify(effectiveMcp.antigravity, null, 2);
      case 'openapi':
        return openApiJson ? JSON.stringify(openApiJson, null, 2) : 'Loading OpenAPI 3.1 spec...';
    }
  })();

  return (
    <div className="space-y-6">
      <SectionHeader
        title={`${site.name} — Playground`}
        subtitle={`${site.url} · Blueprint v${site.version}`}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge status={site.status} />
            <CopyButton
              text={effectiveMcp.streamableHttpUrl}
              label={`MCP: /mcp/${site.slug}`}
              size="xs"
              className="font-mono text-[11px] text-zinc-300"
            />
          </div>
        }
      />

      {site.tools.length === 0 ? (
        <EmptyState
          icon={<Code2 className="h-5 w-5" />}
          title="No tools discovered yet"
          description="Add a custom tool in the Blueprint Inspector or re-discover this site."
        />
      ) : (
        <div className="grid grid-cols-1 gap-6 xl:grid-cols-12">
          <div className="min-w-0 space-y-4 xl:col-span-5">
            <div className="rounded-xl border border-zinc-800/90 bg-zinc-900/60 p-4">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <label
                  htmlFor="playground-tool-select"
                  className="text-xs font-semibold uppercase tracking-wider text-zinc-400"
                >
                  Select Tool ({site.tools.length})
                </label>
                {activeTool && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <ToolModeBadges tool={activeTool} />
                    <span className="rounded border border-zinc-700 bg-zinc-800 px-1.5 py-0.5 font-mono text-[10px] uppercase text-zinc-300">
                      {activeTool.kind} · {activeTool.method}
                    </span>
                  </div>
                )}
              </div>

              <select
                id="playground-tool-select"
                value={activeTool?.name ?? ''}
                onChange={(e) => setSelectedToolName(e.target.value)}
                className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 font-mono text-xs text-zinc-100 focus:border-emerald-500 focus:outline-none focus:ring-2 focus:ring-emerald-500/30"
              >
                {site.tools.map((t) => (
                  <option key={t.id} value={t.name}>
                    {t.name} ({t.fields.length} fields)
                  </option>
                ))}
              </select>

              {activeTool && (
                <>
                  <p className="mt-2.5 text-xs leading-relaxed text-zinc-400">
                    {activeTool.description}
                  </p>
                  <div className="mt-2 truncate rounded bg-zinc-950/80 px-2.5 py-1.5 font-mono text-[11px] text-zinc-500">
                    {activeTool.urlTemplate}
                  </div>
                </>
              )}
            </div>

            <div className="rounded-xl border border-zinc-800/90 bg-zinc-900/60 p-4">
              <div className="mb-3 text-xs font-semibold uppercase tracking-wider text-zinc-400">
                Input Parameters
              </div>

              {activeTool && activeTool.params.length === 0 ? (
                <p className="rounded-md border border-dashed border-zinc-800 px-3 py-2.5 text-xs text-zinc-500">
                  This tool requires no input parameters.
                </p>
              ) : (
                <div className="space-y-3">
                  {activeTool?.params.map((p) => (
                    <div key={p.name}>
                      <div className="mb-1 flex items-center justify-between">
                        <label
                          htmlFor={`param-${p.name}`}
                          className="font-mono text-xs font-medium text-zinc-200"
                        >
                          {p.name}
                          {p.required && <span className="ml-0.5 text-rose-400">*</span>}
                        </label>
                        <span className="font-mono text-[10px] text-zinc-500">
                          {p.type}
                          {p.in ? ` · ${p.in}` : ''}
                        </span>
                      </div>
                      {p.type === 'boolean' ? (
                        <label className="flex cursor-pointer items-center gap-2 rounded-md border border-zinc-800 bg-zinc-950 px-3 py-2 text-xs text-zinc-300">
                          <input
                            id={`param-${p.name}`}
                            type="checkbox"
                            checked={Boolean(paramValues[p.name])}
                            onChange={(e) =>
                              setParamValues((prev) => ({ ...prev, [p.name]: e.target.checked }))
                            }
                            className="h-3.5 w-3.5 rounded border-zinc-600 bg-zinc-900 text-emerald-500 focus:ring-emerald-500/40"
                          />
                          <span>{p.description || 'Enable option'}</span>
                        </label>
                      ) : (
                        <>
                          <input
                            id={`param-${p.name}`}
                            type={p.type === 'number' ? 'number' : 'text'}
                            min={p.name === 'maxPages' ? 1 : undefined}
                            max={p.name === 'maxPages' ? 5 : undefined}
                            step={p.name === 'maxPages' ? 1 : undefined}
                            value={String(paramValues[p.name] ?? '')}
                            onChange={(e) =>
                              setParamValues((prev) => ({ ...prev, [p.name]: e.target.value }))
                            }
                            placeholder={p.defaultValue !== undefined ? String(p.defaultValue) : p.description}
                            className="w-full rounded-md border border-zinc-700 bg-zinc-950 px-3 py-2 font-mono text-xs text-zinc-100 placeholder:text-zinc-600 focus:border-emerald-500 focus:outline-none focus:ring-2 focus:ring-emerald-500/30"
                          />
                          {p.description && (
                            <p className="mt-1 text-[10px] text-zinc-500">{p.description}</p>
                          )}
                        </>
                      )}
                    </div>
                  ))}
                </div>
              )}

              <div className="mt-4 space-y-3 border-t border-zinc-800 pt-4">
                <label className="flex cursor-pointer items-start justify-between gap-3 rounded-lg border border-zinc-800 bg-zinc-950/70 p-2.5">
                  <div>
                    <div className="flex items-center gap-1.5 text-xs font-medium text-zinc-200">
                      <ShieldAlert className="h-3.5 w-3.5 text-amber-400" />
                      Skip Self-Healing
                    </div>
                    <p className="mt-0.5 text-[10px] text-zinc-500">
                      Compare raw selector failure vs automatic Tier 1–3 repair.
                    </p>
                  </div>
                  <input
                    type="checkbox"
                    checked={skipHealing}
                    onChange={(e) => setSkipHealing(e.target.checked)}
                    className="mt-0.5 h-4 w-4 rounded border-zinc-600 bg-zinc-900 text-amber-500 focus:ring-amber-500/40"
                  />
                </label>

                <button
                  type="button"
                  onClick={() => void handleInvoke()}
                  disabled={running}
                  className={cn(
                    'flex w-full items-center justify-center gap-2 rounded-lg px-4 py-2.5 text-xs font-semibold text-white transition focus:outline-none focus:ring-2 disabled:opacity-60',
                    skipHealing
                      ? 'bg-amber-600 hover:bg-amber-500 focus:ring-amber-500/40'
                      : 'bg-emerald-600 hover:bg-emerald-500 focus:ring-emerald-500/40',
                  )}
                >
                  {running ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Play className="h-3.5 w-3.5" />
                  )}
                  {running ? 'Executing Tool…' : skipHealing ? 'Invoke (No Healing)' : 'Invoke Tool'}
                </button>
              </div>
            </div>

            <div className="rounded-xl border border-zinc-800/90 bg-zinc-900/60 p-4">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-zinc-400">
                  <Terminal className="h-3.5 w-3.5" />
                  Connect & Snippets
                </div>
                <a
                  href={openApiUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 text-[11px] font-medium text-sky-400 hover:underline"
                >
                  <FileJson className="h-3 w-3" /> OpenAPI JSON
                  <ExternalLink className="h-2.5 w-2.5" />
                </a>
              </div>

              <div className="mb-2.5 flex flex-wrap gap-1 rounded-lg bg-zinc-950 p-1">
                {(
                  [
                    ['curl', 'curl'],
                    ['claude', 'Claude'],
                    ['cursor', 'Cursor'],
                    ['antigravity', 'Antigravity'],
                    ['openapi', 'OpenAPI'],
                  ] as const
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setSnippetTab(id)}
                    className={cn(
                      'rounded-md px-2.5 py-1 text-[11px] font-medium transition',
                      snippetTab === id
                        ? 'bg-zinc-800 text-zinc-100'
                        : 'text-zinc-400 hover:text-zinc-200',
                    )}
                  >
                    {label}
                  </button>
                ))}
              </div>

              {(snippetTab === 'antigravity' || snippetTab === 'cursor' || snippetTab === 'claude') && (
                <div className="mb-2 space-y-1 text-[10px] text-zinc-400">
                  <div className="flex min-w-0 items-center justify-between gap-2 rounded bg-zinc-950 px-2 py-1 font-mono">
                    <span className="min-w-0 flex-1 truncate text-zinc-300">
                      HTTP: {effectiveMcp.streamableHttpUrl}
                    </span>
                    <CopyButton text={effectiveMcp.streamableHttpUrl} label="Copy URL" size="xs" className="shrink-0" />
                  </div>
                  <div className="flex min-w-0 items-center justify-between gap-2 rounded bg-zinc-950 px-2 py-1 font-mono">
                    <span className="min-w-0 flex-1 truncate text-zinc-300">
                      stdio: {effectiveMcp.stdioCommand}
                    </span>
                    <CopyButton text={effectiveMcp.stdioCommand} label="Copy CLI" size="xs" className="shrink-0" />
                  </div>
                  <div className="flex min-w-0 items-center justify-between gap-2 rounded bg-zinc-950 px-2 py-1 font-mono">
                    <span className="min-w-0 flex-1 truncate text-emerald-300">
                      Instant CLI: {instantCliCommand}
                    </span>
                    <CopyButton text={instantCliCommand} label="Copy CLI" size="xs" className="shrink-0" />
                  </div>
                </div>
              )}

              <div className="relative min-w-0">
                <div className="absolute right-2 top-2 z-10">
                  <CopyButton text={snippetContent} size="xs" />
                </div>
                <pre className="max-h-56 max-w-full overflow-auto rounded-lg border border-zinc-800 bg-zinc-950 p-3 pr-20 font-mono text-[11px] leading-relaxed text-zinc-300">
                  {loadingOpenApi && snippetTab === 'openapi' ? 'Loading OpenAPI 3.1 schema…' : snippetContent}
                </pre>
              </div>
            </div>
          </div>

          <div className="min-w-0 space-y-4 xl:col-span-7">
            {error && <ErrorBanner message={error} onDismiss={() => setError(null)} />}

            {!result && !running && (
              <div className="flex min-h-[380px] flex-col items-center justify-center rounded-xl border border-dashed border-zinc-800 bg-zinc-900/30 p-8 text-center">
                <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-xl border border-zinc-800 bg-zinc-900 text-zinc-500">
                  <Play className="h-5 w-5" />
                </div>
                <h3 className="text-sm font-semibold text-zinc-200">Ready to execute</h3>
                <p className="mt-1 max-w-sm text-xs text-zinc-500">
                  Click <span className="font-medium text-emerald-400">Invoke Tool</span> to fetch
                  live data, validate against the blueprint contract, and trigger self-healing if
                  DOM drift is detected.
                </p>
              </div>
            )}

            {running && (
              <div className="flex min-h-[320px] flex-col items-center justify-center rounded-xl border border-zinc-800 bg-zinc-900/50 p-8">
                <Loader2 className="mb-3 h-7 w-7 animate-spin text-emerald-400" />
                <div className="text-sm font-medium text-zinc-200">
                  Running <span className="font-mono text-emerald-300">{activeTool?.name}</span>…
                </div>
                <div className="mt-1 text-xs text-zinc-500">
                  {skipHealing
                    ? 'Direct extraction without self-healing.'
                    : 'Fetching page, validating contract, and healing if drifted.'}
                </div>
              </div>
            )}

            {result && !running && (
              <div className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-zinc-800 bg-zinc-900/70 px-4 py-3">
                  <div className="flex flex-wrap items-center gap-2.5">
                    {result.ok ? (
                      <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-0.5 text-xs font-medium text-emerald-300">
                        <CheckCircle2 className="h-3.5 w-3.5" /> Success
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1.5 rounded-full border border-rose-500/30 bg-rose-500/10 px-2.5 py-0.5 text-xs font-medium text-rose-300">
                        <XCircle className="h-3.5 w-3.5" /> Failed
                        {result.errorKind ? ` · ${result.errorKind}` : ''}
                      </span>
                    )}

                    <span className="font-mono text-xs text-zinc-300">
                      {result.itemCount} {result.itemCount === 1 ? 'item' : 'items'}
                    </span>
                    {activeTool && (
                      <ToolModeBadges
                        tool={{
                          sourceMode: result.sourceMode ?? activeTool.sourceMode,
                          method: activeTool.method,
                          isGraphql: activeTool.isGraphql,
                          kind: activeTool.kind,
                        }}
                      />
                    )}
                    {result.fallbackUsed && (
                      <span
                        title={
                          result.fallbackFromTool
                            ? `Fell back from ${result.fallbackFromTool}`
                            : 'Used hybrid fallback tool'
                        }
                        className="inline-flex items-center gap-1 rounded border border-amber-500/35 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[10px] font-medium text-amber-300"
                      >
                        <AlertTriangle className="h-2.5 w-2.5 shrink-0" />
                        Hybrid Fallback Used
                      </span>
                    )}
                    {result.healEvent?.canaryPassed !== undefined && (
                      <CanaryBadge passed={result.healEvent.canaryPassed} />
                    )}
                    {result.pagesFetched !== undefined && result.pagesFetched > 1 && (
                      <span className="rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[10px] font-medium text-emerald-300">
                        {result.pagesFetched} pages fetched
                      </span>
                    )}
                    {result.capturedApis && result.capturedApis.length > 0 && (
                      <span className="rounded border border-sky-500/30 bg-sky-500/10 px-1.5 py-0.5 font-mono text-[10px] font-medium text-sky-300">
                        {result.capturedApis.length} {result.capturedApis.length === 1 ? 'API' : 'APIs'}
                      </span>
                    )}
                    <span className="text-zinc-700">·</span>
                    <span className="font-mono text-xs text-zinc-400">
                      {formatDuration(result.durationMs)}
                    </span>
                    {result.statusCode !== undefined && (
                      <>
                        <span className="text-zinc-700">·</span>
                        <span className="font-mono text-xs text-zinc-400">
                          HTTP {result.statusCode}
                        </span>
                      </>
                    )}
                    <span className="rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-[10px] text-zinc-300">
                      v{result.blueprintVersion}
                    </span>
                  </div>

                  <div className="flex items-center gap-1 rounded-md bg-zinc-950 p-0.5">
                    <button
                      type="button"
                      onClick={() => setViewMode('table')}
                      className={cn(
                        'inline-flex items-center gap-1 rounded px-2 py-1 text-[11px] font-medium transition',
                        viewMode === 'table'
                          ? 'bg-zinc-800 text-zinc-100'
                          : 'text-zinc-400 hover:text-zinc-200',
                      )}
                    >
                      <TableIcon className="h-3 w-3" /> Table
                    </button>
                    <button
                      type="button"
                      onClick={() => setViewMode('json')}
                      className={cn(
                        'inline-flex items-center gap-1 rounded px-2 py-1 text-[11px] font-medium transition',
                        viewMode === 'json'
                          ? 'bg-zinc-800 text-zinc-100'
                          : 'text-zinc-400 hover:text-zinc-200',
                      )}
                    >
                      <Code2 className="h-3 w-3" /> JSON
                    </button>
                  </div>
                </div>

                {result.healed && result.healEvent && (
                  <div className="rounded-xl border border-sky-500/35 bg-sky-500/10 p-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <Sparkles className="h-4 w-4 text-sky-400" />
                        <span className="text-xs font-semibold text-sky-200">
                          Auto-Healed Automatically
                        </span>
                        {result.healEvent.winningTier && (
                          <TierBadge tier={result.healEvent.winningTier} />
                        )}
                        {result.healEvent.canaryPassed !== undefined && (
                          <CanaryBadge passed={result.healEvent.canaryPassed} />
                        )}
                        <span className="font-mono text-[11px] text-sky-300">
                          {Math.round(result.healEvent.confidence * 100)}% confidence
                        </span>
                      </div>
                      <div className="flex items-center gap-2 text-[11px] text-sky-300/90">
                        <span className="font-mono">
                          v{result.healEvent.fromVersion} → v{result.healEvent.toVersion ?? result.blueprintVersion}
                        </span>
                        {onJumpToHealLog && (
                          <button
                            type="button"
                            onClick={onJumpToHealLog}
                            className="inline-flex items-center gap-1 rounded bg-sky-500/20 px-2 py-0.5 font-medium text-sky-200 hover:bg-sky-500/30"
                          >
                            View Log <ArrowRight className="h-3 w-3" />
                          </button>
                        )}
                      </div>
                    </div>

                    {result.healEvent.canaryNotes && result.healEvent.canaryNotes.length > 0 && (
                      <div className="mt-3 rounded-md border border-sky-500/20 bg-zinc-950/70 px-3 py-2">
                        <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                          Canary Notes
                        </div>
                        <ul className="list-disc space-y-0.5 pl-4 text-[11px] text-zinc-300">
                          {result.healEvent.canaryNotes.map((note, idx) => (
                            <li key={idx} className="[overflow-wrap:anywhere]">
                              {note}
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {result.healEvent.diffs.length > 0 && (
                      <div className="mt-3 space-y-1.5">
                        {result.healEvent.diffs.slice(0, 5).map((diff, i) => (
                          <div
                            key={i}
                            className="rounded-md border border-sky-500/20 bg-zinc-950/70 px-3 py-2 font-mono text-[11px]"
                          >
                            <div className="mb-1 text-[10px] uppercase tracking-wider text-zinc-400">
                              {diff.target === 'container'
                                ? 'Container'
                                : diff.target === 'endpoint'
                                  ? 'Endpoint'
                                  : `Field: ${diff.fieldName}`}
                            </div>
                            <div className="diff-line-del overflow-x-auto break-all rounded px-1.5 py-0.5">
                              - {diff.before || '(empty)'}
                            </div>
                            <div className="diff-line-add mt-0.5 overflow-x-auto break-all rounded px-1.5 py-0.5">
                              + {diff.after}
                            </div>
                          </div>
                        ))}
                        {result.healEvent.diffs.length > 5 && (
                          <div className="text-[11px] text-sky-300/80">
                            +{result.healEvent.diffs.length - 5} more selector diffs in Self-Heal Log.
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {!result.ok && result.errorKind === 'auth_expired' && (
                  <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-4">
                    <div className="flex items-start gap-2.5">
                      <KeyRound className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
                      <div className="min-w-0 flex-1 space-y-2">
                        <div className="text-xs font-semibold text-amber-200 [overflow-wrap:anywhere]">
                          Session expired — re-authenticate via <code className="font-mono">web2mcp login</code>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <code className="rounded border border-amber-500/30 bg-zinc-950/80 px-2 py-0.5 font-mono text-[11px] text-amber-200 [overflow-wrap:anywhere]">
                            web2mcp login {site.slug}
                          </code>
                          <CopyButton
                            text={`web2mcp login ${site.slug}`}
                            label="Copy CLI"
                            size="xs"
                          />
                        </div>
                        {result.error && (
                          <div className="text-[11px] text-amber-200/85 [overflow-wrap:anywhere]">
                            {result.error}
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                )}

                {!result.ok && result.errorKind !== 'auth_expired' && (
                  <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-4">
                    <div className="flex items-start gap-2.5">
                      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                      <div className="min-w-0 flex-1">
                        <div className="text-xs font-semibold text-rose-200">
                          {result.error ?? 'Extraction failed contract validation'}
                        </div>
                        {result.validation?.issues?.length > 0 && (
                          <ul className="mt-2 list-disc space-y-1 pl-4 text-[11px] text-rose-200/80">
                            {result.validation.issues.map((issue, idx) => (
                              <li key={idx}>{issue}</li>
                            ))}
                          </ul>
                        )}
                      </div>
                    </div>
                  </div>
                )}

                {result.validation && (
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                    <div className="min-w-0 rounded-lg border border-zinc-800 bg-zinc-900/50 px-3 py-2">
                      <div className="text-[10px] uppercase tracking-wider text-zinc-500">
                        Required Coverage
                      </div>
                      <div className="mt-0.5 font-mono text-sm font-semibold text-zinc-100">
                        {Math.round(result.validation.requiredCoverage * 100)}%
                      </div>
                    </div>
                    <div className="min-w-0 rounded-lg border border-zinc-800 bg-zinc-900/50 px-3 py-2">
                      <div className="text-[10px] uppercase tracking-wider text-zinc-500">
                        Type Accuracy
                      </div>
                      <div className="mt-0.5 font-mono text-sm font-semibold text-zinc-100">
                        {Math.round(result.validation.typeAccuracy * 100)}%
                      </div>
                    </div>
                    <div className="col-span-2 min-w-0 rounded-lg border border-zinc-800 bg-zinc-900/50 px-3 py-2 sm:col-span-1">
                      <div className="text-[10px] uppercase tracking-wider text-zinc-500">
                        Failure Kind
                      </div>
                      <div className="mt-0.5 truncate font-mono text-xs font-medium text-zinc-300">
                        {result.validation.failureKind}
                      </div>
                    </div>
                  </div>
                )}

                <div className="min-w-0 overflow-hidden rounded-xl border border-zinc-800 bg-zinc-950/80">
                  <div className="flex items-center justify-between border-b border-zinc-800 px-3.5 py-2">
                    <span className="font-mono text-[11px] text-zinc-400">
                      {viewMode === 'table'
                        ? `Structured Output (${rows.length} rows)`
                        : 'Raw JSON Payload'}
                    </span>
                    <CopyButton text={JSON.stringify(result.data, null, 2)} label="Copy JSON" size="xs" />
                  </div>

                  {viewMode === 'table' && rows.length > 0 && columns.length > 0 ? (
                    <div className="max-h-[460px] overflow-auto">
                      <table className="w-max min-w-full border-collapse text-left text-xs">
                        <thead className="sticky top-0 bg-zinc-900 text-[10px] uppercase tracking-wider text-zinc-400">
                          <tr>
                            <th className="whitespace-nowrap border-b border-zinc-800 px-3 py-2 font-medium">#</th>
                            {columns.map((col) => (
                              <th
                                key={col}
                                className="whitespace-nowrap border-b border-zinc-800 px-3 py-2 font-mono font-medium"
                              >
                                {col}
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-zinc-800/70">
                          {rows.map((row, idx) => (
                            <tr key={idx} className="hover:bg-zinc-900/50">
                              <td className="whitespace-nowrap px-3 py-2 align-top font-mono text-[10px] text-zinc-500">
                                {idx + 1}
                              </td>
                              {columns.map((col) => (
                                <td
                                  key={col}
                                  className="px-3 py-2 align-top"
                                >
                                  {renderCellValue(row[col])}
                                </td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : (
                    <pre className="max-h-[460px] overflow-auto p-4 font-mono text-[11px] leading-relaxed text-zinc-300">
                      {JSON.stringify(result.data ?? result, null, 2)}
                    </pre>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
