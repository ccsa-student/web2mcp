import React, { useCallback, useEffect, useState } from 'react';
import {
  Braces,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Code2,
  Cpu,
  Crosshair,
  Database,
  Edit3,
  KeyRound,
  Layers,
  Loader2,
  Package,
  Plus,
  Radio,
  RefreshCw,
  Save,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  Trash2,
  Zap,
} from 'lucide-react';
import type {
  CapturedApiEndpoint,
  ExtractionStrategy,
  FieldRecipe,
  HealPolicy,
  SessionStatus,
  SiteBlueprint,
  ToolKind,
  ToolSpec,
  ValueType,
} from '../../shared/types';
import { api } from '../api/client';
import { ExportPackageModal } from './ExportPackageModal';
import { VisualFieldPickerModal } from './VisualFieldPickerModal';
import {
  cn,
  ConfirmDialog,
  CopyButton,
  EmptyState,
  ErrorBanner,
  formatRelativeTime,
  Modal,
  SectionHeader,
  StatusBadge,
  ToolModeBadges,
  ValueTypeBadge,
} from './ui';

interface BlueprintInspectorProps {
  site: SiteBlueprint | null;
  onSiteUpdated: (site: SiteBlueprint) => void;
  onSiteDeleted: (slug: string) => void;
  onToast: (tone: 'success' | 'error' | 'info' | 'warning', title: string, desc?: string) => void;
  onOpenDiscover: () => void;
}

interface DraftField {
  name: string;
  description: string;
  selector: string;
  attribute: string;
  strategy: ExtractionStrategy;
  valueType: ValueType;
  required: boolean;
  fallbackSelectors: string;
}

function emptyDraftField(): DraftField {
  return {
    name: '',
    description: '',
    selector: '',
    attribute: '',
    strategy: 'css',
    valueType: 'text',
    required: true,
    fallbackSelectors: '',
  };
}

export const BlueprintInspector: React.FC<BlueprintInspectorProps> = ({
  site,
  onSiteUpdated,
  onSiteDeleted,
  onToast,
  onOpenDiscover,
}) => {
  const [expandedTools, setExpandedTools] = useState<Set<string>>(new Set());
  const [editingMeta, setEditingMeta] = useState(false);
  const [metaName, setMetaName] = useState('');
  const [metaDesc, setMetaDesc] = useState('');
  const [metaAllowLocal, setMetaAllowLocal] = useState(true);
  const [savingMeta, setSavingMeta] = useState(false);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [promotingUrl, setPromotingUrl] = useState<string | null>(null);
  const [promoteError, setPromoteError] = useState<string | null>(null);

  const [session, setSession] = useState<SessionStatus | null>(null);
  const [loadingSession, setLoadingSession] = useState(false);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [confirmClearSession, setConfirmClearSession] = useState(false);
  const [clearingSession, setClearingSession] = useState(false);

  const [toolToDelete, setToolToDelete] = useState<string | null>(null);
  const [confirmDeleteSite, setConfirmDeleteSite] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const [showAddTool, setShowAddTool] = useState(false);
  const [showPicker, setShowPicker] = useState(false);
  const [pickerInitialToolName, setPickerInitialToolName] = useState<string | undefined>(undefined);
  const [showExport, setShowExport] = useState(false);
  const [togglingCodeMode, setTogglingCodeMode] = useState(false);
  const [updatingHealPolicy, setUpdatingHealPolicy] = useState(false);
  const [toolCacheDrafts, setToolCacheDrafts] = useState<Record<string, string>>({});
  const [savingToolCacheId, setSavingToolCacheId] = useState<string | null>(null);
  const [toolName, setToolName] = useState('');
  const [toolDesc, setToolDesc] = useState('');
  const [toolKind, setToolKind] = useState<ToolKind>('collection');
  const [toolUrlTemplate, setToolUrlTemplate] = useState('');
  const [toolContainer, setToolContainer] = useState('');
  const [toolCacheTtl, setToolCacheTtl] = useState('0');
  const [toolFields, setToolFields] = useState<DraftField[]>([emptyDraftField()]);
  const [savingTool, setSavingTool] = useState(false);

  const loadSession = useCallback(async (slug: string) => {
    setLoadingSession(true);
    setSessionError(null);
    try {
      const next = await api.getSiteSession(slug);
      setSession(next);
    } catch (err) {
      setSession(null);
      setSessionError(err instanceof Error ? err.message : 'Unable to check session status');
    } finally {
      setLoadingSession(false);
    }
  }, []);

  useEffect(() => {
    if (!site) return;
    setMetaName(site.name);
    setMetaDesc(site.description);
    setMetaAllowLocal(Boolean(site.allowLocalhost));
    setExpandedTools(new Set(site.tools.slice(0, 2).map((t) => t.id)));
    setToolUrlTemplate(site.url);
    setToolCacheDrafts(
      Object.fromEntries(site.tools.map((t) => [t.id, String(t.cacheTtlSeconds ?? 0)])),
    );
    setError(null);
    setPromoteError(null);
    setPromotingUrl(null);
    setConfirmClearSession(false);
    void loadSession(site.slug);
  }, [site?.slug, loadSession]);

  if (!site) {
    return (
      <EmptyState
        icon={<Layers className="h-5 w-5" />}
        title="No site blueprint selected"
        description="Select a registered site from the sidebar or discover a new website to inspect its extraction recipes and semantic fingerprints."
        action={
          <button
            type="button"
            onClick={onOpenDiscover}
            className="rounded-md bg-[#1F2125] px-3.5 py-2 text-xs font-semibold text-white hover:bg-[#111315]"
          >
            Discover Site
          </button>
        }
      />
    );
  }

  const toggleTool = (id: string) => {
    setExpandedTools((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleSaveMeta = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingMeta(true);
    setError(null);
    try {
      const updated = await api.updateSite(site.slug, {
        name: metaName.trim() || site.name,
        description: metaDesc.trim(),
        allowLocalhost: metaAllowLocal,
      });
      onSiteUpdated(updated);
      setEditingMeta(false);
      onToast('success', 'Site metadata saved');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update site metadata');
    } finally {
      setSavingMeta(false);
    }
  };

  const handleToggleCodeMode = async () => {
    setTogglingCodeMode(true);
    setError(null);
    const next = !site.mcpCodeMode;
    try {
      const updated = await api.patchSite(site.slug, { mcpCodeMode: next });
      onSiteUpdated(updated);
      onToast(
        'success',
        next ? 'MCP Code Mode enabled' : 'MCP Code Mode disabled',
        `/${updated.slug} now exposes ${next ? 'describe_tools + execute_code' : 'individual tools'}.`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to toggle MCP Code Mode';
      setError(msg);
      onToast('error', 'Code Mode update failed', msg);
    } finally {
      setTogglingCodeMode(false);
    }
  };

  const handleHealPolicyChange = async (policy: HealPolicy) => {
    const current: HealPolicy = site.healPolicy ?? 'auto';
    if (policy === current) return;
    setUpdatingHealPolicy(true);
    setError(null);
    try {
      const updated = await api.updateSite(site.slug, { healPolicy: policy });
      onSiteUpdated(updated);
      const labels: Record<HealPolicy, string> = {
        auto: 'Auto-Heal',
        propose: 'Propose Only',
        off: 'Off',
      };
      onToast(
        'success',
        `Heal Policy: ${labels[policy]}`,
        policy === 'propose'
          ? 'Repairs will wait for your approval in Self-Heal Log.'
          : policy === 'off'
            ? 'Automatic self-healing is disabled for this site.'
            : 'Canary-verified repairs will apply automatically.',
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to update Heal Policy';
      setError(msg);
      onToast('error', 'Heal Policy update failed', msg);
    } finally {
      setUpdatingHealPolicy(false);
    }
  };

  const handleSaveToolCacheTtl = async (tool: ToolSpec) => {
    const raw = toolCacheDrafts[tool.id] ?? String(tool.cacheTtlSeconds ?? 0);
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > 3600) {
      const msg = 'Cache TTL must be a number between 0 and 3600 seconds.';
      setError(msg);
      onToast('error', 'Invalid Cache TTL', msg);
      return;
    }
    const clamped = Math.round(parsed);
    setSavingToolCacheId(tool.id);
    setError(null);
    try {
      const updatedTool: ToolSpec = {
        ...tool,
        cacheTtlSeconds: clamped,
      };
      const updated = await api.saveTool(
        site.slug,
        updatedTool,
        clamped > 0
          ? `Set cache TTL for ${tool.name} to ${clamped}s`
          : `Disabled response caching for ${tool.name}`,
      );
      onSiteUpdated(updated);
      setToolCacheDrafts((prev) => ({ ...prev, [tool.id]: String(clamped) }));
      onToast(
        'success',
        clamped > 0 ? `Cache set to ${clamped}s` : 'Response cache disabled',
        `Updated ${tool.name} (v${updated.version}).`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to update Cache TTL';
      setError(msg);
      onToast('error', 'Cache TTL update failed', msg);
    } finally {
      setSavingToolCacheId(null);
    }
  };

  const handleClearSession = async () => {
    setClearingSession(true);
    setSessionError(null);
    try {
      await api.deleteSiteSession(site.slug);
      setConfirmClearSession(false);
      setSession({ hasSession: false });
      onToast('success', 'Saved session cleared', `Removed stored cookies for ${site.slug}.`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to clear session';
      setSessionError(msg);
      onToast('error', 'Failed to clear session', msg);
    } finally {
      setClearingSession(false);
    }
  };

  const isEndpointPromoted = (endpoint: CapturedApiEndpoint): boolean =>
    site.tools.some((t) => {
      if (t.sourceMode !== 'json_api' || t.urlTemplate !== endpoint.url) return false;
      if (endpoint.isGraphql) {
        if (!t.isGraphql) return false;
        if (endpoint.graphqlOperationName) {
          const tplOp =
            t.requestBodyTemplate && typeof t.requestBodyTemplate.operationName === 'string'
              ? t.requestBodyTemplate.operationName
              : undefined;
          if (tplOp) return tplOp === endpoint.graphqlOperationName;
        }
        return true;
      }
      return t.method.toUpperCase() === endpoint.method.toUpperCase();
    });

  const handlePromoteApi = async (endpoint: CapturedApiEndpoint) => {
    const apiUrl = endpoint.url;
    const key = `${endpoint.method.toUpperCase()}:${apiUrl}:${endpoint.graphqlOperationName ?? ''}`;
    setPromotingUrl(key);
    setPromoteError(null);
    try {
      const updated = await api.promoteCapturedApi(site.slug, { apiUrl });
      onSiteUpdated(updated);
      const promotedTool = updated.tools.find(
        (t) =>
          t.sourceMode === 'json_api' &&
          t.urlTemplate === apiUrl &&
          (endpoint.isGraphql ? Boolean(t.isGraphql) : t.method.toUpperCase() === endpoint.method.toUpperCase()),
      );
      if (promotedTool) {
        setExpandedTools((prev) => new Set([...prev, promotedTool.id]));
      }
      onToast(
        'success',
        promotedTool ? `Promoted "${promotedTool.name}"` : 'Promoted to Direct API Tool',
        apiUrl,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to promote captured API';
      setPromoteError(msg);
      onToast('error', 'Promotion failed', msg);
    } finally {
      setPromotingUrl(null);
    }
  };

  const handleRunHealthCheck = async () => {
    setChecking(true);
    setError(null);
    try {
      const check = await api.checkSite(site.slug);
      const updated = await api.getSite(site.slug);
      onSiteUpdated(updated);
      onToast(
        check.status === 'healthy' || check.status === 'healed' ? 'success' : 'warning',
        `Health check: ${check.status}`,
        check.healedAny
          ? 'One or more drifted tools were auto-healed.'
          : `Checked ${check.toolResults.length} tools in ${check.durationMs}ms.`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Health check failed');
    } finally {
      setChecking(false);
    }
  };

  const handleDeleteTool = async () => {
    if (!toolToDelete) return;
    setDeleting(true);
    try {
      const updated = await api.deleteTool(site.slug, toolToDelete);
      onSiteUpdated(updated);
      onToast('success', `Removed tool "${toolToDelete}"`);
      setToolToDelete(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete tool');
    } finally {
      setDeleting(false);
    }
  };

  const handleDeleteSite = async () => {
    setDeleting(true);
    try {
      await api.deleteSite(site.slug);
      onSiteDeleted(site.slug);
      onToast('success', `Deleted site "${site.name}"`);
      setConfirmDeleteSite(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete site');
    } finally {
      setDeleting(false);
    }
  };

  const handleCreateCustomTool = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = toolName
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, '_')
      .replace(/^_+|_+$/g, '');
    if (!cleanName) {
      setError('Tool name is required (letters, numbers, underscores).');
      return;
    }
    const validFields: FieldRecipe[] = toolFields
      .filter((f) => f.name.trim() && f.selector.trim())
      .map((f) => {
        const cleanFieldName = f.name.trim().replace(/\s+/g, '_');
        return {
          name: cleanFieldName,
          description: f.description.trim() || `Extracted ${cleanFieldName}`,
          strategy: f.strategy,
          selector: f.selector.trim(),
          attribute: f.attribute.trim() || undefined,
          fallbackSelectors: f.fallbackSelectors
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
          valueType: f.valueType,
          required: f.required,
          fingerprint: {
            valueType: f.valueType,
            lengthMin: 1,
            lengthMax: 240,
            lengthAvg: 32,
            semanticTokens: cleanFieldName.split('_').filter(Boolean),
            preferredTags: [],
            attributeHints: f.attribute.trim() ? [f.attribute.trim()] : [],
            structuralDepth: 2,
            sampleValues: [],
          },
        };
      });

    if (validFields.length === 0) {
      setError('Add at least one field recipe with a name and CSS selector.');
      return;
    }

    const parsedCacheTtl = Number(toolCacheTtl || '0');
    if (!Number.isFinite(parsedCacheTtl) || parsedCacheTtl < 0 || parsedCacheTtl > 3600) {
      setError('Cache TTL must be between 0 and 3600 seconds.');
      return;
    }
    const clampedCacheTtl = Math.round(parsedCacheTtl);

    const newTool: ToolSpec = {
      id: `custom-${cleanName}-${Date.now()}`,
      name: cleanName,
      description: toolDesc.trim() || `Custom extraction tool for ${site.name}`,
      kind: toolKind,
      method: 'GET',
      urlTemplate: toolUrlTemplate.trim() || site.url,
      containerSelector: toolContainer.trim() || undefined,
      minItems: toolKind === 'collection' ? 1 : undefined,
      ...(clampedCacheTtl > 0 ? { cacheTtlSeconds: clampedCacheTtl } : {}),
      params: [],
      fields: validFields,
    };

    setSavingTool(true);
    setError(null);
    try {
      const updated = await api.saveTool(site.slug, newTool, `Added custom tool ${cleanName}`);
      onSiteUpdated(updated);
      setShowAddTool(false);
      setToolName('');
      setToolDesc('');
      setToolContainer('');
      setToolCacheTtl('0');
      setToolFields([emptyDraftField()]);
      setExpandedTools((prev) => new Set([...prev, newTool.id]));
      setToolCacheDrafts((prev) => ({ ...prev, [newTool.id]: String(clampedCacheTtl) }));
      onToast('success', `Custom tool "${cleanName}" saved`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save custom tool');
    } finally {
      setSavingTool(false);
    }
  };

  return (
    <div className="space-y-6">
      <SectionHeader
        title={`${site.name} — Blueprint`}
        subtitle={`Version v${site.version} · ${site.tools.length} tools · Updated ${new Date(site.updatedAt).toLocaleString()}`}
        actions={
          <>
            <button
              type="button"
              onClick={() => void handleRunHealthCheck()}
              disabled={checking}
              className="inline-flex items-center gap-1.5 rounded-md border border-[#CAD0D9] bg-[#FFFFFF] px-3 py-1.5 text-xs font-medium text-[#1C1D1F] transition hover:bg-[#F3F4F5] disabled:opacity-50"
            >
              <RefreshCw className={cn('h-3.5 w-3.5', checking && 'animate-spin')} />
              Run Health Check
            </button>
            <button
              type="button"
              onClick={() => {
                setPickerInitialToolName(undefined);
                setShowPicker(true);
              }}
              className="inline-flex items-center gap-1.5 rounded-md border border-[#CAD0D9] bg-[#FFFFFF] px-3 py-1.5 text-xs font-medium text-[#1C1D1F] transition hover:bg-[#F3F4F5]"
            >
              <Crosshair className="h-3.5 w-3.5 text-emerald-600" />
              Visual Field Picker
            </button>
            <button
              type="button"
              onClick={() => setShowExport(true)}
              className="inline-flex items-center gap-1.5 rounded-md border border-[#CAD0D9] bg-[#FFFFFF] px-3 py-1.5 text-xs font-medium text-[#1C1D1F] transition hover:bg-[#F3F4F5]"
            >
              <Package className="h-3.5 w-3.5 text-sky-600" />
              Export Standalone MCP
            </button>
            <button
              type="button"
              onClick={() => setShowAddTool(true)}
              className="inline-flex items-center gap-1.5 rounded-md bg-[#1F2125] px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-[#111315]"
            >
              <Plus className="h-3.5 w-3.5" />
              Add Custom Tool
            </button>
          </>
        }
      />

      {error && <ErrorBanner message={error} onDismiss={() => setError(null)} />}

      <div className="rounded-md border border-[#E4E7EC] bg-[#FFFFFF] p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-semibold text-[#1C1D1F]">{site.name}</h2>
              <StatusBadge status={site.status} />
              <span className="rounded bg-[#FFFFFF] px-1.5 py-0.5 font-mono text-[10px] text-[#505967]">
                v{site.version}
              </span>
              {site.allowLocalhost && (
                <span className="rounded border border-amber-500/25 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[10px] text-amber-800">
                  localhost allowed
                </span>
              )}
              {(site.useHeadless || site.renderedWithHeadless) && (
                <span className="inline-flex items-center gap-1 rounded border border-[#386BE5]/30 bg-[#EDF2FF] px-1.5 py-0.5 font-mono text-[10px] text-[#2458B3]">
                  <Cpu className="h-3 w-3" /> Headless JS
                </span>
              )}
              {site.requiresAuth && (
                <span className="inline-flex items-center gap-1 rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[10px] text-amber-800">
                  <KeyRound className="h-3 w-3" /> Auth Required
                </span>
              )}
              {site.mcpCodeMode && (
                <span className="inline-flex items-center gap-1 rounded border border-[#386BE5]/35 bg-[#EDF2FF] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[#2458B3]">
                  <Code2 className="h-3 w-3" /> Code Mode
                </span>
              )}
              {site.healPolicy === 'propose' && (
                <span className="inline-flex items-center gap-1 rounded border border-amber-500/35 bg-amber-500/15 px-1.5 py-0.5 font-mono text-[10px] font-medium text-amber-800">
                  <ShieldAlert className="h-3 w-3" /> Propose Only
                </span>
              )}
              {site.healPolicy === 'off' && (
                <span className="inline-flex items-center gap-1 rounded border border-zinc-300/90 bg-[#FFFFFF] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[#505967]">
                  Heal Off
                </span>
              )}
            </div>
            <div className="mt-1 break-all font-mono text-xs text-[#707781]">{site.url}</div>
            {site.description && <p className="mt-1.5 break-words text-xs text-[#707781]">{site.description}</p>}
            {site.lastError && (
              <div className="mt-2 break-words rounded border border-rose-500/25 bg-rose-500/10 px-2.5 py-1.5 font-mono text-[11px] text-rose-700">
                Last error: {site.lastError}
              </div>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setEditingMeta((v) => !v)}
              className="inline-flex items-center gap-1 rounded-md border border-[#CAD0D9] bg-[#FFFFFF] px-2.5 py-1.5 text-xs text-[#1C1D1F] hover:bg-[#F3F4F5]"
            >
              <Edit3 className="h-3.5 w-3.5" /> Edit
            </button>
            <button
              type="button"
              onClick={() => setConfirmDeleteSite(true)}
              className="inline-flex items-center gap-1 rounded-md border border-rose-500/30 bg-rose-500/10 px-2.5 py-1.5 text-xs text-rose-700 hover:bg-rose-500/20"
            >
              <Trash2 className="h-3.5 w-3.5" /> Delete Site
            </button>
          </div>
        </div>

        {editingMeta && (
          <form
            onSubmit={handleSaveMeta}
            className="mt-4 space-y-3 border-t border-[#E4E7EC] pt-4"
          >
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-xs font-medium text-[#707781]">Display Name</label>
                <input
                  type="text"
                  value={metaName}
                  onChange={(e) => setMetaName(e.target.value)}
                  className="w-full rounded-md border border-[#CAD0D9] bg-[#FAFAFB] px-3 py-1.5 text-xs text-[#1C1D1F] focus:border-[#386BE5] focus:outline-none"
                />
              </div>
              <div className="flex items-end">
                <label className="flex cursor-pointer items-center gap-2 rounded-md border border-[#E4E7EC] bg-[#FAFAFB] px-3 py-2 text-xs text-[#505967]">
                  <input
                    type="checkbox"
                    checked={metaAllowLocal}
                    onChange={(e) => setMetaAllowLocal(e.target.checked)}
                    className="h-3.5 w-3.5 rounded border-zinc-300/90 bg-[#FFFFFF] text-emerald-500"
                  />
                  Allow localhost / loopback targets
                </label>
              </div>
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-[#707781]">Description</label>
              <textarea
                rows={2}
                value={metaDesc}
                onChange={(e) => setMetaDesc(e.target.value)}
                className="w-full rounded-md border border-[#CAD0D9] bg-[#FAFAFB] px-3 py-1.5 text-xs text-[#1C1D1F] focus:border-[#386BE5] focus:outline-none"
              />
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setEditingMeta(false)}
                className="rounded-md border border-[#CAD0D9] px-3 py-1.5 text-xs text-[#505967] hover:bg-[#FAFAFB]"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={savingMeta}
                className="inline-flex items-center gap-1.5 rounded-md bg-[#1F2125] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#111315] disabled:opacity-50"
              >
                {savingMeta ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
                Save Changes
              </button>
            </div>
          </form>
        )}

        <div className="mt-4 flex flex-col gap-3 border-t border-zinc-200/75 pt-3.5 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[#1C1D1F]">
                <Code2 className="h-3.5 w-3.5 text-[#386BE5]" />
                MCP Code Mode
              </span>
              <span
                className={cn(
                  'rounded border px-1.5 py-0.5 font-mono text-[9px] font-semibold uppercase',
                  site.mcpCodeMode
                    ? 'border-[#386BE5]/35 bg-[#EDF2FF] text-[#2458B3]'
                    : 'border-[#CAD0D9] bg-[#FFFFFF] text-[#707781]',
                )}
              >
                {site.mcpCodeMode ? 'Enabled' : 'Standard'}
              </span>
            </div>
            <p className="mt-0.5 text-[11px] text-[#707781]">
              Expose compact <code className="font-mono text-[#505967]">describe_tools</code> +{' '}
              <code className="font-mono text-[#505967]">execute_code</code> sandbox instead of
              individual tool schemas.
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={Boolean(site.mcpCodeMode)}
            aria-label="Toggle MCP Code Mode"
            disabled={togglingCodeMode}
            onClick={() => void handleToggleCodeMode()}
            className={cn(
              'relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border transition focus:outline-none focus:ring-2 focus:ring-[#386BE5]/30 disabled:cursor-not-allowed disabled:opacity-50',
              site.mcpCodeMode
                ? 'border-[#1F2125] bg-[#1F2125]'
                : 'border-[#CAD0D9] bg-[#FFFFFF]',
            )}
          >
            <span
              className={cn(
                'inline-block h-4 w-4 rounded-full bg-white shadow transition-transform',
                site.mcpCodeMode ? 'translate-x-5' : 'translate-x-0.5',
              )}
            />
          </button>
        </div>

        <div className="mt-3.5 flex flex-col gap-3 border-t border-zinc-200/75 pt-3.5 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[#1C1D1F]">
                <ShieldCheck className="h-3.5 w-3.5 text-emerald-600" />
                Heal Policy
              </span>
              <span
                className={cn(
                  'rounded border px-1.5 py-0.5 font-mono text-[9px] font-semibold uppercase',
                  (site.healPolicy ?? 'auto') === 'auto'
                    ? 'border-emerald-500/35 bg-emerald-500/15 text-emerald-700'
                    : site.healPolicy === 'propose'
                      ? 'border-amber-500/35 bg-amber-500/15 text-amber-800'
                      : 'border-zinc-300/90 bg-[#FFFFFF] text-[#505967]',
                )}
              >
                {(site.healPolicy ?? 'auto') === 'auto'
                  ? 'Auto-Heal'
                  : site.healPolicy === 'propose'
                    ? 'Propose Only'
                    : 'Off'}
              </span>
            </div>
            <p className="mt-0.5 text-[11px] text-[#707781]">
              Control whether canary-verified repairs apply immediately, wait for approval, or stay disabled.
            </p>
          </div>
          <div
            role="group"
            aria-label="Heal Policy"
            className="inline-flex w-full shrink-0 rounded border border-[#E4E7EC] bg-[#FAFAFB] p-1 sm:w-auto"
          >
            {(
              [
                ['auto', 'Auto-Heal'],
                ['propose', 'Propose Only'],
                ['off', 'Off'],
              ] as const
            ).map(([policy, label]) => {
              const active = (site.healPolicy ?? 'auto') === policy;
              return (
                <button
                  key={policy}
                  type="button"
                  disabled={updatingHealPolicy}
                  aria-pressed={active}
                  onClick={() => void handleHealPolicyChange(policy)}
                  className={cn(
                    'flex-1 whitespace-nowrap rounded-md px-2.5 py-1.5 text-[11px] font-medium transition disabled:cursor-not-allowed disabled:opacity-60 sm:flex-initial',
                    active
                      ? policy === 'auto'
                        ? 'bg-[#1F2125] text-white'
                        : policy === 'propose'
                          ? 'bg-amber-600 text-white'
                          : 'bg-zinc-200/80 text-[#1C1D1F]'
                      : 'text-[#707781] hover:text-[#1C1D1F]',
                  )}
                >
                  {label}
                </button>
              );
            })}
          </div>
        </div>

        {site.structuredData && (
          <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-zinc-200/75 pt-3 text-[11px] text-[#707781]">
            <span className="inline-flex items-center gap-1 font-medium text-[#505967]">
              <Database className="h-3 w-3 text-emerald-600" /> Structured Signals:
            </span>
            <span className="rounded bg-white/72 px-2 py-0.5 font-mono">
              JSON-LD: {site.structuredData.jsonLdCount}
              {site.structuredData.jsonLdTypes.length > 0
                ? ` (${site.structuredData.jsonLdTypes.join(', ')})`
                : ''}
            </span>
            <span className="rounded bg-white/72 px-2 py-0.5 font-mono">
              OG Tags: {Object.keys(site.structuredData.openGraph).length}
            </span>
            {site.structuredData.hasNextData && (
              <span className="rounded border border-sky-500/25 bg-sky-500/10 px-2 py-0.5 font-mono text-sky-700">
                __NEXT_DATA__
              </span>
            )}
            {site.structuredData.hasNuxtData && (
              <span className="rounded border border-emerald-500/25 bg-emerald-500/10 px-2 py-0.5 font-mono text-emerald-700">
                __NUXT__
              </span>
            )}
          </div>
        )}
      </div>

      <div
        className={cn(
          'min-w-0 rounded-md border p-4',
          session?.hasSession
            ? 'border-emerald-500/30 bg-emerald-500/5'
            : site.requiresAuth
              ? 'border-amber-500/30 bg-amber-500/5'
              : 'border-[#E4E7EC] bg-[#FAFAFB]',
        )}
      >
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <KeyRound
                className={cn(
                  'h-4 w-4 shrink-0',
                  session?.hasSession
                    ? 'text-emerald-600'
                    : site.requiresAuth
                      ? 'text-amber-700'
                      : 'text-[#707781]',
                )}
              />
              <h2 className="text-xs font-semibold uppercase tracking-wider text-[#1C1D1F]">
                Session Vault
              </h2>
              {loadingSession ? (
                <span className="inline-flex items-center gap-1 rounded bg-[#FFFFFF] px-2 py-0.5 text-[10px] text-[#707781]">
                  <Loader2 className="h-3 w-3 animate-spin" /> Checking…
                </span>
              ) : session?.hasSession ? (
                <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/15 px-2.5 py-0.5 text-[11px] font-medium text-emerald-700">
                  <ShieldCheck className="h-3 w-3 shrink-0" />
                  Authenticated Session ({session.cookieCount ?? 0}{' '}
                  {(session.cookieCount ?? 0) === 1 ? 'cookie' : 'cookies'})
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 rounded-full border border-[#CAD0D9] bg-[#FFFFFF] px-2.5 py-0.5 text-[11px] font-medium text-[#505967]">
                  No Saved Session
                </span>
              )}
            </div>

            {sessionError && (
              <p className="mt-2 text-[11px] text-rose-700 [overflow-wrap:anywhere]">
                {sessionError}
              </p>
            )}

            {session?.hasSession ? (
              <div className="mt-2 space-y-1.5">
                {session.origins && session.origins.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[11px] text-[#707781]">Origins:</span>
                    {session.origins.map((origin) => (
                      <span
                        key={origin}
                        className="rounded border border-emerald-500/25 bg-white/70 px-2 py-0.5 font-mono text-[10px] text-emerald-800 [overflow-wrap:anywhere]"
                      >
                        {origin}
                      </span>
                    ))}
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-3 text-[11px] text-[#707781]">
                  {session.updatedAt && (
                    <span className="font-mono">Updated {formatRelativeTime(session.updatedAt)}</span>
                  )}
                  {session.expiresAt && (
                    <span className="font-mono">
                      Expires {new Date(session.expiresAt).toLocaleString()}
                    </span>
                  )}
                </div>
              </div>
            ) : (
              <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-[#707781]">
                <span className="inline-flex items-center gap-1">
                  <Terminal className="h-3.5 w-3.5 shrink-0 text-[#707781]" />
                  Authenticate via CLI:
                </span>
                <code className="rounded border border-[#E4E7EC] bg-[#FAFAFB] px-2 py-0.5 font-mono text-[11px] text-emerald-700 [overflow-wrap:anywhere]">
                  web2mcp login {site.slug}
                </code>
                <CopyButton text={`web2mcp login ${site.slug}`} label="Copy CLI" size="xs" />
              </div>
            )}
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void loadSession(site.slug)}
              disabled={loadingSession}
              aria-label="Refresh session status"
              className="inline-flex items-center gap-1 rounded-md border border-[#CAD0D9] bg-[#FFFFFF] px-2.5 py-1.5 text-xs text-[#1C1D1F] hover:bg-[#F3F4F5] disabled:opacity-50"
            >
              <RefreshCw className={cn('h-3.5 w-3.5', loadingSession && 'animate-spin')} />
              Refresh
            </button>
            {session?.hasSession && (
              <button
                type="button"
                onClick={() => setConfirmClearSession(true)}
                disabled={clearingSession}
                className="inline-flex items-center gap-1 rounded-md border border-rose-500/30 bg-rose-500/10 px-2.5 py-1.5 text-xs font-medium text-rose-700 hover:bg-rose-500/20 disabled:opacity-50"
              >
                <Trash2 className="h-3.5 w-3.5" />
                Clear Session
              </button>
            )}
          </div>
        </div>
      </div>

      {site.capturedApis && site.capturedApis.length > 0 && (
        <div className="min-w-0 rounded-md border border-[#E4E7EC] bg-[#FFFFFF] p-4">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Radio className="h-4 w-4 text-sky-600" />
              <h2 className="text-xs font-semibold uppercase tracking-wider text-[#1C1D1F]">
                Captured XHR / JSON APIs
              </h2>
            </div>
            <span className="rounded bg-[#FFFFFF] px-2 py-0.5 font-mono text-[10px] text-[#505967]">
              {site.capturedApis.length} {site.capturedApis.length === 1 ? 'endpoint' : 'endpoints'}
            </span>
          </div>
          {promoteError && (
            <div className="mb-3">
              <ErrorBanner
                title="Promotion failed"
                message={promoteError}
                onDismiss={() => setPromoteError(null)}
              />
            </div>
          )}
          <div className="space-y-2">
            {site.capturedApis.map((endpoint, idx) => {
              const isVerified = endpoint.directHttpVerified === true;
              const isPost = endpoint.method.toUpperCase() === 'POST';
              const isGraphql = Boolean(endpoint.isGraphql);
              const needsSession =
                endpoint.directHttpVerified === false &&
                (endpoint.directHttpStatus === 401 || endpoint.directHttpStatus === 403);
              const isPromoted = isEndpointPromoted(endpoint);
              const promoteKey = `${endpoint.method.toUpperCase()}:${endpoint.url}:${endpoint.graphqlOperationName ?? ''}`;
              const isPromoting = promotingUrl === promoteKey;

              return (
                <div
                  key={`${endpoint.method}-${endpoint.url}-${endpoint.graphqlOperationName ?? idx}`}
                  className="min-w-0 rounded-lg border border-[#E4E7EC] bg-white/70 p-3"
                >
                  <div className="flex flex-col gap-2.5 sm:flex-row sm:items-start sm:justify-between">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={cn(
                            'rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase',
                            isPost
                              ? 'border-amber-500/35 bg-amber-500/10 text-amber-800'
                              : 'border-sky-500/30 bg-sky-500/10 text-sky-700',
                          )}
                        >
                          {endpoint.method}
                        </span>
                        {isGraphql && (
                          <span className="inline-flex max-w-full items-center gap-1 rounded border border-fuchsia-500/35 bg-fuchsia-500/10 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-fuchsia-800 [overflow-wrap:anywhere]">
                            <Braces className="h-2.5 w-2.5 shrink-0" />
                            <span>
                              GraphQL
                              {endpoint.graphqlOperationName ? ` · ${endpoint.graphqlOperationName}` : ''}
                            </span>
                          </span>
                        )}
                        <span
                          className={cn(
                            'rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold',
                            endpoint.statusCode >= 200 && endpoint.statusCode < 300
                              ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700'
                              : 'border-amber-500/30 bg-amber-500/10 text-amber-800',
                          )}
                        >
                          {endpoint.statusCode}
                        </span>
                        {isVerified ? (
                          <span className="inline-flex items-center gap-1 rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700">
                            <CheckCircle2 className="h-3 w-3 shrink-0" />
                            Direct HTTP Verified
                          </span>
                        ) : needsSession ? (
                          <span className="inline-flex items-center gap-1 rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-800">
                            <ShieldAlert className="h-3 w-3 shrink-0" />
                            Needs Browser Session
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 rounded border border-[#CAD0D9] bg-white/72 px-1.5 py-0.5 text-[10px] font-medium text-[#707781]">
                            Unverified
                          </span>
                        )}
                        {endpoint.itemCountHint !== undefined && (
                          <span className="rounded border border-[#386BE5]/25 bg-[#EDF2FF] px-1.5 py-0.5 font-mono text-[10px] text-[#2458B3]">
                            {endpoint.itemCountHint} {endpoint.itemCountHint === 1 ? 'item' : 'items'}
                          </span>
                        )}
                        <span className="font-mono text-[10px] text-[#707781]">
                          {endpoint.contentType.split(';')[0]}
                        </span>
                      </div>
                      <div className="mt-1.5 font-mono text-xs text-[#1C1D1F] [overflow-wrap:anywhere]">
                        {endpoint.url}
                      </div>
                      {endpoint.directHttpReason && !isVerified && (
                        <div className="mt-1 text-[11px] text-[#707781] [overflow-wrap:anywhere]">
                          {endpoint.directHttpReason}
                        </div>
                      )}
                      {endpoint.sampleKeys && endpoint.sampleKeys.length > 0 && (
                        <div className="mt-2 flex flex-wrap items-center gap-1">
                          <span className="mr-1 text-[10px] text-[#707781]">keys:</span>
                          {endpoint.sampleKeys.slice(0, 12).map((key) => (
                            <span
                              key={key}
                              className="rounded border border-[#E4E7EC] bg-[#FFFFFF] px-1.5 py-0.5 font-mono text-[10px] text-emerald-300/90"
                            >
                              {key}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                    <div className="shrink-0">
                      <button
                        type="button"
                        disabled={isPromoted || promotingUrl !== null}
                        onClick={() => void handlePromoteApi(endpoint)}
                        className={cn(
                          'inline-flex w-full items-center justify-center gap-1.5 whitespace-nowrap rounded-md border px-2.5 py-1.5 text-[11px] font-medium transition sm:w-auto',
                          isPromoted
                            ? 'cursor-not-allowed border-emerald-500/25 bg-emerald-500/10 text-emerald-300/90 opacity-80'
                            : 'border-cyan-500/35 bg-cyan-500/10 text-cyan-800 hover:bg-cyan-500/20 disabled:opacity-50',
                        )}
                      >
                        {isPromoting ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : isPromoted ? (
                          <CheckCircle2 className="h-3.5 w-3.5" />
                        ) : (
                          <Zap className="h-3.5 w-3.5" />
                        )}
                        {isPromoted
                          ? 'Promoted'
                          : isPromoting
                            ? 'Promoting…'
                            : 'Promote to Direct API Tool'}
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      <div className="space-y-3">
        {site.tools.map((tool) => {
          const open = expandedTools.has(tool.id);
          return (
            <div
              key={tool.id}
              className="overflow-hidden rounded-md border border-[#E4E7EC] bg-[#FAFAFB]"
            >
              <div className="flex items-center gap-2 px-3 py-3 sm:gap-3 sm:px-4">
                <button
                  type="button"
                  onClick={() => toggleTool(tool.id)}
                  className="flex min-w-0 flex-1 items-center gap-2 text-left sm:gap-2.5"
                >
                  {open ? (
                    <ChevronDown className="h-4 w-4 shrink-0 text-[#707781]" />
                  ) : (
                    <ChevronRight className="h-4 w-4 shrink-0 text-[#707781]" />
                  )}
                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="max-w-full truncate font-mono text-sm font-semibold text-[#1C1D1F]">
                      {tool.name}
                    </span>
                    <ToolModeBadges tool={tool} />
                    {(tool.cacheTtlSeconds ?? 0) > 0 && (
                      <span className="inline-flex items-center gap-1 rounded border border-sky-500/30 bg-sky-500/10 px-1.5 py-0.5 font-mono text-[10px] font-medium text-sky-700">
                        <Clock className="h-2.5 w-2.5 shrink-0" />
                        Cache {tool.cacheTtlSeconds}s
                      </span>
                    )}
                    <span className="rounded border border-[#CAD0D9] bg-[#FFFFFF] px-1.5 py-0.5 font-mono text-[10px] uppercase text-[#505967]">
                      {tool.kind}
                    </span>
                    <span className="text-xs text-[#707781]">
                      {tool.fields.length} {tool.fields.length === 1 ? 'field' : 'fields'}
                    </span>
                    {tool.params.length > 0 && (
                      <span className="text-xs text-[#707781]">
                        · {tool.params.length} {tool.params.length === 1 ? 'param' : 'params'}
                      </span>
                    )}
                  </div>
                </button>
                {tool.sourceMode !== 'json_api' && (
                  <button
                    type="button"
                    onClick={() => {
                      setPickerInitialToolName(tool.name);
                      setShowPicker(true);
                    }}
                    aria-label={`Pick fields for ${tool.name}`}
                    className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[#CAD0D9] bg-white/72 px-2 py-1 text-[11px] font-medium text-[#1C1D1F] transition hover:border-emerald-500/40 hover:bg-[#FAFAFB] hover:text-emerald-700"
                  >
                    <Crosshair className="h-3 w-3" />
                    <span className="hidden sm:inline">Pick Fields</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setToolToDelete(tool.name)}
                  aria-label={`Delete tool ${tool.name}`}
                  className="rounded p-1.5 text-[#707781] transition hover:bg-rose-500/15 hover:text-rose-300"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>

              {open && (
                <div className="space-y-4 border-t border-[#E4E7EC] bg-white/45 p-4">
                  <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                    <div className="rounded-lg border border-[#E4E7EC] bg-white/70 p-3">
                      <div className="text-[10px] font-semibold uppercase tracking-wider text-[#707781]">
                        URL Template
                      </div>
                      <div className="mt-1 break-all font-mono text-xs text-[#1C1D1F]">
                        {tool.urlTemplate}
                      </div>
                    </div>
                    <div className="rounded-lg border border-[#E4E7EC] bg-white/70 p-3">
                      <div className="text-[10px] font-semibold uppercase tracking-wider text-[#707781]">
                        {tool.sourceMode === 'json_api' ? 'Items JSON Path' : 'Container Selector'}
                      </div>
                      <div className="mt-1 font-mono text-xs text-emerald-700 [overflow-wrap:anywhere]">
                        {tool.sourceMode === 'json_api'
                          ? tool.itemsJsonPath || '(root array / object)'
                          : tool.containerSelector || '(document root)'}
                      </div>
                      {tool.containerFallbackSelectors && tool.containerFallbackSelectors.length > 0 && (
                        <div className="mt-1.5 text-[10px] text-[#707781] [overflow-wrap:anywhere]">
                          Fallbacks:{' '}
                          <span className="font-mono text-[#707781]">
                            {tool.containerFallbackSelectors.join(', ')}
                          </span>
                        </div>
                      )}
                    </div>
                  </div>

                  {tool.kind !== 'action' && (
                    <div className="flex flex-col gap-2 rounded-lg border border-[#E4E7EC] bg-white/70 p-3 sm:flex-row sm:items-center sm:justify-between">
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-[#707781]">
                          <Clock className="h-3 w-3 text-sky-600" />
                          Response Cache TTL
                        </div>
                        <p className="mt-0.5 text-[11px] text-[#707781]">
                          Cache successful responses for 0–3600 seconds (0 disables caching).
                        </p>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <label className="sr-only" htmlFor={`cache-ttl-${tool.id}`}>
                          Cache TTL in seconds for {tool.name}
                        </label>
                        <input
                          id={`cache-ttl-${tool.id}`}
                          type="number"
                          min={0}
                          max={3600}
                          step={1}
                          value={toolCacheDrafts[tool.id] ?? String(tool.cacheTtlSeconds ?? 0)}
                          onChange={(e) =>
                            setToolCacheDrafts((prev) => ({ ...prev, [tool.id]: e.target.value }))
                          }
                          className="w-24 rounded-md border border-[#CAD0D9] bg-[#FFFFFF] px-2.5 py-1.5 font-mono text-xs text-[#1C1D1F] focus:border-sky-500 focus:outline-none"
                        />
                        <span className="font-mono text-[11px] text-[#707781]">sec</span>
                        <button
                          type="button"
                          disabled={savingToolCacheId === tool.id}
                          onClick={() => void handleSaveToolCacheTtl(tool)}
                          className="inline-flex items-center gap-1 rounded-md border border-sky-500/35 bg-sky-500/15 px-2.5 py-1.5 text-[11px] font-medium text-sky-800 transition hover:bg-sky-500/25 disabled:opacity-50"
                        >
                          {savingToolCacheId === tool.id ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            <Save className="h-3 w-3" />
                          )}
                          Save TTL
                        </button>
                      </div>
                    </div>
                  )}

                  <div>
                    <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-[#707781]">
                      <Code2 className="h-3.5 w-3.5" />
                      Field Recipes & Semantic Fingerprints
                    </div>
                    <div className="grid grid-cols-1 gap-2.5 lg:grid-cols-2">
                      {tool.fields.map((field) => (
                        <div
                          key={field.name}
                          className="rounded-lg border border-[#E4E7EC] bg-[#FFFFFF] p-3"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-2">
                              <span className="font-mono text-xs font-semibold text-[#1C1D1F]">
                                {field.name}
                              </span>
                              {field.required && (
                                <span className="rounded bg-rose-500/15 px-1 py-0.5 font-mono text-[9px] uppercase text-rose-700">
                                  req
                                </span>
                              )}
                            </div>
                            <div className="flex items-center gap-1.5">
                              <span className="rounded bg-[#FFFFFF] px-1.5 py-0.5 font-mono text-[10px] text-[#505967]">
                                {field.strategy}
                              </span>
                              <ValueTypeBadge type={field.valueType} />
                            </div>
                          </div>

                          <div className="mt-2 space-y-1 font-mono text-[11px]">
                            <div className="break-all text-emerald-700">
                              {field.selector || '(none)'}
                              {field.attribute && (
                                <span className="ml-1.5 text-sky-700">@{field.attribute}</span>
                              )}
                            </div>
                            {field.jsonPath && (
                              <div className="break-all text-[#2458B3]">jsonPath: {field.jsonPath}</div>
                            )}
                            {field.fallbackSelectors.length > 0 && (
                              <div className="break-all text-[10px] text-[#707781]">
                                fallbacks: {field.fallbackSelectors.join(' | ')}
                              </div>
                            )}
                          </div>

                          <div className="mt-2.5 border-t border-[#E4E7EC] pt-2">
                            <div className="mb-1 flex items-center gap-1 text-[10px] font-medium text-[#707781]">
                              <ShieldCheck className="h-3 w-3 text-emerald-500/80" />
                              Fingerprint
                            </div>
                            <div className="flex flex-wrap gap-1">
                              <span className="rounded bg-[#FFFFFF] px-1.5 py-0.5 font-mono text-[10px] text-[#707781]">
                                len {field.fingerprint.lengthMin}–{field.fingerprint.lengthMax}
                              </span>
                              {field.fingerprint.regexHint && (
                                <span className="rounded bg-[#FFFFFF] px-1.5 py-0.5 font-mono text-[10px] text-amber-300/90">
                                  /{field.fingerprint.regexHint}/
                                </span>
                              )}
                              {field.fingerprint.preferredTags.slice(0, 3).map((tag) => (
                                <span
                                  key={tag}
                                  className="rounded bg-[#FFFFFF] px-1.5 py-0.5 font-mono text-[10px] text-sky-300/90"
                                >
                                  &lt;{tag}&gt;
                                </span>
                              ))}
                              {field.fingerprint.semanticTokens.slice(0, 5).map((tok) => (
                                <span
                                  key={tok}
                                  className="rounded border border-[#E4E7EC] bg-[#FFFFFF] px-1.5 py-0.5 font-mono text-[10px] text-[#707781]"
                                >
                                  #{tok}
                                </span>
                              ))}
                            </div>
                            {field.fingerprint.sampleValues.length > 0 && (
                              <div className="mt-1.5 truncate text-[10px] text-[#707781]">
                                samples:{' '}
                                <span className="font-mono text-[#707781]">
                                  {field.fingerprint.sampleValues.slice(0, 2).join(' · ')}
                                </span>
                              </div>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>

      <Modal
        open={showAddTool}
        onClose={() => setShowAddTool(false)}
        title="Add Custom Tool"
        subtitle={`Define a custom extraction recipe on ${site.name}.`}
        maxWidth="max-w-2xl"
      >
        <form onSubmit={handleCreateCustomTool} className="space-y-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-xs font-medium text-[#505967]">
                Tool Name <span className="text-rose-600">*</span>
              </label>
              <input
                type="text"
                required
                value={toolName}
                onChange={(e) => setToolName(e.target.value)}
                placeholder="list_featured_items"
                className="w-full rounded-md border border-[#CAD0D9] bg-[#FAFAFB] px-3 py-2 font-mono text-xs text-[#1C1D1F] focus:border-[#386BE5] focus:outline-none"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-[#505967]">Tool Kind</label>
              <select
                value={toolKind}
                onChange={(e) => setToolKind(e.target.value as ToolKind)}
                className="w-full rounded-md border border-[#CAD0D9] bg-[#FAFAFB] px-3 py-2 text-xs text-[#1C1D1F] focus:border-[#386BE5] focus:outline-none"
              >
                <option value="collection">collection (list/table)</option>
                <option value="detail">detail (single page)</option>
                <option value="search">search</option>
                <option value="structured">structured</option>
                <option value="action">action (browser macro)</option>
              </select>
            </div>
          </div>

          <div>
            <label className="mb-1 block text-xs font-medium text-[#505967]">Description</label>
            <input
              type="text"
              value={toolDesc}
              onChange={(e) => setToolDesc(e.target.value)}
              placeholder="Extracts featured products from the landing page"
              className="w-full rounded-md border border-[#CAD0D9] bg-[#FAFAFB] px-3 py-2 text-xs text-[#1C1D1F] focus:border-[#386BE5] focus:outline-none"
            />
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-xs font-medium text-[#505967]">URL Template</label>
              <input
                type="text"
                required
                value={toolUrlTemplate}
                onChange={(e) => setToolUrlTemplate(e.target.value)}
                placeholder={site.url}
                className="w-full rounded-md border border-[#CAD0D9] bg-[#FAFAFB] px-3 py-2 font-mono text-xs text-[#1C1D1F] focus:border-[#386BE5] focus:outline-none"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-[#505967]">
                Container Selector
              </label>
              <input
                type="text"
                value={toolContainer}
                onChange={(e) => setToolContainer(e.target.value)}
                placeholder=".product-card"
                className="w-full rounded-md border border-[#CAD0D9] bg-[#FAFAFB] px-3 py-2 font-mono text-xs text-[#1C1D1F] focus:border-[#386BE5] focus:outline-none"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label
                htmlFor="custom-tool-cache-ttl"
                className="mb-1 block text-xs font-medium text-[#505967]"
              >
                Cache TTL (seconds)
              </label>
              <input
                id="custom-tool-cache-ttl"
                type="number"
                min={0}
                max={3600}
                step={1}
                value={toolCacheTtl}
                onChange={(e) => setToolCacheTtl(e.target.value)}
                placeholder="0"
                className="w-full rounded-md border border-[#CAD0D9] bg-[#FAFAFB] px-3 py-2 font-mono text-xs text-[#1C1D1F] focus:border-sky-500 focus:outline-none"
              />
              <p className="mt-1 text-[10px] text-[#707781]">
                0 disables caching; max 3600 seconds (1 hour).
              </p>
            </div>
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold uppercase tracking-wider text-[#707781]">
                Field Recipes
              </span>
              <button
                type="button"
                onClick={() => setToolFields((prev) => [...prev, emptyDraftField()])}
                className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium text-emerald-600 hover:bg-[#111315]/10"
              >
                <Plus className="h-3 w-3" /> Add Field
              </button>
            </div>

            {toolFields.map((f, idx) => (
              <div
                key={idx}
                className="space-y-2 rounded border border-[#E4E7EC] bg-[#FAFAFB] p-3"
              >
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                  <input
                    type="text"
                    required
                    value={f.name}
                    onChange={(e) =>
                      setToolFields((prev) =>
                        prev.map((row, i) => (i === idx ? { ...row, name: e.target.value } : row)),
                      )
                    }
                    placeholder="field_name (e.g. title)"
                    className="rounded border border-[#CAD0D9] bg-[#FFFFFF] px-2.5 py-1.5 font-mono text-xs text-[#1C1D1F]"
                  />
                  <input
                    type="text"
                    required
                    value={f.selector}
                    onChange={(e) =>
                      setToolFields((prev) =>
                        prev.map((row, i) =>
                          i === idx ? { ...row, selector: e.target.value } : row,
                        ),
                      )
                    }
                    placeholder="CSS selector (e.g. h2)"
                    className="rounded border border-[#CAD0D9] bg-[#FFFFFF] px-2.5 py-1.5 font-mono text-xs text-[#1C1D1F]"
                  />
                  <input
                    type="text"
                    value={f.attribute}
                    onChange={(e) =>
                      setToolFields((prev) =>
                        prev.map((row, i) =>
                          i === idx ? { ...row, attribute: e.target.value } : row,
                        ),
                      )
                    }
                    placeholder="attr (optional, e.g. href)"
                    className="rounded border border-[#CAD0D9] bg-[#FFFFFF] px-2.5 py-1.5 font-mono text-xs text-[#1C1D1F]"
                  />
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <select
                    value={f.valueType}
                    onChange={(e) =>
                      setToolFields((prev) =>
                        prev.map((row, i) =>
                          i === idx ? { ...row, valueType: e.target.value as ValueType } : row,
                        ),
                      )
                    }
                    className="rounded border border-[#CAD0D9] bg-[#FFFFFF] px-2 py-1 font-mono text-[11px] text-[#1C1D1F]"
                  >
                    <option value="text">text</option>
                    <option value="price">price</option>
                    <option value="url">url</option>
                    <option value="image">image</option>
                    <option value="number">number</option>
                    <option value="date">date</option>
                    <option value="email">email</option>
                    <option value="boolean">boolean</option>
                    <option value="currency">currency</option>
                  </select>
                  <select
                    value={f.strategy}
                    onChange={(e) =>
                      setToolFields((prev) =>
                        prev.map((row, i) =>
                          i === idx
                            ? { ...row, strategy: e.target.value as ExtractionStrategy }
                            : row,
                        ),
                      )
                    }
                    className="rounded border border-[#CAD0D9] bg-[#FFFFFF] px-2 py-1 font-mono text-[11px] text-[#1C1D1F]"
                  >
                    <option value="css">css</option>
                    <option value="attribute">attribute</option>
                    <option value="jsonld">jsonld</option>
                    <option value="json_api">json_api</option>
                    <option value="opengraph">opengraph</option>
                    <option value="hydration">hydration</option>
                  </select>
                  <input
                    type="text"
                    value={f.fallbackSelectors}
                    onChange={(e) =>
                      setToolFields((prev) =>
                        prev.map((row, i) =>
                          i === idx ? { ...row, fallbackSelectors: e.target.value } : row,
                        ),
                      )
                    }
                    placeholder="fallback selectors (comma-separated)"
                    className="min-w-0 w-full flex-1 rounded border border-[#CAD0D9] bg-[#FFFFFF] px-2 py-1 font-mono text-[11px] text-[#1C1D1F] sm:w-auto sm:min-w-[160px]"
                  />
                  <label className="flex items-center gap-1 text-[11px] text-[#707781]">
                    <input
                      type="checkbox"
                      checked={f.required}
                      onChange={(e) =>
                        setToolFields((prev) =>
                          prev.map((row, i) =>
                            i === idx ? { ...row, required: e.target.checked } : row,
                          ),
                        )
                      }
                    />
                    req
                  </label>
                  {toolFields.length > 1 && (
                    <button
                      type="button"
                      onClick={() => setToolFields((prev) => prev.filter((_, i) => i !== idx))}
                      className="rounded p-1 text-[#707781] hover:bg-[#FAFAFB] hover:text-rose-400"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>

          <div className="flex justify-end gap-2 border-t border-[#E4E7EC] pt-4">
            <button
              type="button"
              onClick={() => setShowAddTool(false)}
              className="rounded-md border border-[#CAD0D9] bg-[#FFFFFF] px-3.5 py-2 text-xs text-[#1C1D1F] hover:bg-[#F3F4F5]"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={savingTool}
              className="inline-flex items-center gap-1.5 rounded-md bg-[#1F2125] px-4 py-2 text-xs font-semibold text-white hover:bg-[#111315] disabled:opacity-50"
            >
              {savingTool && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              Save Custom Tool
            </button>
          </div>
        </form>
      </Modal>

      <ConfirmDialog
        open={Boolean(toolToDelete)}
        title="Delete Tool"
        description={`Remove "${toolToDelete}" from ${site.name}? A new blueprint revision will be saved so you can roll back later.`}
        confirmLabel="Delete Tool"
        danger
        busy={deleting}
        onConfirm={() => void handleDeleteTool()}
        onCancel={() => setToolToDelete(null)}
      />

      <ConfirmDialog
        open={confirmClearSession}
        title="Clear Saved Session"
        description={`Remove stored authentication cookies and origins for "${site.name}" (/${site.slug})? You can re-authenticate anytime with web2mcp login ${site.slug}.`}
        confirmLabel="Clear Session"
        danger
        busy={clearingSession}
        onConfirm={() => void handleClearSession()}
        onCancel={() => setConfirmClearSession(false)}
      />

      <ConfirmDialog
        open={confirmDeleteSite}
        title="Delete Site"
        description={`Permanently remove "${site.name}" (/${site.slug}) and its MCP endpoint?`}
        confirmLabel="Delete Site"
        danger
        busy={deleting}
        onConfirm={() => void handleDeleteSite()}
        onCancel={() => setConfirmDeleteSite(false)}
      />

      <VisualFieldPickerModal
        open={showPicker}
        site={site}
        initialToolName={pickerInitialToolName}
        onClose={() => setShowPicker(false)}
        onSiteUpdated={onSiteUpdated}
        onToast={onToast}
      />

      <ExportPackageModal
        open={showExport}
        site={site}
        onClose={() => setShowExport(false)}
        onToast={onToast}
      />
    </div>
  );
};
