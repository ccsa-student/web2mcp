import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Code2,
  ExternalLink,
  FileJson,
  KeyRound,
  Loader2,
  Play,
  RotateCcw,
  ShieldAlert,
  Sparkles,
  XCircle,
} from 'lucide-react';
import type {
  CodeModeExecuteResult,
  ExecutionResult,
  SiteBlueprint,
  ToolSpec,
} from '../../shared/types';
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
  TierBadge,
  ToolModeBadges,
} from './ui';

interface ToolPlaygroundProps {
  site: SiteBlueprint | null;
  requestedTool?: { toolName: string; nonce: number } | null;
  onSiteUpdated: (site: SiteBlueprint) => void;
  onOpenDiscover: () => void;
  onJumpToHealLog?: () => void;
}

type StageView = 'table' | 'json' | 'code' | 'snippet';
type SnippetTab = 'curl' | 'claude' | 'cursor' | 'antigravity' | 'openapi';

function shortKindTag(tool: ToolSpec): string {
  if (tool.sourceMode === 'json_api') return tool.isGraphql ? 'GQL' : 'API';
  if (tool.kind === 'collection') return 'COL';
  if (tool.kind === 'search') return 'SRCH';
  if (tool.kind === 'detail') return 'DTL';
  if (tool.kind === 'action') return 'ACT';
  return 'META';
}

function buildCodeModeStarter(tool: ToolSpec | null): string {
  if (!tool) {
    return `console.log('No tools available on this site');\nreturn { ok: true };`;
  }
  const sampleArgs: Record<string, unknown> = {};
  for (const p of tool.params) {
    if (p.defaultValue !== undefined) {
      sampleArgs[p.name] = p.defaultValue;
    } else if (p.required) {
      sampleArgs[p.name] = p.type === 'number' ? 1 : p.type === 'boolean' ? true : '';
    }
  }
  const argText = Object.keys(sampleArgs).length > 0 ? JSON.stringify(sampleArgs) : '';
  return `const res = await site.${tool.name}(${argText});\nconsole.log('${tool.name} items:', res.itemCount);\nreturn res.ok ? res.data : { error: res.error };`;
}

function extractRows(data: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(data)) {
    return data.filter((x): x is Record<string, unknown> =>
      Boolean(x && typeof x === 'object' && !Array.isArray(x)),
    );
  }
  if (data && typeof data === 'object') {
    const rec = data as Record<string, unknown>;
    if (Array.isArray(rec.items)) {
      return rec.items.filter((x): x is Record<string, unknown> =>
        Boolean(x && typeof x === 'object' && !Array.isArray(x)),
      );
    }
    return [rec];
  }
  return [];
}

function renderCellValue(val: unknown): React.ReactNode {
  if (val === null || val === undefined) {
    return <span className="font-mono text-[11px] text-[#949BA5]">null</span>;
  }
  if (typeof val === 'boolean') {
    return (
      <span
        className={cn(
          'font-mono text-[11px]',
          val ? 'text-[#166534]' : 'text-[#707781]',
        )}
      >
        {String(val)}
      </span>
    );
  }
  if (typeof val === 'string' && /^data:image\//i.test(val)) {
    return (
      <div className="flex min-w-0 max-w-[160px] items-center gap-2" title={val.slice(0, 160)}>
        <img
          src={val}
          alt="Inline preview"
          className="h-7 w-10 shrink-0 rounded border border-[#E4E7EC] bg-[#FAFAFB] object-contain"
        />
        <span className="truncate font-mono text-[10px] text-[#707781]">inline image</span>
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
        className="inline-flex max-w-[220px] items-center gap-1 whitespace-nowrap font-mono text-[11px] text-[#2458B3] hover:underline"
      >
        <span className="block truncate">{val}</span>
        <ExternalLink className="h-3 w-3 shrink-0" />
      </a>
    );
  }
  if (typeof val === 'number') {
    return <span className="whitespace-nowrap font-mono text-xs text-[#1C1D1F]">{String(val)}</span>;
  }
  if (typeof val === 'object') {
    return (
      <span className="block min-w-[150px] max-w-[240px] break-words font-mono text-[11px] text-[#505967]">
        {JSON.stringify(val).slice(0, 80)}
      </span>
    );
  }
  const str = String(val);
  if (/^[$€£¥]\s?\d/.test(str)) {
    return <span className="whitespace-nowrap font-mono text-[12.5px] font-medium text-[#1C1D1F]">{str}</span>;
  }
  if (str.length <= 28) {
    return <span className="whitespace-nowrap text-[13px] text-[#1C1D1F]">{str}</span>;
  }
  return (
    <span className="block min-w-[180px] max-w-[300px] break-words text-[12.5px] leading-relaxed text-[#505967]">
      {str.length > 120 ? `${str.slice(0, 120)}…` : str}
    </span>
  );
}

export const ToolPlayground: React.FC<ToolPlaygroundProps> = ({
  site,
  requestedTool,
  onSiteUpdated,
  onOpenDiscover,
  onJumpToHealLog,
}) => {
  const [stageView, setStageView] = useState<StageView>('table');
  const [selectedToolName, setSelectedToolName] = useState<string>('');
  const [paramValues, setParamValues] = useState<Record<string, string | boolean>>({});
  const [skipHealing, setSkipHealing] = useState(false);
  const [skipCache, setSkipCache] = useState(false);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<ExecutionResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [snippetTab, setSnippetTab] = useState<SnippetTab>('curl');
  const [mcpConfig, setMcpConfig] = useState<McpConfigResponse | null>(null);
  const [openApiJson, setOpenApiJson] = useState<Record<string, unknown> | null>(null);
  const [loadingOpenApi, setLoadingOpenApi] = useState(false);

  const [codeScript, setCodeScript] = useState('');
  const [codeDirty, setCodeDirty] = useState(false);
  const [codeTimeoutMs, setCodeTimeoutMs] = useState(5000);
  const [codeRunning, setCodeRunning] = useState(false);
  const [codeResult, setCodeResult] = useState<CodeModeExecuteResult | null>(null);
  const [codeError, setCodeError] = useState<string | null>(null);
  const [sdkOpen, setSdkOpen] = useState(false);
  const [sdkText, setSdkText] = useState<string | null>(null);
  const [loadingSdk, setLoadingSdk] = useState(false);
  const [discoveredItems, setDiscoveredItems] = useState<Array<{ title: string; url: string }>>([]);
  const [loadingDiscoveredItems, setLoadingDiscoveredItems] = useState(false);
  const skipNextResetRef = useRef(false);

  const activeToolIndex = useMemo(() => {
    if (!site || site.tools.length === 0) return -1;
    const idx = site.tools.findIndex((t) => t.name === selectedToolName);
    return idx >= 0 ? idx : 0;
  }, [site, selectedToolName]);

  const activeTool: ToolSpec | null =
    site && activeToolIndex >= 0 ? site.tools[activeToolIndex] : null;

  const siteDetailTool: ToolSpec | null = useMemo(() => {
    if (!site) return null;
    return site.tools.find((t) => t.kind === 'detail') ?? null;
  }, [site]);

  const linkedCollectionTool: ToolSpec | null = useMemo(() => {
    if (!site) return null;
    if (activeTool?.sourceCollectionTool) {
      const explicit = site.tools.find((t) => t.name === activeTool.sourceCollectionTool);
      if (explicit) return explicit;
    }
    return site.tools.find((t) => t.kind === 'collection') ?? null;
  }, [site, activeTool]);

  useEffect(() => {
    if (!site) {
      setSelectedToolName('');
      setResult(null);
      setError(null);
      setMcpConfig(null);
      setOpenApiJson(null);
      setSdkText(null);
      setCodeResult(null);
      setCodeError(null);
      setCodeDirty(false);
      return;
    }
    if (!site.tools.some((t) => t.name === selectedToolName)) {
      setSelectedToolName(site.tools[0]?.name ?? '');
    }
    setResult(null);
    setError(null);
    setOpenApiJson(null);
    setSdkText(null);
    setCodeResult(null);
    setCodeError(null);
    setCodeDirty(false);
    setDiscoveredItems([]);
  }, [site?.slug]);

  useEffect(() => {
    if (!site) return;
    const mode = site.mcpCodeMode ? 'code' : undefined;
    void api
      .getMcpConfig(site.slug, mode)
      .then(setMcpConfig)
      .catch(() => {
        setMcpConfig(buildDefaultMcpConfigs(site.slug, window.location.origin, site.url, mode));
      });
  }, [site?.slug, site?.mcpCodeMode]);

  useEffect(() => {
    if (!requestedTool || !site) return;
    if (site.tools.some((t) => t.name === requestedTool.toolName)) {
      setSelectedToolName(requestedTool.toolName);
      setStageView('table');
    }
  }, [requestedTool?.nonce, site]);

  useEffect(() => {
    if (stageView !== 'code' || !site || sdkText !== null || loadingSdk) return;
    setLoadingSdk(true);
    void api
      .getCodeModeSdk(site.slug)
      .then(setSdkText)
      .catch((err) => {
        setSdkText(
          `Failed to load sdk.d.ts: ${err instanceof Error ? err.message : 'unknown error'}`,
        );
      })
      .finally(() => setLoadingSdk(false));
  }, [stageView, site?.slug, sdkText, loadingSdk]);

  useEffect(() => {
    if (skipNextResetRef.current) {
      skipNextResetRef.current = false;
      return;
    }
    if (!activeTool) {
      setParamValues({});
      if (!codeDirty) setCodeScript(buildCodeModeStarter(null));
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
    setSkipCache(false);
    setResult(null);
    setError(null);
    if (!codeDirty) {
      setCodeScript(buildCodeModeStarter(activeTool));
    }
  }, [activeTool?.id, codeDirty]);

  useEffect(() => {
    if (stageView === 'snippet' && snippetTab === 'openapi' && site && !openApiJson && !loadingOpenApi) {
      setLoadingOpenApi(true);
      void api
        .getOpenApi(site.slug)
        .then(setOpenApiJson)
        .catch(() => setOpenApiJson({ error: 'OpenAPI endpoint unavailable' }))
        .finally(() => setLoadingOpenApi(false));
    }
  }, [stageView, snippetTab, site, openApiJson, loadingOpenApi]);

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

  const handleRunCode = async () => {
    if (!site) return;
    if (!codeScript.trim()) {
      setCodeError('Enter JavaScript code to execute.');
      return;
    }
    setCodeRunning(true);
    setCodeError(null);
    try {
      const clampedTimeout = Math.max(100, Math.min(15000, Math.round(codeTimeoutMs || 5000)));
      const res = await api.executeCodeMode(site.slug, {
        code: codeScript,
        timeoutMs: clampedTimeout,
      });
      setCodeResult(res);
      if (res.toolCalls.some((c) => c.healed)) {
        try {
          const refreshed = await api.getSite(site.slug);
          onSiteUpdated(refreshed);
        } catch {
          void 0;
        }
      }
    } catch (err) {
      setCodeError(err instanceof Error ? err.message : 'Code Mode execution failed');
    } finally {
      setCodeRunning(false);
    }
  };

  const captureCollectionItems = (data: unknown) => {
    const extracted = extractRows(data);
    const items: Array<{ title: string; url: string }> = [];
    const seen = new Set<string>();
    for (const row of extracted) {
      const rawUrl =
        typeof row.url === 'string'
          ? row.url
          : Object.values(row).find(
              (v): v is string => typeof v === 'string' && /^https?:\/\//i.test(v.trim()),
            );
      if (!rawUrl || !/^https?:\/\//i.test(rawUrl.trim())) continue;
      const cleanUrl = rawUrl.trim();
      if (seen.has(cleanUrl)) continue;
      seen.add(cleanUrl);
      const rawTitle =
        typeof row.title === 'string'
          ? row.title
          : typeof row.name === 'string'
            ? row.name
            : typeof row.headline === 'string'
              ? row.headline
              : cleanUrl;
      items.push({ title: rawTitle.trim() || cleanUrl, url: cleanUrl });
    }
    if (items.length > 0) {
      setDiscoveredItems(items);
    }
  };

  const handleLoadCollectionItems = async () => {
    if (!site || !linkedCollectionTool) return;
    setLoadingDiscoveredItems(true);
    setError(null);
    try {
      const res = await api.invokeTool(site.slug, linkedCollectionTool.name, {
        params: {},
        skipHealing,
      });
      if (res.ok) {
        captureCollectionItems(res.data);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load items');
    } finally {
      setLoadingDiscoveredItems(false);
    }
  };

  const handleInspectDetailUrl = async (targetUrl: string) => {
    if (!site || !siteDetailTool) return;
    if (activeTool?.name !== siteDetailTool.name) {
      skipNextResetRef.current = true;
      setSelectedToolName(siteDetailTool.name);
    }
    setStageView('table');
    setParamValues({ query: '', url: targetUrl });
    setRunning(true);
    setError(null);
    try {
      const res = await api.invokeTool(site.slug, siteDetailTool.name, {
        params: { url: targetUrl },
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
      setError(err instanceof Error ? err.message : 'Detail invocation failed');
    } finally {
      setRunning(false);
    }
  };

  const handleInvoke = async () => {
    if (!site || !activeTool) return;
    setRunning(true);
    setError(null);
    if (stageView === 'snippet' || stageView === 'code') {
      setStageView('table');
    }
    const hasCache = (activeTool.cacheTtlSeconds ?? 0) > 0;
    try {
      const res = await api.invokeTool(site.slug, activeTool.name, {
        params: typedParams,
        skipHealing,
        ...(hasCache && skipCache ? { skipCache: true } : {}),
      });
      setResult(res);
      if (res.ok && (activeTool.kind === 'collection' || activeTool.kind === 'search')) {
        captureCollectionItems(res.data);
      }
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
      <div className="p-6 lg:p-10">
        <EmptyState
          icon={<Play className="h-5 w-5" />}
          title="No site selected"
          description="Discover a website or quick-launch the built-in Drift Lab to invoke live MCP tools, inspect extraction contracts, and copy client configs."
          action={
            <button
              type="button"
              onClick={onOpenDiscover}
              className="inline-flex items-center gap-1.5 rounded bg-[#1F2125] px-4 py-2 font-mono text-[11px] font-medium uppercase tracking-[0.05em] text-[#FFFFFF] transition hover:bg-[#111315]"
            >
              Discover Site
            </button>
          }
        />
      </div>
    );
  }

  if (site.tools.length === 0) {
    return (
      <div className="p-6 lg:p-10">
        <EmptyState
          icon={<Code2 className="h-5 w-5" />}
          title="No tools discovered yet"
          description="Add a custom tool in the Blueprint Inspector or re-discover this site."
        />
      </div>
    );
  }

  const effectiveMcp =
    mcpConfig ??
    buildDefaultMcpConfigs(
      site.slug,
      window.location.origin,
      site.url,
      site.mcpCodeMode ? 'code' : undefined,
    );
  const instantCliCommand = effectiveMcp.instantCommand
    ? [effectiveMcp.instantCommand.command, ...effectiveMcp.instantCommand.args].join(' ')
    : `npx web2mcp mcp ${site.url}`;
  const openApiUrl = `${window.location.origin}/api/sites/${encodeURIComponent(site.slug)}/openapi.json`;
  const activeToolHasCache = Boolean(activeTool && (activeTool.cacheTtlSeconds ?? 0) > 0);

  const snippetContent = (() => {
    if (!activeTool) return '';
    switch (snippetTab) {
      case 'curl':
        return buildCurlSnippet(
          site.slug,
          activeTool,
          typedParams,
          skipHealing,
          activeToolHasCache && skipCache,
        );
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

  const openSnippet = (tab: SnippetTab) => {
    setSnippetTab(tab);
    setStageView('snippet');
  };

  return (
    <div className="flex min-h-full w-full min-w-0 flex-col lg:grid lg:h-full lg:min-h-0 lg:grid-cols-[316px_1fr]">
      <section className="instrument-deck flex min-w-0 flex-col border-b lg:min-h-0 lg:border-b-0 lg:border-r">
        <div className="flex items-center justify-between gap-2 border-b border-[#E4E7EC] px-4 py-3">
          <span className="eyebrow-mono">
            Tools · {String(site.tools.length).padStart(2, '0')}
          </span>
          <span className="font-mono text-[10px] text-[#707781]">
            v{site.version}
          </span>
        </div>

        <div className="divide-y divide-[#EEEFF1] border-b border-[#E4E7EC] lg:max-h-[308px] lg:overflow-y-auto">
          {site.tools.map((tool, idx) => {
            const isSelected = activeTool?.name === tool.name;
            return (
              <button
                key={tool.id}
                type="button"
                data-tool-name={tool.name}
                onClick={() => {
                  setSelectedToolName(tool.name);
                  if (stageView === 'code') setStageView('table');
                }}
                className={cn(
                  'relative flex w-full items-center justify-between gap-2 px-4 py-2.5 text-left transition-colors duration-75',
                  isSelected
                    ? 'bg-[#FFFFFF]'
                    : 'bg-transparent hover:bg-[#FFFFFF]/65',
                )}
              >
                {isSelected && (
                  <span
                    aria-hidden="true"
                    className="absolute bottom-0 left-0 top-0 w-[3px] bg-[#386BE5]"
                  />
                )}
                <span
                  className={cn(
                    'truncate font-mono text-[12.5px] tracking-[-0.015em]',
                    isSelected ? 'font-medium text-[#1C1D1F]' : 'text-[#505967]',
                  )}
                >
                  {tool.name}
                </span>
                <span className="shrink-0 font-mono text-[10px] tracking-[0.06em] text-[#707781]">
                  {String(idx + 1).padStart(2, '0')} · {shortKindTag(tool)}
                </span>
              </button>
            );
          })}
        </div>

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-4">
          <div className="flex items-center justify-between">
            <span className="eyebrow-mono">Input Parameters</span>
            {activeToolHasCache && (
              <span className="font-mono text-[10px] text-[#2458B3]">
                TTL {activeTool?.cacheTtlSeconds}s
              </span>
            )}
          </div>

          {activeTool?.kind === 'detail' && linkedCollectionTool && (
            <div className="grid grid-cols-[96px_1fr] items-center gap-2.5">
              <label
                htmlFor="detail-item-picker"
                className="truncate font-mono text-[10.5px] font-medium uppercase tracking-[0.05em] text-[#505967]"
              >
                Item
              </label>
              {discoveredItems.length > 0 ? (
                <select
                  id="detail-item-picker"
                  aria-label="Pick item from collection"
                  value={
                    discoveredItems.some((item) => item.url === String(paramValues.url ?? ''))
                      ? String(paramValues.url ?? '')
                      : ''
                  }
                  onChange={(e) => {
                    const nextUrl = e.target.value;
                    if (nextUrl) {
                      void handleInspectDetailUrl(nextUrl);
                    }
                  }}
                  className="h-[30px] w-full min-w-0 rounded border border-[#CAD0D9] bg-[#FFFFFF] px-2 font-mono text-[11.5px] text-[#1C1D1F] focus:border-[#386BE5] focus:outline-none focus:ring-2 focus:ring-[#386BE5]/20"
                >
                  <option value="">Select from {linkedCollectionTool.name} ({discoveredItems.length})…</option>
                  {discoveredItems.map((item) => (
                    <option key={item.url} value={item.url}>
                      {item.title}
                    </option>
                  ))}
                </select>
              ) : (
                <button
                  type="button"
                  disabled={loadingDiscoveredItems}
                  onClick={() => void handleLoadCollectionItems()}
                  className="inline-flex h-[30px] w-full items-center justify-center gap-1.5 rounded border border-[#CAD0D9] bg-[#FFFFFF] px-2.5 font-mono text-[10.5px] font-medium text-[#2458B3] transition-colors duration-75 hover:border-[#386BE5] hover:bg-[#EDF2FF] disabled:opacity-50"
                >
                  {loadingDiscoveredItems && <Loader2 className="h-3 w-3 animate-spin" />}
                  Load items from {linkedCollectionTool.name}
                </button>
              )}
            </div>
          )}

          {!activeTool || activeTool.params.length === 0 ? (
            <p className="text-xs text-[#707781]">No parameters required.</p>
          ) : (
            <div className="space-y-2.5">
              {activeTool.params.map((p) => (
                <div
                  key={p.name}
                  className="grid grid-cols-[96px_1fr] items-center gap-2.5"
                >
                  <label
                    htmlFor={`param-${p.name}`}
                    title={p.description}
                    className="truncate font-mono text-[10.5px] font-medium uppercase tracking-[0.05em] text-[#505967]"
                  >
                    {p.name}
                    {p.required && <span className="ml-0.5 text-[#DC2626]">*</span>}
                  </label>

                  {p.type === 'boolean' ? (
                    <label className="inline-flex cursor-pointer items-center gap-2">
                      <input
                        id={`param-${p.name}`}
                        type="checkbox"
                        checked={Boolean(paramValues[p.name])}
                        onChange={(e) =>
                          setParamValues((prev) => ({ ...prev, [p.name]: e.target.checked }))
                        }
                        className="h-3.5 w-3.5 rounded border-[#CAD0D9] accent-[#1F2125]"
                      />
                      <span className="font-mono text-[11px] text-[#505967]">
                        {Boolean(paramValues[p.name]) ? 'true' : 'false'}
                      </span>
                    </label>
                  ) : (
                    <input
                      id={`param-${p.name}`}
                      type={p.type === 'number' ? 'number' : 'text'}
                      value={String(paramValues[p.name] ?? '')}
                      onChange={(e) => {
                        const nextVal = e.target.value;
                        setParamValues((prev) => {
                          const next = { ...prev, [p.name]: nextVal };
                          if (activeTool.kind === 'detail') {
                            if (p.name === 'query' && nextVal.trim().length > 0) {
                              next.url = '';
                            } else if (p.name === 'url' && nextVal.trim().length > 0) {
                              next.query = '';
                            }
                          }
                          return next;
                        });
                      }}
                      onKeyDown={(e) => {
                        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                          e.preventDefault();
                          void handleInvoke();
                        }
                      }}
                      placeholder={
                        p.defaultValue !== undefined
                          ? String(p.defaultValue)
                          : p.name === 'limit'
                            ? 'All items'
                            : p.name === 'url' && activeTool.kind === 'detail'
                              ? activeTool.urlTemplate
                              : p.description || p.type
                      }
                      className="h-[30px] w-full min-w-0 rounded border border-[#CAD0D9] bg-[#FFFFFF] px-2.5 font-mono text-[12px] text-[#1C1D1F] placeholder:text-[#949BA5] focus:border-[#386BE5] focus:outline-none focus:ring-2 focus:ring-[#386BE5]/20"
                    />
                  )}
                </div>
              ))}
            </div>
          )}

          <div className="space-y-2 border-t border-[#E4E7EC] pt-3">
            <label className="flex cursor-pointer items-center justify-between gap-2 text-xs text-[#505967]">
              <span className="inline-flex items-center gap-1.5">
                <ShieldAlert className="h-3.5 w-3.5 text-[#D97706]" />
                Skip Self-Healing
              </span>
              <input
                type="checkbox"
                checked={skipHealing}
                onChange={(e) => setSkipHealing(e.target.checked)}
                className="h-3.5 w-3.5 rounded border-[#CAD0D9] accent-[#1F2125]"
              />
            </label>

            {activeToolHasCache && (
              <label className="flex cursor-pointer items-center justify-between gap-2 text-xs text-[#505967]">
                <span className="inline-flex items-center gap-1.5">
                  <Clock className="h-3.5 w-3.5 text-[#386BE5]" />
                  Bypass Cache
                </span>
                <input
                  type="checkbox"
                  checked={skipCache}
                  onChange={(e) => setSkipCache(e.target.checked)}
                  className="h-3.5 w-3.5 rounded border-[#CAD0D9] accent-[#1F2125]"
                />
              </label>
            )}
          </div>
        </div>

        <div className="shrink-0 border-t border-[#E4E7EC] px-4 py-3.5">
          <button
            type="button"
            disabled={running || !activeTool}
            onClick={() => void handleInvoke()}
            className="flex h-[38px] w-full items-center justify-between rounded bg-[#1F2125] px-3.5 font-mono text-[11.5px] font-medium uppercase tracking-[0.05em] text-[#FFFFFF] transition-colors duration-75 hover:bg-[#111315] focus:outline-none focus:ring-2 focus:ring-[#386BE5]/40 disabled:opacity-55"
          >
            <span className="inline-flex items-center gap-2">
              {running ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Play className="h-3.5 w-3.5" />
              )}
              {running ? 'Running…' : 'Invoke Tool'}
            </span>
            <span aria-hidden="true" className="text-[10px] text-[#949BA5]">⌘↵</span>
          </button>
        </div>
      </section>

      <section className="flex min-h-0 min-w-0 flex-1 flex-col bg-[#FFFFFF]">
        <div className="flex flex-col gap-4 border-b border-[#E4E7EC] px-4 py-4 sm:px-6 lg:flex-row lg:items-end lg:justify-between lg:px-7 lg:py-5">
          <div className="min-w-0 space-y-1">
            <div className="eyebrow-mono truncate">
              {activeTool?.kind ?? 'tool'} · {activeTool?.method ?? 'GET'}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="break-all text-[24px] font-normal leading-tight tracking-[-0.035em] text-[#1C1D1F] sm:text-[28px]">
                {activeTool?.name ?? 'Tool'}
              </h1>
              {activeTool && <ToolModeBadges tool={activeTool} />}
            </div>
            <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-[#707781]">
              <span className="truncate">{activeTool?.urlTemplate ?? site.url}</span>
              <span className="text-[#CAD0D9]">→</span>
              <span className="rounded bg-[#EDF2FF] px-1.5 py-0.5 text-[#2458B3]">
                /mcp/{site.slug}
              </span>
            </div>
          </div>

          <div className="flex flex-wrap items-stretch gap-5 sm:gap-7">
            <div className="specimen-rule flex flex-col gap-0.5">
              <span className="eyebrow-mono">Status</span>
              <span className="inline-flex items-center gap-1.5 font-mono text-[12.5px] font-medium text-[#1C1D1F]">
                <span
                  className={cn(
                    'h-1.5 w-1.5 rounded-full',
                    result
                      ? result.ok
                        ? 'bg-[#16A34A]'
                        : 'bg-[#DC2626]'
                      : 'bg-[#386BE5]',
                  )}
                />
                {result
                  ? result.ok
                    ? `Success · ${formatDuration(result.durationMs)}`
                    : `Failed · ${result.statusCode ? `HTTP ${result.statusCode}` : 'err'}`
                  : 'Ready'}
              </span>
              {result?.cached && (
                <span className="font-mono text-[10px] text-[#2458B3]">
                  Cached ({Math.max(0, Math.round(result.cacheAgeMs ?? 0))}ms old)
                </span>
              )}
            </div>

            <div className="specimen-rule flex flex-col gap-0.5">
              <span className="eyebrow-mono">Coverage</span>
              <span className="font-mono text-[12.5px] font-medium text-[#1C1D1F]">
                {result
                  ? `${Math.round(result.validation.requiredCoverage * 100)}% · ${result.itemCount} items`
                  : `— · ${activeTool?.fields.length ?? 0} fields`}
              </span>
              {result && result.pagesFetched && result.pagesFetched > 1 && (
                <span className="font-mono text-[10px] text-[#2458B3]">
                  {result.pagesFetched} pages fetched
                </span>
              )}
            </div>

            <div className="specimen-rule flex flex-col gap-0.5">
              <span className="eyebrow-mono">Accuracy</span>
              <span className="font-mono text-[12.5px] font-medium text-[#1C1D1F]">
                {result
                  ? `${Math.round(result.validation.typeAccuracy * 100)}% · v${result.blueprintVersion}`
                  : `v${site.version}`}
              </span>
              {result?.healEvent?.canaryPassed !== undefined && (
                <div className="mt-0.5">
                  <CanaryBadge passed={result.healEvent.canaryPassed} />
                </div>
              )}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E4E7EC] px-4 sm:px-6 lg:px-7">
          <div className="flex flex-wrap items-center gap-4">
            <button
              type="button"
              onClick={() => setStageView('table')}
              className={cn(
                'border-b-2 py-2.5 font-mono text-[11px] font-medium uppercase tracking-[0.06em] transition-colors duration-75',
                stageView === 'table'
                  ? 'border-[#386BE5] text-[#1C1D1F]'
                  : 'border-transparent text-[#707781] hover:text-[#1C1D1F]',
              )}
            >
              Table
            </button>
            <button
              type="button"
              onClick={() => setStageView('json')}
              className={cn(
                'border-b-2 py-2.5 font-mono text-[11px] font-medium uppercase tracking-[0.06em] transition-colors duration-75',
                stageView === 'json'
                  ? 'border-[#386BE5] text-[#1C1D1F]'
                  : 'border-transparent text-[#707781] hover:text-[#1C1D1F]',
              )}
            >
              JSON
            </button>
            <button
              type="button"
              onClick={() => setStageView('code')}
              className={cn(
                'inline-flex items-center gap-1.5 border-b-2 py-2.5 font-mono text-[11px] font-medium uppercase tracking-[0.06em] transition-colors duration-75',
                stageView === 'code'
                  ? 'border-[#386BE5] text-[#1C1D1F]'
                  : 'border-transparent text-[#707781] hover:text-[#1C1D1F]',
              )}
            >
              <Code2 className="h-3.5 w-3.5" />
              Code Mode
            </button>

            <span className="hidden h-4 w-px bg-[#E4E7EC] sm:inline-block" />

            {(
              [
                ['curl', 'curl'],
                ['claude', 'Claude'],
                ['cursor', 'Cursor'],
                ['antigravity', 'Antigravity'],
                ['openapi', 'OpenAPI'],
              ] as Array<[SnippetTab, string]>
            ).map(([id, label]) => {
              const active = stageView === 'snippet' && snippetTab === id;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => openSnippet(id)}
                  className={cn(
                    'border-b-2 py-2.5 font-mono text-[11px] font-medium tracking-[0.03em] transition-colors duration-75',
                    active
                      ? 'border-[#386BE5] text-[#2458B3]'
                      : 'border-transparent text-[#707781] hover:text-[#1C1D1F]',
                  )}
                >
                  {label}
                </button>
              );
            })}
          </div>

          <div className="flex items-center gap-2 py-1.5">
            {result && (stageView === 'table' || stageView === 'json') && (
              <CopyButton
                text={JSON.stringify(result.data, null, 2)}
                label="Copy JSON"
                size="xs"
              />
            )}
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
          {error && (
            <div className="border-b border-[#E4E7EC] px-4 py-3 sm:px-6 lg:px-7">
              <ErrorBanner message={error} onDismiss={() => setError(null)} />
            </div>
          )}

          {result?.errorKind === 'auth_expired' && (
            <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[#F59E0B]/35 bg-[#FFFBEB] px-4 py-3 sm:px-6 lg:px-7">
              <div className="flex min-w-0 items-start gap-2.5">
                <KeyRound className="mt-0.5 h-4 w-4 shrink-0 text-[#D97706]" />
                <div className="min-w-0">
                  <div className="text-xs font-medium text-[#92400E]">
                    Session expired — re-authenticate via{' '}
                    <code className="font-mono">web2mcp login {site.slug}</code>
                  </div>
                  <p className="mt-0.5 text-[11px] text-[#92400E]/85">
                    Your blueprint was preserved untouched. Refresh cookies in your encrypted local
                    Session Vault and retry.
                  </p>
                </div>
              </div>
              <CopyButton text={`web2mcp login ${site.slug}`} label="Copy login command" size="xs" />
            </div>
          )}

          {result?.pendingHealEvent && (
            <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[#F59E0B]/35 bg-[#FFFBEB] px-4 py-3 sm:px-6 lg:px-7">
              <div className="flex min-w-0 items-start gap-2.5">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[#D97706]" />
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2 text-xs font-medium text-[#92400E]">
                    <span>Heal Proposed — Review &amp; Approve</span>
                    {result.pendingHealEvent.winningTier && (
                      <TierBadge tier={result.pendingHealEvent.winningTier} short />
                    )}
                    {result.pendingHealEvent.canaryPassed !== undefined && (
                      <CanaryBadge passed={result.pendingHealEvent.canaryPassed} />
                    )}
                  </div>
                  <p className="mt-0.5 text-[11px] text-[#92400E]/90">
                    Propose-Only policy kept blueprint v{site.version} unchanged. Inspect{' '}
                    {result.pendingHealEvent.diffs.length} selector diff
                    {result.pendingHealEvent.diffs.length === 1 ? '' : 's'} and Before/After
                    samples in Self-Heal Log.
                  </p>
                </div>
              </div>
              {onJumpToHealLog && (
                <button
                  type="button"
                  onClick={onJumpToHealLog}
                  className="inline-flex shrink-0 items-center gap-1 rounded border border-[#D97706]/40 bg-[#FFFFFF] px-2.5 py-1.5 font-mono text-[10.5px] font-medium uppercase tracking-[0.04em] text-[#92400E] hover:bg-[#FEF3C7]"
                >
                  Review Proposal
                  <ArrowRight className="h-3 w-3" />
                </button>
              )}
            </div>
          )}

          {result?.healed && result.healEvent && (
            <div className="border-b border-[#386BE5]/25 bg-[#EDF2FF]/65 px-4 py-3 sm:px-6 lg:px-7">
              <div className="flex flex-wrap items-center gap-2 text-xs font-medium text-[#1C1D1F]">
                <Sparkles className="h-3.5 w-3.5 text-[#386BE5]" />
                <span>Self-Healed automatically</span>
                {result.healEvent.winningTier && (
                  <TierBadge tier={result.healEvent.winningTier} short />
                )}
                <span className="font-mono text-[11px] text-[#2458B3]">
                  v{result.healEvent.fromVersion} → v{result.healEvent.toVersion}
                </span>
              </div>
              {result.healEvent.diffs.length > 0 && (
                <div className="mt-2 space-y-1 font-mono text-[11px]">
                  {result.healEvent.diffs.slice(0, 4).map((d, i) => (
                    <div key={i} className="overflow-x-auto break-all text-[#505967]">
                      <span>{d.target === 'container' ? 'container' : d.fieldName}: </span>
                      <span className="text-[#9F1239] line-through">{d.before}</span> →{' '}
                      <span className="text-[#166534]">{d.after}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {stageView === 'code' ? (
            <div className="grid grid-cols-1 divide-y divide-[#E4E7EC] xl:grid-cols-2 xl:divide-x xl:divide-y-0">
              <div className="space-y-4 p-4 sm:p-6">
                <div className="overflow-hidden rounded border border-[#E4E7EC] bg-[#FAFAFB]">
                  <button
                    type="button"
                    onClick={() => setSdkOpen((v) => !v)}
                    className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs font-medium text-[#1C1D1F] hover:bg-[#F3F4F5]"
                  >
                    <span className="inline-flex items-center gap-2">
                      {sdkOpen ? (
                        <ChevronDown className="h-3.5 w-3.5 text-[#707781]" />
                      ) : (
                        <ChevronRight className="h-3.5 w-3.5 text-[#707781]" />
                      )}
                      <FileJson className="h-3.5 w-3.5 text-[#386BE5]" />
                      Typed SDK (<code className="font-mono text-[11px] text-[#2458B3]">sdk.d.ts</code>)
                    </span>
                    <span className="font-mono text-[10px] uppercase text-[#707781]">
                      {loadingSdk ? 'Loading…' : sdkOpen ? 'Hide' : 'Show'}
                    </span>
                  </button>
                  {sdkOpen && (
                    <div className="border-t border-[#E4E7EC] bg-[#FFFFFF] p-3">
                      <div className="mb-2 flex justify-end">
                        <CopyButton text={sdkText ?? ''} label="Copy SDK" size="xs" />
                      </div>
                      <pre className="max-h-56 overflow-auto font-mono text-[11px] leading-relaxed text-[#1C1D1F]">
                        {loadingSdk ? 'Loading sdk.d.ts…' : (sdkText ?? '')}
                      </pre>
                    </div>
                  )}
                </div>

                <div className="space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label htmlFor="codemode-script-editor" className="eyebrow-mono">
                      Async JS Script
                    </label>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setCodeScript(buildCodeModeStarter(activeTool));
                          setCodeDirty(false);
                        }}
                        className="inline-flex items-center gap-1 rounded border border-[#CAD0D9] bg-[#FFFFFF] px-2 py-1 font-mono text-[10px] uppercase text-[#1C1D1F] hover:border-[#505967]"
                      >
                        <RotateCcw className="h-3 w-3" />
                        Reset
                      </button>
                      <label className="inline-flex items-center gap-1.5 font-mono text-[10px] uppercase text-[#707781]">
                        Timeout
                        <input
                          type="number"
                          min={100}
                          max={15000}
                          step={500}
                          value={codeTimeoutMs}
                          onChange={(e) => setCodeTimeoutMs(Number(e.target.value))}
                          className="w-20 rounded border border-[#CAD0D9] bg-[#FFFFFF] px-2 py-0.5 font-mono text-[11px] text-[#1C1D1F] focus:border-[#386BE5] focus:outline-none"
                        />
                      </label>
                    </div>
                  </div>

                  <textarea
                    id="codemode-script-editor"
                    rows={11}
                    spellCheck={false}
                    value={codeScript}
                    onChange={(e) => {
                      setCodeScript(e.target.value);
                      setCodeDirty(true);
                    }}
                    onKeyDown={(e) => {
                      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                        e.preventDefault();
                        void handleRunCode();
                      }
                    }}
                    className="w-full rounded border border-[#CAD0D9] bg-[#FAFAFB] p-3 font-mono text-xs leading-relaxed text-[#1C1D1F] focus:border-[#386BE5] focus:bg-[#FFFFFF] focus:outline-none focus:ring-2 focus:ring-[#386BE5]/20"
                  />

                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-mono text-[10.5px] text-[#707781]">
                      Ctrl+Enter to execute inside VM sandbox
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleRunCode()}
                      disabled={codeRunning}
                      className="inline-flex items-center gap-2 rounded bg-[#1F2125] px-4 py-2 font-mono text-[11px] font-medium uppercase tracking-[0.05em] text-[#FFFFFF] transition hover:bg-[#111315] disabled:opacity-55"
                    >
                      {codeRunning ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Play className="h-3.5 w-3.5" />
                      )}
                      {codeRunning ? 'Running…' : 'Run Code'}
                    </button>
                  </div>
                </div>
              </div>

              <div className="space-y-4 p-4 sm:p-6">
                {codeError && (
                  <ErrorBanner message={codeError} onDismiss={() => setCodeError(null)} />
                )}

                {!codeResult && !codeRunning && (
                  <div className="flex min-h-[260px] flex-col items-center justify-center rounded border border-dashed border-[#CAD0D9] bg-[#FAFAFB] p-8 text-center">
                    <Code2 className="mb-2 h-5 w-5 text-[#707781]" />
                    <div className="text-sm font-medium text-[#1C1D1F]">Code Mode Runner</div>
                    <p className="mt-1 max-w-sm text-xs text-[#707781]">
                      Chain multiple <code className="font-mono text-[#1C1D1F]">site.*</code> tool
                      calls inside the isolated VM and return distilled JSON.
                    </p>
                  </div>
                )}

                {codeRunning && (
                  <div className="flex min-h-[220px] flex-col items-center justify-center">
                    <Loader2 className="mb-2 h-6 w-6 animate-spin text-[#386BE5]" />
                    <div className="font-mono text-xs text-[#505967]">Executing script…</div>
                  </div>
                )}

                {codeResult && !codeRunning && (
                  <div className="space-y-4">
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E4E7EC] pb-3">
                      <span
                        className={cn(
                          'inline-flex items-center gap-1.5 font-mono text-xs font-medium',
                          codeResult.ok ? 'text-[#166534]' : 'text-[#9F1239]',
                        )}
                      >
                        {codeResult.ok ? (
                          <CheckCircle2 className="h-3.5 w-3.5 text-[#16A34A]" />
                        ) : (
                          <XCircle className="h-3.5 w-3.5 text-[#DC2626]" />
                        )}
                        {codeResult.ok ? 'Succeeded' : 'Failed'}
                      </span>
                      <div className="flex items-center gap-3 font-mono text-[11px] text-[#707781]">
                        <span>{formatDuration(codeResult.durationMs)}</span>
                        <span>
                          {codeResult.toolCalls.length} tool call
                          {codeResult.toolCalls.length === 1 ? '' : 's'}
                        </span>
                      </div>
                    </div>

                    {!codeResult.ok && codeResult.error && (
                      <ErrorBanner title="Sandbox error" message={codeResult.error} />
                    )}

                    {codeResult.toolCalls.length > 0 && (
                      <div className="space-y-2">
                        <div className="eyebrow-mono">Tool Calls Timeline</div>
                        <div className="flex flex-wrap gap-1.5">
                          {codeResult.toolCalls.map((call, idx) => (
                            <span
                              key={`${call.toolName}-${idx}`}
                              className="inline-flex items-center gap-1.5 rounded border border-[#E4E7EC] bg-[#FAFAFB] px-2 py-1 font-mono text-[11px] text-[#1C1D1F]"
                            >
                              <span>{call.toolName}</span>
                              <span className="text-[#707781]">{formatDuration(call.durationMs)}</span>
                              {call.healed && <span className="text-[#2458B3]">healed</span>}
                            </span>
                          ))}
                        </div>
                      </div>
                    )}

                    {codeResult.logs.length > 0 && (
                      <div className="space-y-1.5">
                        <div className="eyebrow-mono">Console Output</div>
                        <pre className="max-h-36 overflow-auto rounded border border-[#E4E7EC] bg-[#FAFAFB] p-3 font-mono text-[11px] text-[#1C1D1F]">
                          {codeResult.logs.join('\n')}
                        </pre>
                      </div>
                    )}

                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between">
                        <span className="eyebrow-mono">Return Value</span>
                        <CopyButton
                          text={JSON.stringify(codeResult.result ?? null, null, 2)}
                          label="Copy"
                          size="xs"
                        />
                      </div>
                      <pre className="max-h-72 overflow-auto rounded border border-[#E4E7EC] bg-[#FAFAFB] p-3 font-mono text-[11px] leading-relaxed text-[#1C1D1F]">
                        {JSON.stringify(codeResult.result ?? null, null, 2)}
                      </pre>
                    </div>
                  </div>
                )}
              </div>
            </div>
          ) : stageView === 'snippet' ? (
            <div className="space-y-3 p-4 sm:p-6 lg:p-7">
              <div className="flex flex-wrap items-center justify-end gap-2">
                <a
                  href={openApiUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 rounded border border-[#CAD0D9] bg-[#FFFFFF] px-2.5 py-1 font-mono text-[10.5px] text-[#2458B3] hover:border-[#386BE5]"
                >
                  OpenAPI JSON
                  <ExternalLink className="h-3 w-3" />
                </a>
                <CopyButton text={snippetContent} label="Copy snippet" size="xs" />
              </div>

              <pre className="max-h-[420px] overflow-auto rounded border border-[#E4E7EC] bg-[#FAFAFB] p-4 font-mono text-[11.5px] leading-relaxed text-[#1C1D1F]">
                {snippetContent}
              </pre>

              <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-[#E4E7EC] bg-[#FAFAFB] px-3.5 py-2.5">
                <div className="min-w-0 font-mono text-[11px] text-[#505967]">
                  <span className="font-medium text-[#1C1D1F]">Instant CLI: </span>
                  <span className="break-all text-[#2458B3]">{instantCliCommand}</span>
                </div>
                <CopyButton text={instantCliCommand} label="Copy CLI" size="xs" />
              </div>
            </div>
          ) : !result && !running ? (
            <div className="flex min-h-[340px] flex-col items-center justify-center p-8 text-center">
              <div className="mb-3 flex h-10 w-10 items-center justify-center rounded border border-[#E4E7EC] bg-[#FAFAFB] text-[#505967]">
                <Play className="h-4 w-4" />
              </div>
              <p className="text-xs text-[#707781]">
                Press <span className="font-mono text-[#1C1D1F]">Invoke Tool</span> (⌘↵) to run{' '}
                <code className="font-mono text-[#1C1D1F]">{activeTool?.name}</code>.
              </p>
            </div>
          ) : running ? (
            <div className="flex min-h-[320px] flex-col items-center justify-center p-8">
              <Loader2 className="mb-2.5 h-5 w-5 animate-spin text-[#386BE5]" />
              <div className="font-mono text-xs text-[#505967]">
                Running {activeTool?.name}…
              </div>
            </div>
          ) : result && !result.ok && rows.length === 0 ? (
            <div className="space-y-4 p-4 sm:p-6 lg:p-7">
              <ErrorBanner
                title="Extraction failed"
                message={result.error ?? result.validation.issues.join('; ') ?? 'Unknown failure'}
              />
              {result.validation.issues.length > 0 && (
                <div className="rounded border border-[#E4E7EC] bg-[#FAFAFB] p-4">
                  <div className="eyebrow-mono mb-2">Validation Issues</div>
                  <ul className="space-y-1 font-mono text-xs text-[#505967]">
                    {result.validation.issues.map((issue, idx) => (
                      <li key={idx}>• {issue}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          ) : stageView === 'json' ? (
            <div className="p-4 sm:p-6 lg:p-7">
              <pre className="max-h-[560px] overflow-auto rounded border border-[#E4E7EC] bg-[#FAFAFB] p-4 font-mono text-[11.5px] leading-relaxed text-[#1C1D1F]">
                {JSON.stringify(result?.data, null, 2)}
              </pre>
            </div>
          ) : (
            <div className="w-full overflow-x-auto px-4 sm:px-6 lg:px-7">
              {rows.length === 0 ? (
                <div className="py-12 text-center font-mono text-xs text-[#707781]">
                  0 rows returned.
                </div>
              ) : (
                <table className="w-full border-collapse text-left">
                  <thead>
                    <tr className="border-b border-[#E4E7EC]">
                      <th className="w-10 py-3 pr-3 font-mono text-[10px] font-medium uppercase tracking-[0.08em] text-[#707781]">
                        No.
                      </th>
                      {columns.map((col) => (
                        <th
                          key={col}
                          className="whitespace-nowrap py-3 pr-4 font-mono text-[10px] font-medium uppercase tracking-[0.08em] text-[#707781]"
                        >
                          {col}
                        </th>
                      ))}
                      {siteDetailTool &&
                        (activeTool?.kind === 'collection' || activeTool?.kind === 'search') && (
                          <th className="sticky right-0 bg-[#FFFFFF] py-3 pl-3 pr-1 text-right font-mono text-[10px] font-medium uppercase tracking-[0.08em] text-[#707781]">
                            Detail
                          </th>
                        )}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#EEEFF1]">
                    {rows.map((row, idx) => {
                      const rowDetailUrl =
                        siteDetailTool &&
                        (activeTool?.kind === 'collection' || activeTool?.kind === 'search')
                          ? typeof row.url === 'string' && /^https?:\/\//i.test(row.url.trim())
                            ? row.url.trim()
                            : Object.values(row).find(
                                (v): v is string =>
                                  typeof v === 'string' && /^https?:\/\//i.test(v.trim()),
                              )
                          : undefined;
                      return (
                        <tr key={idx} className="transition hover:bg-[#FAFAFB]">
                          <td className="py-3.5 pr-3 align-top font-mono text-[11px] text-[#949BA5]">
                            {String(idx + 1).padStart(2, '0')}
                          </td>
                          {columns.map((col) => (
                            <td key={col} className="py-3.5 pr-4 align-top">
                              {renderCellValue(row[col])}
                            </td>
                          ))}
                          {siteDetailTool &&
                            (activeTool?.kind === 'collection' || activeTool?.kind === 'search') && (
                              <td className="sticky right-0 bg-[#FFFFFF] py-3.5 pl-3 pr-1 text-right align-top">
                                {rowDetailUrl ? (
                                  <button
                                    type="button"
                                    onClick={() => void handleInspectDetailUrl(rowDetailUrl)}
                                    className="inline-flex items-center gap-1 whitespace-nowrap rounded border border-[#CAD0D9] bg-[#FFFFFF] px-2 py-1 font-mono text-[10.5px] font-medium text-[#1C1D1F] transition-colors duration-75 hover:border-[#386BE5] hover:bg-[#EDF2FF] hover:text-[#2458B3]"
                                  >
                                    Inspect
                                    <ArrowRight className="h-3 w-3" />
                                  </button>
                                ) : (
                                  <span className="font-mono text-[10px] text-[#949BA5]">—</span>
                                )}
                              </td>
                            )}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>
          )}
        </div>
      </section>
    </div>
  );
};
