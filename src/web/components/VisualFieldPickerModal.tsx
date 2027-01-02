import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  BoxSelect,
  Check,
  Cpu,
  Crosshair,
  Loader2,
  MousePointerClick,
  Plus,
  RefreshCw,
  Save,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';
import type {
  FieldRecipe,
  PickerSelectorPreviewResponse,
  PickerSnapshotResponse,
  SiteBlueprint,
  ToolKind,
  ToolSpec,
  ValueType,
} from '../../shared/types';
import { api, ApiError } from '../api/client';
import { cn, ErrorBanner, ValueTypeBadge } from './ui';

interface VisualFieldPickerModalProps {
  open: boolean;
  site: SiteBlueprint;
  initialToolName?: string;
  onClose: () => void;
  onSiteUpdated: (site: SiteBlueprint) => void;
  onToast: (tone: 'success' | 'error' | 'info' | 'warning', title: string, desc?: string) => void;
}

type PickerMode = 'container' | 'field';

type AttributePreset = 'text' | 'href' | 'src' | 'alt' | 'content' | 'custom';

interface PickerSelectMessage {
  type: 'unlatch:picker-select';
  mode?: PickerMode;
  selector?: string;
  relativeSelector?: string;
  tag?: string;
  text?: string;
  href?: string;
  src?: string;
  matchCount?: number;
  containerMatchCount?: number;
  inferredValueType?: ValueType;
  canExpandParent?: boolean;
  canNarrowChild?: boolean;
  historyDepth?: number;
}

const VALID_VALUE_TYPES: ValueType[] = [
  'text',
  'price',
  'currency',
  'url',
  'email',
  'date',
  'number',
  'boolean',
  'image',
];

const ATTRIBUTE_PRESETS: AttributePreset[] = ['text', 'href', 'src', 'alt', 'content', 'custom'];

const NEW_TOOL_SENTINEL = '__new__';

function isValueType(v: unknown): v is ValueType {
  return typeof v === 'string' && VALID_VALUE_TYPES.includes(v as ValueType);
}

function resolveInitialUrl(site: SiteBlueprint, tool?: ToolSpec): string {
  if (tool?.urlTemplate && !/\{[^}]+\}/.test(tool.urlTemplate)) {
    return tool.urlTemplate;
  }
  return site.url;
}

function slugifyIdentifier(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function suggestFieldName(
  valueType: ValueType,
  tag: string | undefined,
  existing: FieldRecipe[],
): string {
  const taken = new Set(existing.map((f) => f.name));
  let base = 'field';
  if (valueType === 'price' || valueType === 'currency') base = 'price';
  else if (valueType === 'image' || tag === 'img') base = 'image';
  else if (valueType === 'url' || tag === 'a') base = 'url';
  else if (valueType === 'date') base = 'date';
  else if (valueType === 'email') base = 'email';
  else if (tag && /^h[1-4]$/.test(tag)) base = 'title';
  else if (tag === 'p') base = 'description';
  else if (valueType === 'number') base = 'value';

  if (!taken.has(base)) return base;
  let i = 2;
  while (taken.has(`${base}_${i}`)) i += 1;
  return `${base}_${i}`;
}

function splitAttribute(attr?: string): { preset: AttributePreset; custom: string } {
  if (!attr || attr === 'text') return { preset: 'text', custom: '' };
  if (attr === 'href' || attr === 'src' || attr === 'alt' || attr === 'content') {
    return { preset: attr, custom: '' };
  }
  return { preset: 'custom', custom: attr };
}

function buildFieldRecipe(
  existing: FieldRecipe | undefined,
  input: {
    name: string;
    selector: string;
    attribute?: string;
    valueType: ValueType;
    required: boolean;
    samples?: string[];
  },
): FieldRecipe {
  const cleanName = slugifyIdentifier(input.name) || 'field';
  const attr = input.attribute && input.attribute !== 'text' ? input.attribute.trim() : undefined;
  const samples = input.samples && input.samples.length > 0
    ? input.samples.slice(0, 5)
    : existing?.fingerprint.sampleValues ?? [];
  const lengths = samples.map((s) => s.length).filter((n) => n > 0);
  const lengthMin = lengths.length > 0 ? Math.min(...lengths) : (existing?.fingerprint.lengthMin ?? 1);
  const lengthMax = lengths.length > 0 ? Math.max(...lengths) : (existing?.fingerprint.lengthMax ?? 240);
  const lengthAvg =
    lengths.length > 0
      ? Math.round(lengths.reduce((sum, n) => sum + n, 0) / lengths.length)
      : (existing?.fingerprint.lengthAvg ?? 32);

  return {
    name: cleanName,
    description: existing?.description || `Extracted ${cleanName}`,
    strategy: attr ? 'attribute' : (existing?.strategy && existing.strategy !== 'attribute' ? existing.strategy : 'css'),
    selector: input.selector.trim(),
    attribute: attr,
    fallbackSelectors: existing?.fallbackSelectors ?? [],
    valueType: input.valueType,
    required: input.required,
    multiple: existing?.multiple,
    transform: existing?.transform,
    fingerprint: {
      valueType: input.valueType,
      regexHint: existing?.fingerprint.regexHint,
      lengthMin,
      lengthMax,
      lengthAvg,
      semanticTokens: Array.from(
        new Set([...(existing?.fingerprint.semanticTokens ?? []), ...cleanName.split('_').filter(Boolean)]),
      ),
      preferredTags: existing?.fingerprint.preferredTags ?? [],
      attributeHints: attr
        ? Array.from(new Set([...(existing?.fingerprint.attributeHints ?? []), attr]))
        : (existing?.fingerprint.attributeHints ?? []),
      structuralDepth: existing?.fingerprint.structuralDepth ?? 2,
      domSignature: existing?.fingerprint.domSignature,
      sampleValues: samples,
    },
  };
}

export const VisualFieldPickerModal: React.FC<VisualFieldPickerModalProps> = ({
  open,
  site,
  initialToolName,
  onClose,
  onSiteUpdated,
  onToast,
}) => {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);

  const htmlTools = useMemo(
    () => site.tools.filter((t) => t.sourceMode !== 'json_api'),
    [site.tools],
  );

  const [targetToolKey, setTargetToolKey] = useState<string>(NEW_TOOL_SENTINEL);
  const [newToolName, setNewToolName] = useState('');
  const [newToolKind, setNewToolKind] = useState<ToolKind>('collection');
  const [targetUrl, setTargetUrl] = useState(site.url);
  const [useHeadless, setUseHeadless] = useState(Boolean(site.useHeadless || site.renderedWithHeadless));
  const [mode, setMode] = useState<PickerMode>('container');

  const [snapshot, setSnapshot] = useState<PickerSnapshotResponse | null>(null);
  const [loadingSnapshot, setLoadingSnapshot] = useState(false);
  const [snapshotError, setSnapshotError] = useState<string | null>(null);

  const [containerSelector, setContainerSelector] = useState('');
  const [containerMatchCount, setContainerMatchCount] = useState<number | null>(null);
  const [fields, setFields] = useState<FieldRecipe[]>([]);

  const [editingFieldName, setEditingFieldName] = useState<string | null>(null);
  const [fieldName, setFieldName] = useState('');
  const [fieldSelector, setFieldSelector] = useState('');
  const [attrPreset, setAttrPreset] = useState<AttributePreset>('text');
  const [customAttr, setCustomAttr] = useState('');
  const [fieldValueType, setFieldValueType] = useState<ValueType>('text');
  const [fieldRequired, setFieldRequired] = useState(true);

  const [preview, setPreview] = useState<PickerSelectorPreviewResponse | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [nameError, setNameError] = useState<string | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);

  const [canExpandParent, setCanExpandParent] = useState(false);
  const [canNarrowChild, setCanNarrowChild] = useState(false);
  const [historyDepth, setHistoryDepth] = useState(0);

  const effectiveAttribute = useMemo(() => {
    if (attrPreset === 'text') return undefined;
    if (attrPreset === 'custom') return customAttr.trim() || undefined;
    return attrPreset;
  }, [attrPreset, customAttr]);

  const highlightSelectors = useMemo(() => {
    const out: string[] = [];
    for (const f of fields) {
      if (f.selector) out.push(f.selector);
    }
    if (fieldSelector.trim()) out.push(fieldSelector.trim());
    return Array.from(new Set(out));
  }, [fields, fieldSelector]);

  const postPickerConfig = useCallback(() => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    win.postMessage(
      {
        type: 'unlatch:picker-config',
        mode,
        containerSelector: containerSelector.trim() || undefined,
        highlightSelectors,
      },
      '*',
    );
  }, [mode, containerSelector, highlightSelectors]);

  const handleNudge = useCallback((direction: 'parent' | 'child' | 'undo') => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    win.postMessage({ type: 'unlatch:picker-nudge', direction }, '*');
  }, []);

  const loadSnapshot = useCallback(
    async (urlOverride?: string, headlessOverride?: boolean) => {
      const nextUrl = (urlOverride ?? targetUrl).trim() || site.url;
      const nextHeadless = headlessOverride ?? useHeadless;
      setLoadingSnapshot(true);
      setSnapshotError(null);
      setCanExpandParent(false);
      setCanNarrowChild(false);
      setHistoryDepth(0);
      try {
        const res = await api.capturePickerSnapshot(site.slug, {
          url: nextUrl,
          useHeadless: nextHeadless,
          allowLocalhost: Boolean(site.allowLocalhost),
        });
        setSnapshot(res);
      } catch (err) {
        setSnapshot(null);
        setSnapshotError(err instanceof Error ? err.message : 'Failed to capture page snapshot');
      } finally {
        setLoadingSnapshot(false);
      }
    },
    [site.slug, site.url, site.allowLocalhost, targetUrl, useHeadless],
  );

  const applySelectedTool = useCallback(
    (key: string) => {
      setTargetToolKey(key);
      setEditingFieldName(null);
      setFieldName('');
      setFieldSelector('');
      setAttrPreset('text');
      setCustomAttr('');
      setFieldValueType('text');
      setFieldRequired(true);
      setPreview(null);
      setPreviewError(null);
      setSaveError(null);
      setNameError(null);

      if (key === NEW_TOOL_SENTINEL) {
        setContainerSelector('');
        setContainerMatchCount(null);
        setFields([]);
        setNewToolName('');
        setNewToolKind('collection');
        setMode('container');
        return;
      }

      const found = htmlTools.find((t) => t.name === key);
      if (found) {
        setContainerSelector(found.containerSelector ?? '');
        setContainerMatchCount(null);
        setFields(found.fields.map((f) => ({ ...f })));
        setMode(found.containerSelector ? 'field' : 'container');
      }
    },
    [htmlTools],
  );

  useEffect(() => {
    if (!open) return;
    const requestedTool = initialToolName
      ? htmlTools.find((t) => t.name === initialToolName)
      : htmlTools[0];
    const initialKey = requestedTool ? requestedTool.name : NEW_TOOL_SENTINEL;
    const initialUrl = resolveInitialUrl(site, requestedTool);
    const initialHeadless = Boolean(site.useHeadless || site.renderedWithHeadless);

    setTargetUrl(initialUrl);
    setUseHeadless(initialHeadless);
    applySelectedTool(initialKey);
    void loadSnapshot(initialUrl, initialHeadless);
  }, [open, site.slug, initialToolName]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
        return;
      }
      if (e.altKey && e.key === 'ArrowUp' && canExpandParent) {
        e.preventDefault();
        handleNudge('parent');
      } else if (e.altKey && e.key === 'ArrowDown' && canNarrowChild) {
        e.preventDefault();
        handleNudge('child');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose, canExpandParent, canNarrowChild, handleNudge]);

  useEffect(() => {
    if (!open || !snapshot) return;
    postPickerConfig();
  }, [open, snapshot, postPickerConfig]);

  useEffect(() => {
    if (!open) return;
    const handleMessage = (event: MessageEvent) => {
      const iframeWin = iframeRef.current?.contentWindow;
      if (!iframeWin || event.source !== iframeWin) return;
      const data = event.data as PickerSelectMessage | null | undefined;
      if (!data || typeof data !== 'object' || data.type !== 'unlatch:picker-select') return;

      if (typeof data.canExpandParent === 'boolean') {
        setCanExpandParent(data.canExpandParent);
      }
      if (typeof data.canNarrowChild === 'boolean') {
        setCanNarrowChild(data.canNarrowChild);
      }
      if (typeof data.historyDepth === 'number') {
        setHistoryDepth(data.historyDepth);
      }

      const selectedMode = data.mode ?? mode;
      if (selectedMode === 'container') {
        if (typeof data.selector === 'string' && data.selector.trim()) {
          setContainerSelector(data.selector.trim());
        }
        if (typeof data.containerMatchCount === 'number') {
          setContainerMatchCount(data.containerMatchCount);
        } else if (typeof data.matchCount === 'number') {
          setContainerMatchCount(data.matchCount);
        }
        return;
      }

      const nextSelector =
        containerSelector.trim() && typeof data.relativeSelector === 'string' && data.relativeSelector.trim()
          ? data.relativeSelector.trim()
          : typeof data.selector === 'string'
            ? data.selector.trim()
            : '';

      if (!nextSelector) return;

      setFieldSelector(nextSelector);
      const nextValueType: ValueType = isValueType(data.inferredValueType)
        ? data.inferredValueType
        : data.tag === 'img'
          ? 'image'
          : data.tag === 'a' && data.href && !data.text
            ? 'url'
            : 'text';
      setFieldValueType(nextValueType);

      if (data.tag === 'img') {
        setAttrPreset('src');
        setCustomAttr('');
      } else if (data.tag === 'a' && (!data.text || !data.text.trim()) && data.href) {
        setAttrPreset('href');
        setCustomAttr('');
      } else {
        setAttrPreset('text');
        setCustomAttr('');
      }

      if (!editingFieldName && !fieldName.trim()) {
        setFieldName(suggestFieldName(nextValueType, data.tag, fields));
      }

      if (typeof data.containerMatchCount === 'number') {
        setContainerMatchCount(data.containerMatchCount);
      }
    };

    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [open, mode, containerSelector, editingFieldName, fieldName, fields]);

  useEffect(() => {
    if (!open || !snapshot) return;
    const trimmedContainer = containerSelector.trim();
    if (!trimmedContainer) {
      setContainerMatchCount(null);
      return;
    }
    const timer = window.setTimeout(() => {
      void api
        .previewPickerSelector(site.slug, {
          url: targetUrl.trim() || site.url,
          fieldSelector: trimmedContainer,
          useHeadless,
          allowLocalhost: Boolean(site.allowLocalhost),
        })
        .then((res) => {
          setContainerMatchCount(res.matchCount);
        })
        .catch(() => {
          void 0;
        });
    }, 300);
    return () => window.clearTimeout(timer);
  }, [open, snapshot, containerSelector, site.slug, site.url, site.allowLocalhost, targetUrl, useHeadless]);

  useEffect(() => {
    if (!open || !snapshot) return;
    const trimmedSelector = fieldSelector.trim();
    if (!trimmedSelector) {
      setPreview(null);
      setPreviewError(null);
      return;
    }
    const timer = window.setTimeout(() => {
      setLoadingPreview(true);
      setPreviewError(null);
      void api
        .previewPickerSelector(site.slug, {
          url: targetUrl.trim() || site.url,
          containerSelector: containerSelector.trim() || undefined,
          fieldSelector: trimmedSelector,
          attribute: effectiveAttribute,
          useHeadless,
          allowLocalhost: Boolean(site.allowLocalhost),
        })
        .then((res) => {
          setPreview(res);
          if (containerSelector.trim()) {
            setContainerMatchCount(res.containerCount);
          }
        })
        .catch((err) => {
          setPreview(null);
          setPreviewError(err instanceof Error ? err.message : 'Preview failed');
        })
        .finally(() => {
          setLoadingPreview(false);
        });
    }, 250);
    return () => window.clearTimeout(timer);
  }, [
    open,
    snapshot,
    fieldSelector,
    containerSelector,
    effectiveAttribute,
    site.slug,
    site.url,
    site.allowLocalhost,
    targetUrl,
    useHeadless,
  ]);

  if (!open) return null;

  const resetFieldEditor = () => {
    setEditingFieldName(null);
    setFieldName('');
    setFieldSelector('');
    setAttrPreset('text');
    setCustomAttr('');
    setFieldValueType('text');
    setFieldRequired(true);
    setPreview(null);
    setPreviewError(null);
  };

  const handleEditField = (field: FieldRecipe) => {
    setEditingFieldName(field.name);
    setFieldName(field.name);
    setFieldSelector(field.selector);
    const attrParts = splitAttribute(field.attribute);
    setAttrPreset(attrParts.preset);
    setCustomAttr(attrParts.custom);
    setFieldValueType(field.valueType);
    setFieldRequired(field.required);
    setMode('field');
  };

  const handleRemoveField = (name: string) => {
    setFields((prev) => prev.filter((f) => f.name !== name));
    if (editingFieldName === name) {
      resetFieldEditor();
    }
  };

  const handleAddOrUpdateField = (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = slugifyIdentifier(fieldName);
    const cleanSelector = fieldSelector.trim();
    if (!cleanName || !cleanSelector) {
      setPreviewError('Both field name and selector are required.');
      return;
    }
    const existing = fields.find((f) => f.name === (editingFieldName ?? cleanName));
    const recipe = buildFieldRecipe(existing, {
      name: cleanName,
      selector: cleanSelector,
      attribute: effectiveAttribute,
      valueType: fieldValueType,
      required: fieldRequired,
      samples: preview?.samples,
    });

    setFields((prev) => {
      if (editingFieldName) {
        const replaced = prev.filter((f) => f.name !== editingFieldName && f.name !== recipe.name);
        const idx = prev.findIndex((f) => f.name === editingFieldName);
        if (idx === -1) return [...replaced, recipe];
        const copy = [...prev];
        copy[idx] = recipe;
        return copy.filter((f, i) => f.name !== recipe.name || i === idx);
      }
      const existingIdx = prev.findIndex((f) => f.name === recipe.name);
      if (existingIdx !== -1) {
        const copy = [...prev];
        copy[existingIdx] = recipe;
        return copy;
      }
      return [...prev, recipe];
    });
    resetFieldEditor();
  };

  const handleSaveTool = async () => {
    setSaveError(null);
    setNameError(null);
    const isNew = targetToolKey === NEW_TOOL_SENTINEL;
    const existingTool = isNew ? undefined : htmlTools.find((t) => t.name === targetToolKey);
    const cleanToolName = isNew ? slugifyIdentifier(newToolName) : (existingTool?.name ?? '');

    if (!cleanToolName) {
      setSaveError('Enter a tool name (letters, numbers, underscores).');
      return;
    }
    if (fields.length === 0) {
      setSaveError('Add at least one field before saving.');
      return;
    }

    const toolUrl = targetUrl.trim() || site.url;
    const toolSpec: ToolSpec = existingTool
      ? {
          ...existingTool,
          urlTemplate: existingTool.urlTemplate || toolUrl,
          containerSelector: containerSelector.trim() || undefined,
          fields,
          sourceMode: existingTool.sourceMode ?? 'html',
        }
      : {
          id: `picker-${cleanToolName}-${Date.now()}`,
          name: cleanToolName,
          description: `Visually picked extraction tool for ${site.name}`,
          kind: newToolKind,
          method: 'GET',
          sourceMode: 'html',
          urlTemplate: toolUrl,
          containerSelector: containerSelector.trim() || undefined,
          minItems: newToolKind === 'collection' ? 1 : undefined,
          params: [],
          fields,
        };

    setSaving(true);
    try {
      const updated = await api.saveTool(
        site.slug,
        toolSpec,
        `Updated ${cleanToolName} via Visual Field Picker`,
      );
      onSiteUpdated(updated);
      onToast(
        'success',
        `Saved "${cleanToolName}" to blueprint`,
        `${fields.length} ${fields.length === 1 ? 'field' : 'fields'} saved.`,
      );
      onClose();
    } catch (err) {
      if (isNew && err instanceof ApiError && err.status === 409) {
        setNameError(err.message);
        nameRef.current?.focus();
      } else {
        setSaveError(err instanceof Error ? err.message : 'Failed to save tool to blueprint');
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-2 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Visual Field Picker"
    >
      <div
        className="absolute inset-0 bg-[#1C1D1F]/35"
        onClick={onClose}
        aria-hidden="true"
      />
      <div className="relative z-10 border-[#CAD0D9] bg-[#FFFFFF] shadow-xl shadow-slate-900/12 flex h-[94vh] w-full max-w-[1440px] min-w-0 flex-col overflow-hidden rounded-lg border">
        <div className="flex min-w-0 flex-col gap-2.5 border-b border-[#E4E7EC] bg-[#FAFAFB] px-3 py-3 sm:px-4">
          <div className="flex items-start justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-emerald-500/30 bg-emerald-500/10 text-emerald-600">
                <Crosshair className="h-4 w-4" />
              </div>
              <div className="min-w-0">
                <h2 className="truncate text-sm font-semibold text-[#1C1D1F]">
                  Visual Field Picker — {site.name}
                </h2>
                <p className="truncate text-[11px] text-[#707781]">
                  Click elements in the sandboxed preview to build container and field selectors.
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close modal"
              className="shrink-0 rounded-md p-1.5 text-[#707781] transition hover:bg-[#FAFAFB] hover:text-[#1C1D1F]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <input
              type="url"
              value={targetUrl}
              onChange={(e) => setTargetUrl(e.target.value)}
              placeholder={site.url}
              aria-label="Target URL"
              className="min-w-0 flex-1 basis-48 rounded-md border border-[#CAD0D9] bg-[#FAFAFB] px-2.5 py-1.5 font-mono text-[11px] text-[#1C1D1F] focus:border-[#386BE5] focus:outline-none"
            />
            <label className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-md border border-[#CAD0D9] bg-[#FAFAFB] px-2.5 py-1.5 text-[11px] text-[#505967]">
              <input
                type="checkbox"
                checked={useHeadless}
                onChange={(e) => setUseHeadless(e.target.checked)}
                className="h-3.5 w-3.5 rounded border-[#CAD0D9] bg-[#FFFFFF] accent-[#1F2125]"
              />
              <Cpu className="h-3 w-3 text-[#386BE5]" />
              Headless JS
            </label>
            <button
              type="button"
              onClick={() => void loadSnapshot()}
              disabled={loadingSnapshot}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-[#CAD0D9] bg-[#FFFFFF] px-2.5 py-1.5 text-[11px] font-medium text-[#1C1D1F] transition hover:bg-[#F3F4F5] disabled:opacity-50"
            >
              <RefreshCw className={cn('h-3.5 w-3.5', loadingSnapshot && 'animate-spin')} />
              Reload Snapshot
            </button>
            <div className="flex shrink-0 items-center rounded-md border border-[#CAD0D9] bg-[#FAFAFB] p-0.5">
              <button
                type="button"
                onClick={() => setMode('container')}
                className={cn(
                  'inline-flex items-center gap-1 rounded px-2.5 py-1 text-[11px] font-medium transition',
                  mode === 'container'
                    ? 'bg-[#1F2125] text-white'
                    : 'text-[#707781] hover:text-[#1C1D1F]',
                )}
              >
                <BoxSelect className="h-3 w-3" />
                Pick Container
              </button>
              <button
                type="button"
                onClick={() => setMode('field')}
                className={cn(
                  'inline-flex items-center gap-1 rounded px-2.5 py-1 text-[11px] font-medium transition',
                  mode === 'field'
                    ? 'bg-[#1F2125] text-white'
                    : 'text-[#707781] hover:text-[#1C1D1F]',
                )}
              >
                <MousePointerClick className="h-3 w-3" />
                Pick Field
              </button>
            </div>
          </div>
        </div>

        <div className="grid min-h-0 min-w-0 flex-1 grid-cols-1 overflow-y-auto lg:grid-cols-12 lg:overflow-hidden">
          <div className="flex min-h-[340px] min-w-0 flex-col border-b border-[#E4E7EC] bg-[#FAFAFB] lg:col-span-7 lg:min-h-0 lg:border-b-0 lg:border-r">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E4E7EC] bg-[#FAFAFB] px-3 py-1.5 text-[11px]">
              <div className="flex min-w-0 items-center gap-2">
                <span
                  className={cn(
                    'inline-flex shrink-0 items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[10px] font-medium',
                    mode === 'container'
                      ? 'border-sky-500/35 bg-sky-500/10 text-sky-700'
                      : 'border-emerald-500/35 bg-emerald-500/10 text-emerald-700',
                  )}
                >
                  {mode === 'container' ? 'Container Mode' : 'Field Mode'}
                </span>
                {snapshot && (
                  <span className="truncate text-[#707781]">
                    {snapshot.title || snapshot.finalUrl}
                  </span>
                )}
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                <div className="inline-flex items-center rounded border border-zinc-300/70 bg-[#FFFFFF] p-0.5">
                  <button
                    type="button"
                    onClick={() => handleNudge('parent')}
                    disabled={!snapshot || !canExpandParent}
                    title="Expand selection to parent element (Alt+↑)"
                    className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[10px] font-medium text-[#1C1D1F] transition hover:bg-[#FAFAFB] hover:text-emerald-700 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <ArrowUp className="h-3 w-3" />
                    Parent
                  </button>
                  <button
                    type="button"
                    onClick={() => handleNudge('child')}
                    disabled={!snapshot || !canNarrowChild}
                    title="Narrow selection to child element (Alt+↓)"
                    className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[10px] font-medium text-[#1C1D1F] transition hover:bg-[#FAFAFB] hover:text-emerald-700 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <ArrowDown className="h-3 w-3" />
                    Child
                  </button>
                  <button
                    type="button"
                    onClick={() => handleNudge('undo')}
                    disabled={!snapshot || historyDepth <= 0}
                    title="Undo last selection nudge"
                    className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[10px] font-medium text-[#1C1D1F] transition hover:bg-[#FAFAFB] hover:text-amber-300 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <Undo2 className="h-3 w-3" />
                    Undo{historyDepth > 0 ? ` (${historyDepth})` : ''}
                  </button>
                </div>
                {snapshot?.renderedWithHeadless && (
                  <span className="inline-flex shrink-0 items-center gap-1 rounded border border-[#386BE5]/30 bg-[#EDF2FF] px-1.5 py-0.5 font-mono text-[10px] text-[#2458B3]">
                    <Cpu className="h-3 w-3" /> JS Rendered
                  </span>
                )}
              </div>
            </div>

            <div className="relative min-h-[300px] flex-1 bg-white">
              {loadingSnapshot && (
                <div className="absolute inset-0 z-10 flex flex-col items-center justify-center bg-[#FFFFFF] text-[#505967]">
                  <Loader2 className="mb-2 h-6 w-6 animate-spin text-emerald-600" />
                  <div className="text-xs">Capturing sanitized page snapshot…</div>
                </div>
              )}
              {snapshotError && !loadingSnapshot && (
                <div className="flex h-full items-center justify-center bg-[#FAFAFB] p-4">
                  <div className="w-full max-w-md">
                    <ErrorBanner
                      title="Snapshot Failed"
                      message={snapshotError}
                      onDismiss={() => setSnapshotError(null)}
                    />
                  </div>
                </div>
              )}
              {snapshot && !snapshotError && (
                <iframe
                  ref={iframeRef}
                  sandbox="allow-scripts"
                  title="Visual Field Picker"
                  srcDoc={snapshot.sanitizedHtml}
                  onLoad={postPickerConfig}
                  className="h-full min-h-[300px] w-full border-0 bg-white"
                />
              )}
            </div>
          </div>

          <div className="flex min-h-0 min-w-0 flex-col bg-[#FAFAFB] lg:col-span-5">
            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-3 sm:p-4">
              {saveError && (
                <ErrorBanner message={saveError} onDismiss={() => setSaveError(null)} />
              )}

              <div className="space-y-2.5 rounded-lg border border-[#E4E7EC] bg-[#FAFAFB] p-3">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-[#707781]">
                  Target Tool
                </div>
                <select
                  value={targetToolKey}
                  onChange={(e) => applySelectedTool(e.target.value)}
                  aria-label="Target tool"
                  className="w-full rounded-md border border-[#CAD0D9] bg-[#FFFFFF] px-2.5 py-1.5 font-mono text-xs text-[#1C1D1F] focus:border-[#386BE5] focus:outline-none"
                >
                  {htmlTools.map((tool) => (
                    <option key={tool.id} value={tool.name}>
                      Edit: {tool.name} ({tool.fields.length} fields)
                    </option>
                  ))}
                  <option value={NEW_TOOL_SENTINEL}>Create New Tool</option>
                </select>

                {targetToolKey === NEW_TOOL_SENTINEL && (
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <input
                      type="text"
                      value={newToolName}
                      onChange={(e) => {
                        setNewToolName(e.target.value);
                        setNameError(null);
                      }}
                      ref={nameRef}
                      aria-invalid={nameError !== null}
                      aria-describedby={nameError ? 'picker-tool-name-error' : undefined}
                      placeholder="list_products"
                      aria-label="New tool name"
                      className="min-w-0 rounded-md border border-[#CAD0D9] bg-[#FFFFFF] px-2.5 py-1.5 font-mono text-xs text-[#1C1D1F] focus:border-[#386BE5] focus:outline-none"
                    />
                    <select
                      value={newToolKind}
                      onChange={(e) => setNewToolKind(e.target.value as ToolKind)}
                      aria-label="New tool kind"
                      className="min-w-0 rounded-md border border-[#CAD0D9] bg-[#FFFFFF] px-2.5 py-1.5 text-xs text-[#1C1D1F] focus:border-[#386BE5] focus:outline-none"
                    >
                      <option value="collection">collection</option>
                      <option value="detail">detail</option>
                      <option value="search">search</option>
                      <option value="structured">structured</option>
                    </select>
                    {nameError && (
                      <p id="picker-tool-name-error" role="alert" className="text-[11px] text-rose-700 sm:col-span-2">
                        {nameError}
                      </p>
                    )}
                  </div>
                )}

                <div>
                  <div className="mb-1 flex flex-wrap items-center justify-between gap-1.5">
                    <label
                      htmlFor="picker-container-selector"
                      className="text-[11px] font-medium text-[#505967]"
                    >
                      Container Selector
                    </label>
                    {containerMatchCount !== null && (
                      <span
                        className={cn(
                          'rounded-full border px-2 py-0.5 font-mono text-[10px] font-medium',
                          containerMatchCount > 0
                            ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700'
                            : 'border-amber-500/30 bg-amber-500/10 text-amber-800',
                        )}
                      >
                        {containerMatchCount} {containerMatchCount === 1 ? 'match' : 'matches'}
                      </span>
                    )}
                  </div>
                  <input
                    id="picker-container-selector"
                    type="text"
                    value={containerSelector}
                    onChange={(e) => setContainerSelector(e.target.value)}
                    placeholder="e.g. .product-card (optional)"
                    className="w-full rounded-md border border-[#CAD0D9] bg-[#FFFFFF] px-2.5 py-1.5 font-mono text-xs text-emerald-700 placeholder:text-[#949BA5] focus:border-[#386BE5] focus:outline-none"
                  />
                </div>
              </div>

              <form
                onSubmit={handleAddOrUpdateField}
                className="space-y-2.5 rounded-lg border border-[#E4E7EC] bg-[#FAFAFB] p-3"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-[#707781]">
                    {editingFieldName ? `Edit Field: ${editingFieldName}` : 'Active Field Editor'}
                  </span>
                  {editingFieldName && (
                    <button
                      type="button"
                      onClick={resetFieldEditor}
                      className="text-[11px] text-[#707781] hover:text-[#1C1D1F]"
                    >
                      Cancel Edit
                    </button>
                  )}
                </div>

                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div>
                    <label htmlFor="picker-field-name" className="mb-1 block text-[10px] text-[#707781]">
                      Field Name
                    </label>
                    <input
                      id="picker-field-name"
                      type="text"
                      value={fieldName}
                      onChange={(e) => setFieldName(e.target.value)}
                      placeholder="title"
                      className="w-full rounded-md border border-[#CAD0D9] bg-[#FFFFFF] px-2.5 py-1.5 font-mono text-xs text-[#1C1D1F] focus:border-[#386BE5] focus:outline-none"
                    />
                  </div>
                  <div>
                    <label htmlFor="picker-field-type" className="mb-1 block text-[10px] text-[#707781]">
                      Value Type
                    </label>
                    <select
                      id="picker-field-type"
                      value={fieldValueType}
                      onChange={(e) => setFieldValueType(e.target.value as ValueType)}
                      className="w-full rounded-md border border-[#CAD0D9] bg-[#FFFFFF] px-2.5 py-1.5 font-mono text-xs text-[#1C1D1F] focus:border-[#386BE5] focus:outline-none"
                    >
                      {VALID_VALUE_TYPES.map((vt) => (
                        <option key={vt} value={vt}>
                          {vt}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <div>
                  <label htmlFor="picker-field-selector" className="mb-1 block text-[10px] text-[#707781]">
                    Field Selector
                  </label>
                  <input
                    id="picker-field-selector"
                    type="text"
                    value={fieldSelector}
                    onChange={(e) => setFieldSelector(e.target.value)}
                    placeholder="Click an element or enter CSS selector"
                    className="w-full rounded-md border border-[#CAD0D9] bg-[#FFFFFF] px-2.5 py-1.5 font-mono text-xs text-emerald-700 placeholder:text-[#949BA5] focus:border-[#386BE5] focus:outline-none"
                  />
                </div>

                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div>
                    <label htmlFor="picker-field-attr" className="mb-1 block text-[10px] text-[#707781]">
                      Attribute
                    </label>
                    <select
                      id="picker-field-attr"
                      value={attrPreset}
                      onChange={(e) => setAttrPreset(e.target.value as AttributePreset)}
                      className="w-full rounded-md border border-[#CAD0D9] bg-[#FFFFFF] px-2.5 py-1.5 font-mono text-xs text-[#1C1D1F] focus:border-[#386BE5] focus:outline-none"
                    >
                      {ATTRIBUTE_PRESETS.map((preset) => (
                        <option key={preset} value={preset}>
                          {preset}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="flex items-end">
                    <label className="flex w-full cursor-pointer items-center gap-2 rounded-md border border-[#E4E7EC] bg-[#FFFFFF] px-2.5 py-1.5 text-xs text-[#505967]">
                      <input
                        type="checkbox"
                        checked={fieldRequired}
                        onChange={(e) => setFieldRequired(e.target.checked)}
                        className="h-3.5 w-3.5 rounded border-zinc-300/90 bg-[#FFFFFF] text-emerald-500"
                      />
                      Required
                    </label>
                  </div>
                </div>

                {attrPreset === 'custom' && (
                  <input
                    type="text"
                    value={customAttr}
                    onChange={(e) => setCustomAttr(e.target.value)}
                    placeholder="data-price"
                    aria-label="Custom attribute name"
                    className="w-full rounded-md border border-[#CAD0D9] bg-[#FFFFFF] px-2.5 py-1.5 font-mono text-xs text-[#1C1D1F] focus:border-[#386BE5] focus:outline-none"
                  />
                )}

                {(loadingPreview || preview || previewError) && (
                  <div className="rounded-md border border-[#E4E7EC] bg-[#FFFFFF] p-2.5">
                    <div className="mb-1.5 flex flex-wrap items-center justify-between gap-1.5 text-[10px]">
                      <span className="font-semibold uppercase tracking-wider text-[#707781]">
                        Live Sample Preview
                      </span>
                      {loadingPreview ? (
                        <Loader2 className="h-3 w-3 animate-spin text-emerald-600" />
                      ) : preview ? (
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="rounded bg-[#FFFFFF] px-1.5 py-0.5 font-mono text-emerald-700">
                            {preview.matchCount} {preview.matchCount === 1 ? 'match' : 'matches'}
                          </span>
                          <ValueTypeBadge type={preview.inferredValueType} />
                        </div>
                      ) : null}
                    </div>
                    {previewError && (
                      <div className="break-words text-[11px] text-rose-700">{previewError}</div>
                    )}
                    {preview && preview.samples.length === 0 && (
                      <div className="text-[11px] text-amber-800">No non-empty values matched.</div>
                    )}
                    {preview && preview.samples.length > 0 && (
                      <ul className="max-h-28 space-y-1 overflow-y-auto font-mono text-[11px] text-[#1C1D1F]">
                        {preview.samples.slice(0, 6).map((sample, idx) => (
                          <li
                            key={idx}
                            className="truncate rounded bg-[#FAFAFB] px-2 py-1 text-[#505967]"
                            title={sample}
                          >
                            {sample}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}

                <button
                  type="submit"
                  className="inline-flex w-full items-center justify-center gap-1.5 rounded-md border border-emerald-500/40 bg-[#1F2125]/20 px-3 py-1.5 text-xs font-semibold text-emerald-800 transition hover:bg-[#1F2125]/30"
                >
                  {editingFieldName ? <Check className="h-3.5 w-3.5" /> : <Plus className="h-3.5 w-3.5" />}
                  {editingFieldName ? 'Update Field' : 'Add Field'}
                </button>
              </form>

              <div className="space-y-2 rounded-lg border border-[#E4E7EC] bg-[#FAFAFB] p-3">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-[#707781]">
                    Current Fields ({fields.length})
                  </span>
                </div>
                {fields.length === 0 ? (
                  <p className="rounded border border-dashed border-[#E4E7EC] px-3 py-3 text-center text-[11px] text-[#707781]">
                    No fields yet. Switch to Pick Field and click elements in the preview.
                  </p>
                ) : (
                  <div className="space-y-1.5">
                    {fields.map((field) => {
                      const active = editingFieldName === field.name;
                      return (
                        <div
                          key={field.name}
                          className={cn(
                            'flex items-center gap-2 rounded-md border px-2.5 py-2 transition',
                            active
                              ? 'border-emerald-500/50 bg-emerald-500/10'
                              : 'border-[#E4E7EC] bg-[#FFFFFF] hover:border-zinc-300',
                          )}
                        >
                          <button
                            type="button"
                            onClick={() => handleEditField(field)}
                            className="min-w-0 flex-1 text-left"
                          >
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-mono text-xs font-semibold text-[#1C1D1F]">
                                {field.name}
                              </span>
                              <ValueTypeBadge type={field.valueType} />
                              {field.required && (
                                <span className="rounded bg-rose-500/15 px-1 py-0.5 font-mono text-[9px] uppercase text-rose-700">
                                  req
                                </span>
                              )}
                            </div>
                            <div className="mt-0.5 truncate font-mono text-[10px] text-emerald-300/90">
                              {field.selector}
                              {field.attribute ? ` @${field.attribute}` : ''}
                            </div>
                          </button>
                          <button
                            type="button"
                            onClick={() => handleRemoveField(field.name)}
                            aria-label={`Remove field ${field.name}`}
                            className="shrink-0 rounded p-1 text-[#707781] hover:bg-rose-500/15 hover:text-rose-300"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-end gap-2 border-t border-[#E4E7EC] bg-[#FFFFFF] px-3 py-3 sm:px-4">
              <button
                type="button"
                onClick={onClose}
                disabled={saving}
                className="rounded-md border border-[#CAD0D9] bg-[#FFFFFF] px-3 py-1.5 text-xs font-medium text-[#1C1D1F] hover:bg-[#F3F4F5] disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void handleSaveTool()}
                disabled={saving || fields.length === 0}
                className="inline-flex items-center gap-1.5 rounded-md bg-[#1F2125] px-3.5 py-1.5 text-xs font-semibold text-white transition hover:bg-[#111315] disabled:opacity-50"
              >
                {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
                Save Tool to Blueprint
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
