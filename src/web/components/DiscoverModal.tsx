import React, { useEffect, useState } from 'react';
import {
  Briefcase,
  Cpu,
  FlaskConical,
  Globe,
  Loader2,
  Plus,
  ShoppingBag,
  Trash2,
} from 'lucide-react';
import type { HeadlessEnvironmentStatus, SiteBlueprint } from '../../shared/types';
import { api, type DiscoverSitePayload, type LabSiteKey } from '../api/client';
import { cn, ErrorBanner, Modal } from './ui';

interface HeaderRow {
  key: string;
  value: string;
}

interface DiscoverModalProps {
  open: boolean;
  onClose: () => void;
  onDiscovered: (site: SiteBlueprint) => void;
}

export const DiscoverModal: React.FC<DiscoverModalProps> = ({ open, onClose, onDiscovered }) => {
  const [url, setUrl] = useState('');
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [allowLocalhost, setAllowLocalhost] = useState(true);
  const [allowLocalhostTouched, setAllowLocalhostTouched] = useState(false);
  const [renderJs, setRenderJs] = useState(false);
  const [aiAssist, setAiAssist] = useState(false);
  const [headers, setHeaders] = useState<HeaderRow[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [runtime, setRuntime] = useState<HeadlessEnvironmentStatus | null>(null);

  const origin = window.location.origin.replace(/\/+$/, '');

  useEffect(() => {
    if (!open) return;
    let active = true;
    void api.getRuntimeStatus().then((status) => {
      if (active) setRuntime(status);
    });
    return () => {
      active = false;
    };
  }, [open]);

  const resetForm = () => {
    setUrl('');
    setName('');
    setSlug('');
    setAllowLocalhost(true);
    setAllowLocalhostTouched(false);
    setRenderJs(false);
    setAiAssist(false);
    setHeaders([]);
    setError(null);
  };

  const handleUrlChange = (nextUrl: string) => {
    setUrl(nextUrl);
    if (!allowLocalhostTouched) {
      const trimmed = nextUrl.trim();
      if (/^https?:\/\//i.test(trimmed)) {
        try {
          const parsed = new URL(trimmed);
          const host = parsed.hostname.toLowerCase();
          const isLoopback =
            host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
          setAllowLocalhost(isLoopback);
        } catch {
          void 0;
        }
      }
    }
  };

  const runDiscover = async (payload: DiscoverSitePayload) => {
    setBusy(true);
    setError(null);
    try {
      const site = await api.discoverSite(payload);
      onDiscovered(site);
      resetForm();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Discovery failed');
    } finally {
      setBusy(false);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedUrl = url.trim();
    if (!trimmedUrl) {
      setError('Please enter a valid http:// or https:// URL.');
      return;
    }
    const headerRecord: Record<string, string> = {};
    for (const row of headers) {
      if (row.key.trim()) {
        headerRecord[row.key.trim()] = row.value;
      }
    }
    void runDiscover({
      url: trimmedUrl,
      name: name.trim() || undefined,
      slug: slug.trim() || undefined,
      allowLocalhost,
      renderJs: renderJs || undefined,
      aiAssist: aiAssist || undefined,
      headers: Object.keys(headerRecord).length > 0 ? headerRecord : undefined,
    });
  };

  const quickLaunch = (kind: LabSiteKey) => {
    const names: Record<LabSiteKey, string> = {
      shop: 'Drift Lab Shop',
      jobs: 'Drift Lab Jobs',
      spa: 'Drift Lab SPA',
    };
    void runDiscover({
      url: `${origin}/lab/${kind}`,
      name: names[kind],
      slug: `lab-${kind}`,
      allowLocalhost: true,
      renderJs: kind === 'spa',
    });
  };

  return (
    <Modal
      open={open}
      onClose={busy ? () => undefined : onClose}
      title="Discover Website"
      subtitle="Inspect HTML, JSON-LD, hydration data, and repeating collections to synthesize MCP tools."
      maxWidth="max-w-xl"
    >
      <div className="mb-5 rounded-lg border border-amber-500/20 bg-amber-500/5 p-3">
        <div className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-amber-800">
          <FlaskConical className="h-3.5 w-3.5" />
          Quick-Launch Built-In Drift Lab
        </div>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          <button
            type="button"
            disabled={busy}
            onClick={() => quickLaunch('shop')}
            className="flex min-w-0 items-center gap-2.5 rounded-md border border-zinc-300/70 bg-[#FFFFFF] px-3 py-2 text-left transition hover:border-amber-500/40 hover:bg-[#FFFFFF] disabled:opacity-50"
          >
            <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded bg-amber-500/15 text-amber-800">
              <ShoppingBag className="h-3.5 w-3.5" />
            </div>
            <div className="min-w-0">
              <div className="truncate text-xs font-medium text-[#1C1D1F]">Drift Lab Shop</div>
              <div className="truncate font-mono text-[10px] text-[#707781]">/lab/shop</div>
            </div>
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => quickLaunch('jobs')}
            className="flex min-w-0 items-center gap-2.5 rounded-md border border-zinc-300/70 bg-[#FFFFFF] px-3 py-2 text-left transition hover:border-sky-500/40 hover:bg-[#FFFFFF] disabled:opacity-50"
          >
            <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded bg-sky-500/15 text-sky-700">
              <Briefcase className="h-3.5 w-3.5" />
            </div>
            <div className="min-w-0">
              <div className="truncate text-xs font-medium text-[#1C1D1F]">Drift Lab Jobs</div>
              <div className="truncate font-mono text-[10px] text-[#707781]">/lab/jobs</div>
            </div>
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => quickLaunch('spa')}
            className="flex min-w-0 items-center gap-2.5 rounded-md border border-zinc-300/70 bg-[#FFFFFF] px-3 py-2 text-left transition hover:border-[#386BE5]/40 hover:bg-[#FFFFFF] disabled:opacity-50"
          >
            <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded bg-[#EDF2FF] text-[#2458B3]">
              <Cpu className="h-3.5 w-3.5" />
            </div>
            <div className="min-w-0">
              <div className="truncate text-xs font-medium text-[#1C1D1F]">JS-Rendered SPA</div>
              <div className="truncate font-mono text-[10px] text-[#707781]">/lab/spa</div>
            </div>
          </button>
        </div>
      </div>

      {error && (
        <div className="mb-4">
          <ErrorBanner message={error} onDismiss={() => setError(null)} />
        </div>
      )}

      <form onSubmit={handleSubmit} className="space-y-4">
        <div>
          <label htmlFor="discover-url" className="mb-1 block text-xs font-medium text-[#505967]">
            Target URL <span className="text-rose-600">*</span>
          </label>
          <div className="relative">
            <Globe className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-[#707781]" />
            <input
              id="discover-url"
              type="url"
              required
              autoFocus
              value={url}
              onChange={(e) => handleUrlChange(e.target.value)}
              placeholder="https://example.com/catalog"
              className="w-full rounded-md border border-[#CAD0D9] bg-[#FAFAFB] py-2 pl-9 pr-3 font-mono text-xs text-[#1C1D1F] placeholder:text-[#949BA5] focus:border-[#386BE5] focus:outline-none focus:ring-2 focus:ring-[#386BE5]/25"
            />
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="discover-name" className="mb-1 block text-xs font-medium text-[#505967]">
              Display Name <span className="text-[#707781]">(optional)</span>
            </label>
            <input
              id="discover-name"
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Acme Catalog"
              className="w-full rounded-md border border-[#CAD0D9] bg-[#FAFAFB] px-3 py-2 text-xs text-[#1C1D1F] placeholder:text-[#949BA5] focus:border-[#386BE5] focus:outline-none focus:ring-2 focus:ring-[#386BE5]/25"
            />
          </div>
          <div>
            <label htmlFor="discover-slug" className="mb-1 block text-xs font-medium text-[#505967]">
              Slug <span className="text-[#707781]">(optional)</span>
            </label>
            <input
              id="discover-slug"
              type="text"
              value={slug}
              onChange={(e) => setSlug(e.target.value)}
              placeholder="e.g. acme-catalog"
              className="w-full rounded-md border border-[#CAD0D9] bg-[#FAFAFB] px-3 py-2 font-mono text-xs text-[#1C1D1F] placeholder:text-[#949BA5] focus:border-[#386BE5] focus:outline-none focus:ring-2 focus:ring-[#386BE5]/25"
            />
          </div>
        </div>

        <div>
          <div className="mb-1.5 flex items-center justify-between">
            <span className="text-xs font-medium text-[#505967]">Custom HTTP Headers</span>
            <button
              type="button"
              onClick={() => setHeaders((prev) => [...prev, { key: '', value: '' }])}
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-emerald-600 hover:bg-[#111315]/10"
            >
              <Plus className="h-3 w-3" /> Add Header
            </button>
          </div>
          {headers.length === 0 ? (
            <div className="rounded-md border border-dashed border-[#E4E7EC] px-3 py-2 text-[11px] text-[#707781]">
              No custom headers configured.
            </div>
          ) : (
            <div className="space-y-2">
              {headers.map((row, idx) => (
                <div key={idx} className="flex items-center gap-2">
                  <input
                    type="text"
                    value={row.key}
                    onChange={(e) =>
                      setHeaders((prev) =>
                        prev.map((h, i) => (i === idx ? { ...h, key: e.target.value } : h)),
                      )
                    }
                    placeholder="Header-Name"
                    className="min-w-0 w-2/5 rounded-md border border-[#CAD0D9] bg-[#FAFAFB] px-2.5 py-1.5 font-mono text-xs text-[#1C1D1F] placeholder:text-[#949BA5] focus:border-[#386BE5] focus:outline-none"
                  />
                  <input
                    type="text"
                    value={row.value}
                    onChange={(e) =>
                      setHeaders((prev) =>
                        prev.map((h, i) => (i === idx ? { ...h, value: e.target.value } : h)),
                      )
                    }
                    placeholder="value"
                    className="min-w-0 flex-1 rounded-md border border-[#CAD0D9] bg-[#FAFAFB] px-2.5 py-1.5 font-mono text-xs text-[#1C1D1F] placeholder:text-[#949BA5] focus:border-[#386BE5] focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => setHeaders((prev) => prev.filter((_, i) => i !== idx))}
                    aria-label="Remove header"
                    className="rounded p-1.5 text-[#707781] hover:bg-[#FAFAFB] hover:text-rose-400"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="grid grid-cols-1 gap-2 rounded-lg border border-[#E4E7EC] bg-[#FAFAFB] p-3 sm:grid-cols-2">
          <label className="flex cursor-pointer items-start gap-2.5">
            <input
              type="checkbox"
              checked={allowLocalhost}
              onChange={(e) => {
                setAllowLocalhostTouched(true);
                setAllowLocalhost(e.target.checked);
              }}
              className="mt-0.5 h-3.5 w-3.5 rounded border-zinc-300/90 bg-[#FFFFFF] text-emerald-500 focus:ring-[#386BE5]/25"
            />
            <span>
              <span className="block text-xs font-medium text-[#1C1D1F]">Allow Localhost</span>
              <span className="block text-[10px] text-[#707781]">
                Required for Drift Lab & local dev sites
              </span>
            </span>
          </label>
          <label className="flex min-w-0 cursor-pointer items-start gap-2.5">
            <input
              type="checkbox"
              checked={renderJs}
              onChange={(e) => setRenderJs(e.target.checked)}
              className="mt-0.5 h-3.5 w-3.5 shrink-0 rounded border-zinc-300/90 bg-[#FFFFFF] text-emerald-500 focus:ring-[#386BE5]/25"
            />
            <span className="min-w-0">
              <span className="flex flex-wrap items-center gap-1.5 text-xs font-medium text-[#1C1D1F]">
                <span>Render JavaScript (Headless)</span>
                {runtime && (
                  <span
                    className={cn(
                      'inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5 font-mono text-[9px] font-semibold uppercase tracking-wide',
                      runtime.ready
                        ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700'
                        : 'border-amber-500/30 bg-amber-500/10 text-amber-800',
                    )}
                  >
                    <span
                      className={cn(
                        'h-1.5 w-1.5 rounded-full',
                        runtime.ready ? 'bg-emerald-400' : 'bg-amber-400',
                      )}
                    />
                    {runtime.ready
                      ? `${runtime.browserName || 'Browser'} Ready`
                      : 'Static Only'}
                  </span>
                )}
              </span>
              <span className="block text-[10px] text-[#707781]">
                Always reads the page in a browser. Unticked, web2mcp does so only when the page needs it
              </span>
            </span>
          </label>
          <label className="flex min-w-0 cursor-pointer items-start gap-2.5 sm:col-span-2">
            <input
              type="checkbox"
              checked={aiAssist}
              onChange={(e) => setAiAssist(e.target.checked)}
              className="mt-0.5 h-3.5 w-3.5 shrink-0 rounded border-zinc-300/90 bg-[#FFFFFF] text-[#386BE5] focus:ring-[#386BE5]/25"
            />
            <span className="min-w-0">
              <span className="block text-xs font-medium text-[#1C1D1F]">
                AI-Assisted Discovery
              </span>
              <span className="block text-[10px] text-[#707781]">
                Uses your configured Settings LLM to help infer tool schemas and selectors when deterministic heuristics miss structure, and to name fields the page leaves unnamed
              </span>
            </span>
          </label>
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-[#E4E7EC] pt-4">
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="rounded-md border border-[#CAD0D9] bg-[#FFFFFF] px-3.5 py-2 text-xs font-medium text-[#1C1D1F] transition hover:bg-[#F3F4F5] disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={busy}
            className="inline-flex items-center gap-2 rounded-md bg-[#1F2125] px-4 py-2 text-xs font-semibold text-white transition hover:bg-[#111315] disabled:opacity-60"
          >
            {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {busy ? 'Discovering…' : 'Discover & Create Blueprint'}
          </button>
        </div>
      </form>
    </Modal>
  );
};
