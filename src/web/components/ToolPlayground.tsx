import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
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
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
  SlidersHorizontal,
  Sparkles,
  X,
  XCircle,
} from 'lucide-react';
import { commandLine, npxCommand } from '../../shared/commands';
import { PRICE_TEXT_RE } from '../../shared/prices';
import { effectOf } from '../../shared/requests';
import { branchName, branchTools } from '../../shared/siteTree';
import type {
  ActionRequest,
  CodeModeExecuteResult,
  ExecutionResult,
  ExitUse,
  ProxyProblem,
  SiteBlueprint,
  SiteBranch,
  ToolSpec,
} from '../../shared/types';
import {
  api,
  buildCurlSnippet,
  buildDefaultMcpConfigs,
  type McpConfigResponse,
} from '../api/client';
import { RequestCard } from './RequestCard';
import {
  CanaryBadge,
  cn,
  CopyButton,
  EmptyState,
  ErrorBanner,
  formatDuration,
  Modal,
  TierBadge,
  ToolModeBadges,
} from './ui';

interface ToolPlaygroundProps {
  site: SiteBlueprint | null;
  requestedTool?: { toolName: string; nonce: number } | null;
  onRequestedToolShown: () => void;
  contentChangeSignal?: { siteSlug: string; toolName?: string; nonce: number } | null;
  requests: ActionRequest[];
  onRequestsChanged: () => Promise<unknown>;
  onAsked: (request: ActionRequest) => void;
  onSiteUpdated: (site: SiteBlueprint) => void;
  onOpenDiscover: () => void;
  onJumpToHealLog?: () => void;
}

type StageView = 'table' | 'json' | 'code' | 'snippet';
type SnippetTab = 'curl' | 'claude' | 'cursor' | 'antigravity' | 'openapi';

const playgroundLastToolBySite = new Map<string, string>();
const playgroundLastResultByKey = new Map<string, ExecutionResult>();
const playgroundLastParamsByKey = new Map<string, Record<string, string | boolean>>();
const playgroundDiscoveredItemsBySite = new Map<string, Array<{ title: string; url: string }>>();
const playgroundLastVersionBySite = new Map<string, number>();

function buildToolCacheKey(slug: string, toolName: string): string {
  return `${slug}::${toolName}`;
}

function invalidateSiteResultsCache(slug: string): void {
  const prefix = `${slug}::`;
  for (const key of Array.from(playgroundLastResultByKey.keys())) {
    if (key.startsWith(prefix)) {
      playgroundLastResultByKey.delete(key);
    }
  }
}

const EXIT_PROBLEMS: Record<ProxyProblem, string> = {
  refused: 'refused the connection',
  timeout: 'did not answer',
  login: 'refused the login',
  unreachable: 'could not reach the site',
  dropped: 'dropped the connection',
};

function describeExits(exits: ExitUse[]): string {
  const [{ proxy, problem }] = exits;
  if (exits.length === 1 && !problem && proxy !== 'direct') return `via ${proxy}`;
  return exits
    .map((exit) => {
      const label = exit.proxy.replaceAll(' ', '\u00a0');
      return exit.problem ? `${label} ${EXIT_PROBLEMS[exit.problem]}` : label;
    })
    .join(' → ');
}

function formatFetchedTime(iso?: string): string | null {
  if (!iso) return null;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toLocaleTimeString([], {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function buildDefaultParamValues(tool: ToolSpec): Record<string, string | boolean> {
  const defaults: Record<string, string | boolean> = {};
  for (const p of tool.params) {
    if (p.type === 'boolean') {
      defaults[p.name] = Boolean(p.defaultValue ?? false);
    } else if (p.defaultValue !== undefined) {
      defaults[p.name] = String(p.defaultValue);
    } else {
      defaults[p.name] = '';
    }
  }
  return defaults;
}

function restoreParamValues(slug: string, tool: ToolSpec): Record<string, string | boolean> {
  const values = buildDefaultParamValues(tool);
  const saved = playgroundLastParamsByKey.get(buildToolCacheKey(slug, tool.name)) ?? {};
  for (const { name } of tool.params) {
    if (name in saved) values[name] = saved[name];
  }
  return values;
}

function coerceToolParams(
  tool: ToolSpec,
  values: Record<string, string | boolean>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const p of tool.params) {
    const raw = values[p.name];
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
}

function shortKindTag(tool: ToolSpec): string {
  if (tool.sourceMode === 'json_api') return tool.isGraphql ? 'GQL' : 'API';
  if (tool.kind === 'collection') return 'COL';
  if (tool.kind === 'search') return 'SRCH';
  if (tool.kind === 'detail') return 'DTL';
  if (tool.kind === 'action') return 'ACT';
  return 'META';
}

function mayRunAlone(tool: ToolSpec): boolean {
  return tool.kind !== 'action' && effectOf(tool) === 'reads';
}

function opensPages(tool: ToolSpec): boolean {
  return tool.kind === 'detail' && tool.params.some(({ name }) => name === 'url');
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

function renderCellValue(
  val: unknown,
  options?: {
    cellKey?: string;
    expanded?: boolean;
    onToggleExpand?: (key: string) => void;
    isDescription?: boolean;
    isDetailView?: boolean;
  },
): React.ReactNode {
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
  if (/^[$€£¥]\s?\d/.test(str) || PRICE_TEXT_RE.test(str)) {
    return <span className="whitespace-nowrap font-mono text-[12.5px] font-medium text-[#1C1D1F]">{str}</span>;
  }
  if (str.length <= 28) {
    return <span className="whitespace-nowrap text-[13px] text-[#1C1D1F]">{str}</span>;
  }
  const canExpand =
    str.length > 120 && Boolean(options?.cellKey && options?.onToggleExpand);
  const isExpanded = Boolean(canExpand && options?.expanded);
  const widthClass = isExpanded
    ? options?.isDetailView
      ? 'max-w-none'
      : 'max-w-[560px]'
    : 'max-w-[300px]';
  return (
    <div
      className={cn(
        'min-w-[180px] text-[12.5px] leading-relaxed text-[#505967]',
        widthClass,
      )}
    >
      <span className={cn(isExpanded ? 'whitespace-pre-wrap break-words' : 'break-words')}>
        {canExpand && !isExpanded ? `${str.slice(0, 120)}…` : str}
      </span>
      {canExpand && options?.cellKey && options?.onToggleExpand && (
        <button
          type="button"
          aria-expanded={isExpanded}
          onClick={() => options.onToggleExpand?.(options.cellKey!)}
          className="ml-1.5 inline font-mono text-[10.5px] text-[#2458B3] hover:underline"
        >
          {isExpanded ? 'Collapse' : 'Expand'}
        </button>
      )}
    </div>
  );
}

export const ToolPlayground: React.FC<ToolPlaygroundProps> = ({
  site,
  requestedTool,
  onRequestedToolShown,
  contentChangeSignal,
  requests,
  onRequestsChanged,
  onAsked,
  onSiteUpdated,
  onOpenDiscover,
  onJumpToHealLog,
}) => {
  const [stageView, setStageView] = useState<StageView>('table');
  const [selectedToolName, setSelectedToolName] = useState<string>(() => {
    if (!site) return '';
    if (requestedTool && site.tools.some((t) => t.name === requestedTool.toolName)) {
      return requestedTool.toolName;
    }
    const remembered = playgroundLastToolBySite.get(site.slug);
    if (remembered && site.tools.some((t) => t.name === remembered)) {
      return remembered;
    }
    return site.tools[0]?.name ?? '';
  });
  const [paramValues, setParamValues] = useState<Record<string, string | boolean>>({});
  const [skipHealing, setSkipHealing] = useState(false);
  const [skipCache, setSkipCache] = useState(false);
  const [autoRunOnOpen, setAutoRunOnOpen] = useState(true);
  const [expandedCells, setExpandedCells] = useState<Set<string>>(() => new Set());
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<ExecutionResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [askedId, setAskedId] = useState<string | null>(null);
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
  const [discoveredItems, setDiscoveredItems] = useState<Array<{ title: string; url: string }>>(
    () => (site ? playgroundDiscoveredItemsBySite.get(site.slug) ?? [] : []),
  );
  const [loadingDiscoveredItems, setLoadingDiscoveredItems] = useState(false);
  const skipNextAutoRunRef = useRef(false);
  const runSeqRef = useRef(0);
  const filterDebounceRef = useRef<number | null>(null);
  const siteRef = useRef(site);
  siteRef.current = site;
  const activeToolRef = useRef<ToolSpec | null>(null);
  const skipHealingRef = useRef(skipHealing);
  skipHealingRef.current = skipHealing;
  const skipCacheRef = useRef(skipCache);
  skipCacheRef.current = skipCache;
  const autoRunOnOpenRef = useRef(autoRunOnOpen);
  autoRunOnOpenRef.current = autoRunOnOpen;

  const questionRef = useRef<HTMLDivElement>(null);
  const refreshRef = useRef<HTMLButtonElement>(null);
  const asked = requests.find(({ id }) => id === askedId);
  const isAsking = asked !== undefined;

  useEffect(() => {
    if (!isAsking) return;
    questionRef.current?.focus({ preventScroll: true });
    return () => refreshRef.current?.focus();
  }, [isAsking]);

  const activeToolIndex = useMemo(() => {
    if (!site || site.tools.length === 0) return -1;
    const idx = site.tools.findIndex((t) => t.name === selectedToolName);
    return idx >= 0 ? idx : 0;
  }, [site, selectedToolName]);

  const activeTool: ToolSpec | null =
    site && activeToolIndex >= 0 ? site.tools[activeToolIndex] : null;
  activeToolRef.current = activeTool;

  const siteDetailTool: ToolSpec | null = useMemo(() => {
    if (!site) return null;
    return site.tools.find(opensPages) ?? null;
  }, [site]);

  const linkedCollectionTool: ToolSpec | null = useMemo(() => {
    if (!site || !activeTool || !opensPages(activeTool)) return null;
    const readingTools = site.tools.filter((t) => effectOf(t) === 'reads');
    if (activeTool.sourceCollectionTool) {
      const explicit = readingTools.find((t) => t.name === activeTool.sourceCollectionTool);
      if (explicit) return explicit;
    }
    return readingTools.find((t) => t.kind === 'collection') ?? null;
  }, [site, activeTool]);

  const clearPendingFilterDebounce = () => {
    if (filterDebounceRef.current !== null) {
      window.clearTimeout(filterDebounceRef.current);
      filterDebounceRef.current = null;
    }
  };

  useEffect(() => {
    return () => {
      clearPendingFilterDebounce();
      runSeqRef.current++;
    };
  }, []);

  const captureCollectionItems = (slug: string, data: unknown) => {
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
      playgroundDiscoveredItemsBySite.set(slug, items);
      setDiscoveredItems(items);
    }
  };

  const executeToolRun = async (
    targetSite: SiteBlueprint,
    targetTool: ToolSpec,
    paramsToSend: Record<string, unknown>,
    opts: { skipHealing: boolean; skipCache: boolean; dryRun?: boolean; switchToTable?: boolean; acceptChange?: boolean },
  ) => {
    clearPendingFilterDebounce();
    const seq = ++runSeqRef.current;
    setRunning(true);
    setError(null);
    if (opts.switchToTable && (stageView === 'snippet' || stageView === 'code')) {
      setStageView('table');
    }
    const hasCache = (targetTool.cacheTtlSeconds ?? 0) > 0;
    try {
      const res = await api.invokeTool(targetSite.slug, targetTool.name, {
        params: paramsToSend,
        skipHealing: opts.skipHealing,
        disableLlm: true,
        ...(opts.dryRun !== undefined ? { dryRun: opts.dryRun } : {}),
        ...(hasCache && opts.skipCache ? { skipCache: true } : {}),
        acceptChange: opts.acceptChange,
      });
      if (seq !== runSeqRef.current) return;
      if ('request' in res) {
        onAsked(res.request);
        setAskedId(res.request.id);
        return;
      }
      playgroundLastResultByKey.set(buildToolCacheKey(targetSite.slug, targetTool.name), res);
      setResult(res);
      if (res.ok && (targetTool.kind === 'collection' || targetTool.kind === 'search')) {
        captureCollectionItems(targetSite.slug, res.data);
      }
      if (!opts.dryRun) {
        try {
          const refreshed = await api.getSite(targetSite.slug);
          if (seq === runSeqRef.current) {
            onSiteUpdated(refreshed);
          }
        } catch {
          void 0;
        }
      }
    } catch (err) {
      if (seq !== runSeqRef.current) return;
      setError(err instanceof Error ? err.message : 'Tool invocation failed');
    } finally {
      if (seq === runSeqRef.current) {
        setRunning(false);
      }
    }
  };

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
      setDiscoveredItems([]);
      return;
    }
    const remembered = playgroundLastToolBySite.get(site.slug);
    const nextTool =
      remembered && site.tools.some((t) => t.name === remembered)
        ? remembered
        : site.tools[0]?.name ?? '';
    setSelectedToolName(nextTool);
    setOpenApiJson(null);
    setSdkText(null);
    setCodeResult(null);
    setCodeError(null);
    setCodeDirty(false);
    setDiscoveredItems(playgroundDiscoveredItemsBySite.get(site.slug) ?? []);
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
      playgroundLastToolBySite.set(site.slug, requestedTool.toolName);
      setSelectedToolName(requestedTool.toolName);
      setStageView('table');
    }
    onRequestedToolShown();
  }, [requestedTool?.nonce, site?.slug]);

  useEffect(() => {
    setExpandedCells(new Set());
  }, [site?.slug, activeTool?.name, result]);

  const handleToggleExpandCell = (key: string) => {
    setExpandedCells((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  };

  useEffect(() => {
    if (!contentChangeSignal) return;
    if (contentChangeSignal.toolName) {
      playgroundLastResultByKey.delete(
        buildToolCacheKey(contentChangeSignal.siteSlug, contentChangeSignal.toolName),
      );
    } else {
      invalidateSiteResultsCache(contentChangeSignal.siteSlug);
    }
    const currentSite = siteRef.current;
    const currentTool = activeToolRef.current;
    if (
      currentSite &&
      currentTool &&
      currentSite.slug === contentChangeSignal.siteSlug &&
      (!contentChangeSignal.toolName || currentTool.name === contentChangeSignal.toolName) &&
      mayRunAlone(currentTool) &&
      autoRunOnOpenRef.current
    ) {
      void executeToolRun(
        currentSite,
        currentTool,
        coerceToolParams(currentTool, paramValues),
        {
          skipHealing: skipHealingRef.current,
          skipCache: true,
          dryRun: true,
        },
      );
    }
  }, [contentChangeSignal?.nonce]);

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

  useLayoutEffect(() => {
    setParamValues(site && activeTool ? restoreParamValues(site.slug, activeTool) : {});
  }, [site?.slug, activeTool?.name, site?.version]);

  useEffect(() => {
    clearPendingFilterDebounce();
    const currentSite = siteRef.current;
    const currentTool = activeToolRef.current;
    if (!currentSite || !currentTool) {
      setResult(null);
      setError(null);
      if (!codeDirty) setCodeScript(buildCodeModeStarter(null));
      return;
    }

    const prevVersion = playgroundLastVersionBySite.get(currentSite.slug);
    if (prevVersion !== undefined && prevVersion !== currentSite.version) {
      invalidateSiteResultsCache(currentSite.slug);
    }
    playgroundLastVersionBySite.set(currentSite.slug, currentSite.version);

    playgroundLastToolBySite.set(currentSite.slug, currentTool.name);
    if (!codeDirty) {
      setCodeScript(buildCodeModeStarter(currentTool));
    }

    if (skipNextAutoRunRef.current) {
      skipNextAutoRunRef.current = false;
      return;
    }

    const key = buildToolCacheKey(currentSite.slug, currentTool.name);
    setSkipCache(false);
    setError(null);
    setExpandedCells(new Set());
    const cachedResult = playgroundLastResultByKey.get(key) ?? null;
    setResult(cachedResult);

    if (mayRunAlone(currentTool) && autoRunOnOpenRef.current && cachedResult === null) {
      const coerced = coerceToolParams(currentTool, restoreParamValues(currentSite.slug, currentTool));
      void executeToolRun(currentSite, currentTool, coerced, {
        skipHealing: skipHealingRef.current,
        skipCache: false,
        dryRun: true,
      });
    }
  }, [site?.slug, activeTool?.name, site?.version]);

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
    if (!activeTool) return {};
    return coerceToolParams(activeTool, paramValues);
  }, [activeTool, paramValues]);

  const hasActiveFilters = useMemo(() => {
    if (!activeTool) return false;
    const defaults = buildDefaultParamValues(activeTool);
    return activeTool.params.some((p) => {
      const curr = paramValues[p.name];
      const def = defaults[p.name];
      return String(curr ?? '') !== String(def ?? '');
    });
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

  const handleLoadCollectionItems = async () => {
    if (!site || !linkedCollectionTool) return;
    setLoadingDiscoveredItems(true);
    setError(null);
    try {
      const res = await api.invokeTool(site.slug, linkedCollectionTool.name, {
        params: {},
        skipHealing,
        disableLlm: true,
      });
      if (!('request' in res) && res.ok) {
        captureCollectionItems(site.slug, res.data);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load items');
    } finally {
      setLoadingDiscoveredItems(false);
    }
  };

  const handleInspectDetailUrl = async (targetUrl: string) => {
    if (!site || !siteDetailTool) return;
    const nextValues: Record<string, string | boolean> = {
      ...buildDefaultParamValues(siteDetailTool),
      query: '',
      url: targetUrl,
    };
    const key = buildToolCacheKey(site.slug, siteDetailTool.name);
    playgroundLastParamsByKey.set(key, nextValues);
    playgroundLastToolBySite.set(site.slug, siteDetailTool.name);
    if (activeTool?.name !== siteDetailTool.name) {
      skipNextAutoRunRef.current = true;
      setSelectedToolName(siteDetailTool.name);
    }
    setStageView('table');
    setParamValues(nextValues);
    await executeToolRun(site, siteDetailTool, { url: targetUrl }, {
      skipHealing,
      skipCache: false,
      switchToTable: true,
    });
  };

  const handleRefresh = async () => {
    if (!site || !activeTool) return;
    playgroundLastParamsByKey.set(
      buildToolCacheKey(site.slug, activeTool.name),
      paramValues,
    );
    await executeToolRun(site, activeTool, typedParams, {
      skipHealing,
      skipCache,
      dryRun: false,
      switchToTable: true,
    });
  };

  const handleAccept = () =>
    site &&
    activeTool &&
    executeToolRun(site, activeTool, typedParams, { skipHealing, skipCache, dryRun: false, acceptChange: true });

  const updateFilterValue = (paramName: string, nextVal: string | boolean) => {
    if (!site || !activeTool) return;
    const next: Record<string, string | boolean> = { ...paramValues, [paramName]: nextVal };
    if (activeTool.kind === 'detail' && typeof nextVal === 'string') {
      if (paramName === 'query' && nextVal.trim().length > 0) {
        next.url = '';
      } else if (paramName === 'url' && nextVal.trim().length > 0) {
        next.query = '';
      }
    }
    setParamValues(next);
    playgroundLastParamsByKey.set(buildToolCacheKey(site.slug, activeTool.name), next);

    clearPendingFilterDebounce();
    if (mayRunAlone(activeTool) && (stageView === 'table' || stageView === 'json')) {
      const targetSite = site;
      const targetTool = activeTool;
      filterDebounceRef.current = window.setTimeout(() => {
        filterDebounceRef.current = null;
        void executeToolRun(targetSite, targetTool, coerceToolParams(targetTool, next), {
          skipHealing: skipHealingRef.current,
          skipCache: skipCacheRef.current,
        });
      }, 400);
    }
  };

  const handleClearFilters = () => {
    if (!site || !activeTool) return;
    const defaults = buildDefaultParamValues(activeTool);
    setParamValues(defaults);
    playgroundLastParamsByKey.set(buildToolCacheKey(site.slug, activeTool.name), defaults);
    if (mayRunAlone(activeTool)) {
      void executeToolRun(site, activeTool, coerceToolParams(activeTool, defaults), {
        skipHealing,
        skipCache,
      });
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

  const branchGroups = (site.tree ?? [])
    .map((branch) => ({ branch, tools: branchTools(site, branch) }))
    .filter(({ tools }) => tools.length > 0);
  const toolGroups: Array<{ branch?: SiteBranch; tools: ToolSpec[] }> = branchGroups.some(
    ({ branch }) => branch.parentId,
  )
    ? branchGroups
    : [{ tools: site.tools }];
  const toolOrder = toolGroups.flatMap(({ tools }) => tools);

  const effectiveMcp =
    mcpConfig ??
    buildDefaultMcpConfigs(
      site.slug,
      window.location.origin,
      site.url,
      site.mcpCodeMode ? 'code' : undefined,
    );
  const instantCliCommand = commandLine(
    effectiveMcp.instantCommand ??
      npxCommand(['mcp', site.url]) ?? { command: 'unlatch', args: ['mcp', site.url] },
  );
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
    <div className="flex min-h-full w-full min-w-0 flex-col lg:grid lg:h-full lg:min-h-0 lg:grid-cols-[248px_1fr]">
      <section className="instrument-deck flex min-w-0 flex-col border-b lg:min-h-0 lg:border-b-0 lg:border-r">
        <div className="flex items-center justify-between gap-2 border-b border-[#E4E7EC] px-4 py-3">
          <span className="eyebrow-mono">
            Tools · {String(site.tools.length).padStart(2, '0')}
          </span>
          <span className="font-mono text-[10px] text-[#707781]">
            v{site.version}
          </span>
        </div>

        <div className="min-h-0 flex-1 divide-y divide-[#EEEFF1] overflow-y-auto">
          {toolGroups.map(({ branch, tools }) => (
            <div key={branch?.id ?? site.id} className="divide-y divide-[#EEEFF1]">
              {branch && (
                <h2 className="flex items-baseline justify-between gap-2 bg-[#F3F4F5] px-4 py-1.5 font-mono text-[10.5px] text-[#505967]">
                  <span className="min-w-0 [overflow-wrap:anywhere]">{branchName(branch)}</span>
                  {!branch.enabled && <span className="shrink-0 text-[#92400E]">Off for agents</span>}
                </h2>
              )}
              {tools.map((tool) => {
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
                      'relative flex w-full items-center justify-between gap-2 px-4 py-2.5 text-left transition-colors duration-75 focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#386BE5]/60',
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
                    {tool.needsLook && (
                      <AlertTriangle aria-label="Needs a look" className="ml-auto h-3.5 w-3.5 shrink-0 text-[#D97706]" />
                    )}
                    <span className="shrink-0 font-mono text-[10px] tracking-[0.06em] text-[#707781]">
                      {String(toolOrder.indexOf(tool) + 1).padStart(2, '0')} · {shortKindTag(tool)}
                    </span>
                  </button>
                );
              })}
            </div>
          ))}
        </div>

        <div className="shrink-0 space-y-2 border-t border-[#E4E7EC] px-4 py-3">
          <label
            title="Runs once on first open, then only when the blueprint version or Watchdog-monitored content changes"
            className="flex cursor-pointer items-center justify-between gap-2 text-xs text-[#505967]"
          >
            <span className="inline-flex items-center gap-1.5">
              <Play className="h-3.5 w-3.5 text-[#505967]" />
              Auto-run on change
            </span>
            <input
              type="checkbox"
              checked={autoRunOnOpen}
              onChange={(e) => setAutoRunOnOpen(e.target.checked)}
              className="h-3.5 w-3.5 rounded border-[#CAD0D9] accent-[#1F2125]"
            />
          </label>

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
                      ? result.cached
                        ? 'bg-[#949BA5]'
                        : result.ok
                          ? 'bg-[#16A34A]'
                          : 'bg-[#DC2626]'
                      : 'bg-[#386BE5]',
                  )}
                />
                {result
                  ? result.cached
                    ? `Cached Snapshot · ${formatDuration(result.durationMs)}`
                    : result.ok
                      ? `Success · ${formatDuration(result.durationMs)}`
                      : `Failed · ${result.statusCode ? `HTTP ${result.statusCode}` : 'err'}`
                  : 'Ready'}
              </span>
              {result?.cached && (
                <span className="font-mono text-[10px] text-[#505967]">
                  Cached ({Math.max(0, Math.round(result.cacheAgeMs ?? 0))}ms old)
                </span>
              )}
              {result?.exits && (
                <span className="max-w-[320px] font-mono text-[10px] text-[#505967] [overflow-wrap:anywhere]">
                  {describeExits(result.exits)}
                </span>
              )}
              {result?.executedAt && formatFetchedTime(result.executedAt) && (
                <span className="font-mono text-[10px] text-[#707781]">
                  {result.ok ? 'Read from the site' : 'Tried at'} {formatFetchedTime(result.trust?.readAt ?? result.executedAt)}
                  {result.cached ? ' · from cache' : ''}
                </span>
              )}
              {result?.trust && (
                <span
                  className={cn(
                    'max-w-[320px] font-mono text-[10px]',
                    result.trust.certainty === 'high' ? 'text-[#505967]' : 'text-[#B45309]',
                  )}
                >
                  Certainty: {result.trust.certainty}. {result.trust.reasons.join(' ')}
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
              {result && result.itemCount > 0 && result.itemCount < 8 && (
                <span className="font-mono text-[10px] text-[#B45309]">
                  Small sample (&lt; 8)
                </span>
              )}
              {result?.pagesFetched && (result.pagesFetched > 1 || result.hasMorePages) && (
                <span className="font-mono text-[10px] text-[#2458B3]">
                  {result.pagesFetched} {result.pagesFetched === 1 ? 'page' : 'pages'} fetched
                  {result.hasMorePages ? ' · the site has more' : ''}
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

            <div className="flex items-center">
              <button
                ref={refreshRef}
                type="button"
                disabled={running || !activeTool}
                onClick={() => void handleRefresh()}
                className="inline-flex h-[34px] items-center gap-1.5 rounded bg-[#1F2125] px-3 font-mono text-[11px] font-medium uppercase tracking-[0.05em] text-[#FFFFFF] transition-colors duration-75 hover:bg-[#111315] focus:outline-none focus:ring-2 focus:ring-[#386BE5]/40 disabled:opacity-60"
              >
                <RefreshCw className={cn('h-3.5 w-3.5', running && 'animate-spin')} />
                <span>Refresh</span>
              </button>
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

        {(stageView === 'table' || stageView === 'json') &&
          activeTool &&
          activeTool.params.length > 0 && (
            <div
              aria-label="Filters"
              className="flex flex-wrap items-center gap-2 border-b border-[#E4E7EC] bg-[#FAFAFB] px-4 py-2 sm:px-6 lg:px-7"
            >
              <span className="inline-flex shrink-0 items-center gap-1.5 font-mono text-[10px] font-medium uppercase tracking-[0.07em] text-[#707781]">
                <SlidersHorizontal className="h-3 w-3" />
                Filters
              </span>

              {linkedCollectionTool && (
                <div className="flex min-w-0 items-center">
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
                      className="h-[30px] max-w-[240px] rounded border border-[#CAD0D9] bg-[#FFFFFF] px-2 font-mono text-[11.5px] text-[#1C1D1F] focus:border-[#386BE5] focus:outline-none focus:ring-2 focus:ring-[#386BE5]/20"
                    >
                      <option value="">
                        Pick item ({discoveredItems.length})…
                      </option>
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
                      className="inline-flex h-[30px] items-center gap-1.5 rounded border border-[#CAD0D9] bg-[#FFFFFF] px-2.5 font-mono text-[10.5px] font-medium text-[#2458B3] transition-colors duration-75 hover:border-[#386BE5] hover:bg-[#EDF2FF] disabled:opacity-50"
                    >
                      {loadingDiscoveredItems && <Loader2 className="h-3 w-3 animate-spin" />}
                      Load items
                    </button>
                  )}
                </div>
              )}

              {activeTool.params.map((p) => {
                const isSearchLike = p.name === 'query' || p.name === 'q' || p.name === 'search';
                const isNumber = p.type === 'number';
                const isUrl = p.name === 'url';

                if (p.type === 'boolean') {
                  return (
                    <label
                      key={p.name}
                      htmlFor={`param-${p.name}`}
                      className="inline-flex h-[30px] cursor-pointer items-center gap-1.5 rounded border border-[#CAD0D9] bg-[#FFFFFF] px-2.5 font-mono text-[11px] text-[#505967]"
                    >
                      <input
                        id={`param-${p.name}`}
                        type="checkbox"
                        checked={Boolean(paramValues[p.name])}
                        onChange={(e) => updateFilterValue(p.name, e.target.checked)}
                        className="h-3.5 w-3.5 rounded border-[#CAD0D9] accent-[#1F2125]"
                      />
                      <span>{p.name}</span>
                    </label>
                  );
                }

                return (
                  <div
                    key={p.name}
                    className={cn(
                      'flex h-[30px] min-w-0 items-center overflow-hidden rounded border border-[#CAD0D9] bg-[#FFFFFF] focus-within:border-[#386BE5] focus-within:ring-2 focus-within:ring-[#386BE5]/20',
                      isSearchLike
                        ? 'min-w-[160px] flex-1 max-w-[260px]'
                        : isUrl
                          ? 'min-w-[180px] flex-1 max-w-[320px]'
                          : isNumber
                            ? 'w-[126px] shrink-0'
                            : 'min-w-[140px] max-w-[210px]',
                    )}
                  >
                    <label
                      htmlFor={`param-${p.name}`}
                      title={p.description}
                      className="flex h-full shrink-0 items-center border-r border-[#EEEFF1] bg-[#FAFAFB] px-2 font-mono text-[10px] font-medium uppercase tracking-[0.05em] text-[#707781]"
                    >
                      {isSearchLike ? (
                        <Search className="h-3 w-3" />
                      ) : (
                        <>
                          {p.name}
                          {p.required && <span className="ml-0.5 text-[#DC2626]">*</span>}
                        </>
                      )}
                    </label>
                    <input
                      id={`param-${p.name}`}
                      aria-label={p.name}
                      type={isNumber ? 'number' : 'text'}
                      value={String(paramValues[p.name] ?? '')}
                      onChange={(e) => updateFilterValue(p.name, e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          void handleRefresh();
                        }
                      }}
                      placeholder={
                        isSearchLike
                          ? activeTool.kind === 'detail'
                            ? 'Find item by name…'
                            : 'Filter rows…'
                          : p.defaultValue !== undefined
                            ? String(p.defaultValue)
                            : p.name === 'limit'
                              ? 'All'
                              : isUrl && activeTool.kind === 'detail'
                                ? 'Direct URL…'
                                : p.type
                      }
                      className="h-full w-full min-w-0 bg-transparent px-2 font-mono text-[11.5px] text-[#1C1D1F] placeholder:text-[#949BA5] focus:outline-none"
                    />
                  </div>
                );
              })}

              {hasActiveFilters && (
                <button
                  type="button"
                  onClick={handleClearFilters}
                  className="inline-flex h-[30px] items-center gap-1 rounded px-2 font-mono text-[10.5px] text-[#707781] transition-colors duration-75 hover:bg-[#EEEFF1] hover:text-[#1C1D1F]"
                >
                  <X className="h-3 w-3" />
                  Clear
                </button>
              )}

              {activeToolHasCache && (
                <span className="ml-auto hidden font-mono text-[10px] text-[#2458B3] sm:inline">
                  TTL {activeTool.cacheTtlSeconds}s
                </span>
              )}
            </div>
          )}

        <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
          {error && (
            <div className="border-b border-[#E4E7EC] px-4 py-3 sm:px-6 lg:px-7">
              <ErrorBanner message={error} onDismiss={() => setError(null)} />
            </div>
          )}

          {result?.fallbackUsed && (
            <div className="flex flex-wrap items-start justify-between gap-3 border-b border-amber-500/35 bg-amber-500/10 px-4 py-3 sm:px-6 lg:px-7">
              <div className="flex min-w-0 items-start gap-2.5">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" />
                <div className="min-w-0">
                  <div className="text-xs font-medium text-amber-900">
                    Source Fallback Active
                  </div>
                  <p className="mt-0.5 text-[11px] text-amber-800">
                    Primary JSON API tool{' '}
                    <code className="font-mono">{result.fallbackFromTool ?? activeTool?.name}</code>{' '}
                    fell back to DOM HTML extraction. Output came from HTML fallback, not direct JSON.
                  </p>
                </div>
              </div>
            </div>
          )}

          {result?.errorKind === 'auth_expired' && (
            <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[#F59E0B]/35 bg-[#FFFBEB] px-4 py-3 sm:px-6 lg:px-7">
              <div className="flex min-w-0 items-start gap-2.5">
                <KeyRound className="mt-0.5 h-4 w-4 shrink-0 text-[#D97706]" />
                <div className="min-w-0">
                  <div className="text-xs font-medium text-[#92400E]">
                    Session expired — re-authenticate via{' '}
                    <code className="font-mono">unlatch login {site.slug}</code>
                  </div>
                  <p className="mt-0.5 text-[11px] text-[#92400E]/85">
                    Your blueprint was preserved untouched. Refresh cookies in your encrypted local
                    Session Vault and retry.
                  </p>
                </div>
              </div>
              <CopyButton text={`unlatch login ${site.slug}`} label="Copy login command" size="xs" />
            </div>
          )}

          {result?.warning && (
            <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[#F59E0B]/35 bg-[#FFFBEB] px-4 py-3 sm:px-6 lg:px-7">
              <div className="flex min-w-0 items-start gap-2.5">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[#D97706]" />
                <div className="min-w-0">
                  <div className="text-xs font-medium text-[#92400E]">Needs a look</div>
                  <p className="mt-0.5 text-[11px] text-[#92400E]/90 [overflow-wrap:anywhere]">{result.warning}</p>
                </div>
              </div>
              <button
                type="button"
                disabled={running}
                onClick={() => void handleAccept()}
                className="inline-flex shrink-0 items-center rounded border border-[#D97706]/40 bg-[#FFFFFF] px-2.5 py-1.5 font-mono text-[10.5px] font-medium uppercase tracking-[0.04em] text-[#92400E] hover:bg-[#FEF3C7] disabled:opacity-60"
              >
                This is right
              </button>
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
                Press <span className="font-mono text-[#1C1D1F]">Refresh</span> to run{' '}
                <code className="font-mono text-[#1C1D1F]">{activeTool?.name}</code>.
              </p>
            </div>
          ) : !result && running ? (
            <div className="flex min-h-[320px] flex-col items-center justify-center p-8">
              <Loader2 className="mb-2.5 h-5 w-5 animate-spin text-[#386BE5]" />
              <div className="font-mono text-xs text-[#505967]">
                Loading {activeTool?.name}…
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
            <div
              className={cn(
                'p-4 transition-opacity sm:p-6 lg:p-7',
                running && 'opacity-60',
              )}
            >
              <pre className="max-h-[560px] overflow-auto rounded border border-[#E4E7EC] bg-[#FAFAFB] p-4 font-mono text-[11.5px] leading-relaxed text-[#1C1D1F]">
                {JSON.stringify(result?.data, null, 2)}
              </pre>
            </div>
          ) : (
            <div
              className={cn(
                'w-full overflow-x-auto px-4 transition-opacity sm:px-6 lg:px-7',
                running && 'opacity-60',
              )}
            >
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
                          {columns.map((col) => {
                            const cellKey = `${idx}:${col}`;
                            return (
                              <td key={col} className="py-3.5 pr-4 align-top">
                                {renderCellValue(row[col], {
                                  cellKey,
                                  expanded: expandedCells.has(cellKey),
                                  onToggleExpand: handleToggleExpandCell,
                                  isDescription: col.toLowerCase().includes('desc'),
                                  isDetailView: activeTool?.kind === 'detail',
                                })}
                              </td>
                            );
                          })}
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

      {asked && (
        <Modal
          open
          onClose={() => setAskedId(null)}
          title={asked.state === 'waiting' ? 'Send this?' : `Request ${asked.id}`}
        >
          <div ref={questionRef} tabIndex={-1} className="focus:outline-none">
            <RequestCard
              request={asked}
              onChanged={onRequestsChanged}
              onAnswered={(answer) => answer === 'decline' && setAskedId(null)}
            />
          </div>
        </Modal>
      )}
    </div>
  );
};
