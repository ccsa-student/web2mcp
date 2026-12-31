import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Briefcase,
  CheckCircle2,
  Cpu,
  ExternalLink,
  FlaskConical,
  Loader2,
  Play,
  ShieldAlert,
  ShoppingBag,
  Sparkles,
  XCircle,
} from 'lucide-react';
import { effectOf } from '../../shared/requests';
import type { ExecutionResult, LabVersion, SiteBlueprint } from '../../shared/types';
import { api, type LabSiteKey, type LabStateMap } from '../api/client';
import {
  cn,
  ErrorBanner,
  formatDuration,
  SectionHeader,
  StatusBadge,
  TierBadge,
} from './ui';

interface DriftLabPanelProps {
  sites: SiteBlueprint[];
  onSiteDiscovered: (site: SiteBlueprint) => void;
  onSiteUpdated: (site: SiteBlueprint) => void;
  onToast: (tone: 'success' | 'error' | 'info' | 'warning', title: string, desc?: string) => void;
}

const VERSION_META: Record<
  LabVersion,
  { badge: string; title: string; subtitle: string; accent: string }
> = {
  v1: {
    badge: 'v1',
    title: 'Baseline',
    subtitle: 'Clean semantic HTML markup',
    accent: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700',
  },
  v2: {
    badge: 'v2',
    title: 'Hashed Classes',
    subtitle: 'CSS-in-JS hashed suffixes & wrapper divs',
    accent: 'border-sky-500/40 bg-sky-500/10 text-sky-700',
  },
  v3: {
    badge: 'v3',
    title: 'Structural Rewrite',
    subtitle: 'Rebuilt DOM layout, tags & field order',
    accent: 'border-amber-500/40 bg-amber-500/10 text-amber-800',
  },
  v4: {
    badge: 'v4',
    title: 'Maintenance Page',
    subtitle: 'Zero items — verifies honest failure',
    accent: 'border-rose-500/40 bg-rose-500/10 text-rose-700',
  },
};

function computeSimpleLineDiff(baseHtml: string, targetHtml: string): {
  baseLines: Array<{ text: string; changed: boolean }>;
  targetLines: Array<{ text: string; changed: boolean }>;
} {
  const a = baseHtml.split('\n').slice(0, 140);
  const b = targetHtml.split('\n').slice(0, 140);
  const setA = new Set(a.map((l) => l.trim()));
  const setB = new Set(b.map((l) => l.trim()));
  return {
    baseLines: a.map((text) => ({
      text,
      changed: text.trim().length > 0 && !setB.has(text.trim()),
    })),
    targetLines: b.map((text) => ({
      text,
      changed: text.trim().length > 0 && !setA.has(text.trim()),
    })),
  };
}

export const DriftLabPanel: React.FC<DriftLabPanelProps> = ({
  sites,
  onSiteDiscovered,
  onSiteUpdated,
  onToast,
}) => {
  const [selectedSite, setSelectedSite] = useState<LabSiteKey>('shop');
  const [labState, setLabState] = useState<LabStateMap | null>(null);
  const [loadingState, setLoadingState] = useState(false);
  const [switchingVersion, setSwitchingVersion] = useState<LabVersion | null>(null);
  const [baselineHtml, setBaselineHtml] = useState('');
  const [activeHtml, setActiveHtml] = useState('');
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [discovering, setDiscovering] = useState(false);
  const [demoRunning, setDemoRunning] = useState(false);
  const [demoResult, setDemoResult] = useState<ExecutionResult | null>(null);
  const [demoNoHealResult, setDemoNoHealResult] = useState<ExecutionResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const origin = window.location.origin.replace(/\/+$/, '');
  const labUrl = `${origin}/lab/${selectedSite}`;

  const matchedSite = sites.find(
    (s) =>
      s.url.includes(`/lab/${selectedSite}`) ||
      s.slug === `lab-${selectedSite}` ||
      s.slug === selectedSite,
  );

  const activeVersion: LabVersion = labState?.[selectedSite]?.activeVersion ?? 'v1';

  const loadLabState = useCallback(async () => {
    setLoadingState(true);
    try {
      const state = await api.getLabState();
      setLabState(state);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load Drift Lab state');
    } finally {
      setLoadingState(false);
    }
  }, []);

  const loadPreviews = useCallback(async (siteKey: LabSiteKey, version: LabVersion) => {
    setLoadingPreview(true);
    try {
      const [base, curr] = await Promise.all([
        api.getLabPreviewHtml(siteKey, 'v1'),
        version === 'v1' ? api.getLabPreviewHtml(siteKey, 'v1') : api.getLabPreviewHtml(siteKey, version),
      ]);
      setBaselineHtml(base);
      setActiveHtml(curr);
    } catch {
      setBaselineHtml('Preview unavailable');
      setActiveHtml('Preview unavailable');
    } finally {
      setLoadingPreview(false);
    }
  }, []);

  useEffect(() => {
    void loadLabState();
  }, [loadLabState]);

  useEffect(() => {
    void loadPreviews(selectedSite, activeVersion);
  }, [selectedSite, activeVersion, loadPreviews]);

  const handleSwitchVersion = async (version: LabVersion) => {
    setSwitchingVersion(version);
    setError(null);
    setDemoResult(null);
    setDemoNoHealResult(null);
    try {
      const next = await api.setLabVersion(selectedSite, version);
      setLabState(next);
      onToast(
        'info',
        `Drift Lab (${selectedSite}) switched to ${version}`,
        VERSION_META[version].subtitle,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to switch Drift Lab version');
    } finally {
      setSwitchingVersion(null);
    }
  };

  const handleDiscoverLabSite = async (): Promise<SiteBlueprint | null> => {
    setDiscovering(true);
    setError(null);
    const names: Record<LabSiteKey, string> = {
      shop: 'Drift Lab Shop',
      jobs: 'Drift Lab Jobs',
      spa: 'Drift Lab SPA',
    };
    try {
      const site = await api.discoverSite({
        url: labUrl,
        name: names[selectedSite],
        slug: `lab-${selectedSite}`,
        allowLocalhost: true,
        renderJs: selectedSite === 'spa',
      });
      onSiteDiscovered(site);
      onToast('success', `Discovered ${site.name}`, `Created ${site.tools.length} tools (v${site.version}).`);
      return site;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to discover Drift Lab site');
      return null;
    } finally {
      setDiscovering(false);
    }
  };

  const runDemoInvoke = async (skipHealing: boolean) => {
    setDemoRunning(true);
    setError(null);
    try {
      const targetSite = matchedSite ?? (await handleDiscoverLabSite());
      if (!targetSite) return;
      const readingTools = targetSite.tools.filter((t) => effectOf(t) === 'reads');
      const collectionTool = readingTools.find((t) => t.kind === 'collection') ?? readingTools[0];
      if (!collectionTool) {
        setError('This site has no reading tools to invoke.');
        return;
      }
      const res = await api.invokeTool(targetSite.slug, collectionTool.name, {
        params: {},
        skipHealing,
      });
      if ('request' in res) {
        setError('This tool changes the site. Answer it under Requests.');
        return;
      }
      if (skipHealing) setDemoNoHealResult(res);
      else setDemoResult(res);

      try {
        const refreshed = await api.getSite(targetSite.slug);
        onSiteUpdated(refreshed);
      } catch {
        void 0;
      }

      if (res.healed) {
        onToast(
          'success',
          `Auto-healed via Tier ${res.healEvent?.winningTier ?? '?'}`,
          `Extracted ${res.itemCount} items cleanly on ${activeVersion}.`,
        );
      } else if (!res.ok) {
        onToast(
          'warning',
          skipHealing ? 'Failed as expected (healing disabled)' : 'Honest failure reported',
          res.error ?? 'Contract validation rejected broken markup.',
        );
      } else {
        onToast('success', `Extracted ${res.itemCount} items cleanly`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Demo invocation failed');
    } finally {
      setDemoRunning(false);
    }
  };

  const diff = computeSimpleLineDiff(baselineHtml, activeHtml);

  return (
    <div className="space-y-6">
      <SectionHeader
        title="Drift Lab"
        subtitle="Switch demo site versions to test Tier 1–3 self-healing."
        actions={
          <a
            href={labUrl}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1.5 rounded-md border border-[#CAD0D9] bg-[#FFFFFF] px-3 py-1.5 text-xs font-medium text-[#1C1D1F] hover:bg-[#F3F4F5]"
          >
            Open Live /lab/{selectedSite}
            <ExternalLink className="h-3.5 w-3.5" />
          </a>
        }
      />

      {error && <ErrorBanner message={error} onDismiss={() => setError(null)} />}

      <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
        <div className="flex w-full flex-wrap gap-1 rounded border border-[#E4E7EC] bg-[#FAFAFB] p-1 sm:inline-flex sm:w-auto">
          <button
            type="button"
            onClick={() => {
              setSelectedSite('shop');
              setDemoResult(null);
              setDemoNoHealResult(null);
            }}
            className={cn(
              'inline-flex flex-1 items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium whitespace-nowrap transition sm:flex-none sm:px-3.5',
              selectedSite === 'shop'
                ? 'bg-[#FFFFFF] text-[#1C1D1F]'
                : 'text-[#707781] hover:text-[#1C1D1F]',
            )}
          >
            <ShoppingBag className="h-3.5 w-3.5 shrink-0 text-amber-700" />
            Shop Catalog
          </button>
          <button
            type="button"
            onClick={() => {
              setSelectedSite('jobs');
              setDemoResult(null);
              setDemoNoHealResult(null);
            }}
            className={cn(
              'inline-flex flex-1 items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium whitespace-nowrap transition sm:flex-none sm:px-3.5',
              selectedSite === 'jobs'
                ? 'bg-[#FFFFFF] text-[#1C1D1F]'
                : 'text-[#707781] hover:text-[#1C1D1F]',
            )}
          >
            <Briefcase className="h-3.5 w-3.5 shrink-0 text-sky-600" />
            Jobs Board
          </button>
          <button
            type="button"
            onClick={() => {
              setSelectedSite('spa');
              setDemoResult(null);
              setDemoNoHealResult(null);
            }}
            className={cn(
              'inline-flex flex-1 items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium whitespace-nowrap transition sm:flex-none sm:px-3.5',
              selectedSite === 'spa'
                ? 'bg-[#FFFFFF] text-[#1C1D1F]'
                : 'text-[#707781] hover:text-[#1C1D1F]',
            )}
          >
            <Cpu className="h-3.5 w-3.5 shrink-0 text-[#386BE5]" />
            JS-Rendered SPA
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs text-[#707781]">
          {(selectedSite === 'spa' || matchedSite?.useHeadless || matchedSite?.renderedWithHeadless) && (
            <span className="inline-flex items-center gap-1 rounded border border-[#386BE5]/30 bg-[#EDF2FF] px-2 py-0.5 font-mono text-[10px] font-medium text-[#2458B3]">
              <Cpu className="h-3 w-3" /> Headless JS
            </span>
          )}
          {matchedSite ? (
            <>
              <StatusBadge status={matchedSite.status} />
              <span className="font-mono text-[#505967]">
                /{matchedSite.slug} · v{matchedSite.version}
              </span>
            </>
          ) : (
            <button
              type="button"
              onClick={() => void handleDiscoverLabSite()}
              disabled={discovering}
              className="inline-flex items-center gap-1.5 rounded-md bg-[#1F2125] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#111315] disabled:opacity-50"
            >
              {discovering ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <FlaskConical className="h-3.5 w-3.5" />
              )}
              Discover /lab/{selectedSite}
            </button>
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {(['v1', 'v2', 'v3', 'v4'] as LabVersion[]).map((ver) => {
          const meta = VERSION_META[ver];
          const isActive = activeVersion === ver;
          const busy = switchingVersion === ver;
          return (
            <button
              key={ver}
              type="button"
              disabled={Boolean(switchingVersion) || loadingState}
              onClick={() => void handleSwitchVersion(ver)}
              className={cn(
                'flex flex-col items-start rounded-md border p-3.5 text-left transition',
                isActive
                  ? meta.accent
                  : 'border-[#E4E7EC] bg-[#FAFAFB] text-[#505967] hover:border-zinc-300 hover:bg-[#FFFFFF]',
              )}
            >
              <div className="flex w-full items-center justify-between">
                <span className="font-mono text-xs font-bold uppercase">{meta.badge}</span>
                {busy ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : isActive ? (
                  <span className="rounded bg-zinc-900/[0.08] px-1.5 py-0.5 text-[10px] font-semibold uppercase">
                    Live
                  </span>
                ) : null}
              </div>
              <div className="mt-1.5 text-sm font-semibold">{meta.title}</div>
              <div className="mt-0.5 text-[11px] opacity-80">{meta.subtitle}</div>
            </button>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-[#E4E7EC] bg-[#FFFFFF] p-4">
        <div>
          <div className="text-xs font-semibold text-[#1C1D1F]">
            Interactive Self-Heal Demo ({selectedSite} @ {activeVersion})
          </div>
          <p className="mt-0.5 text-[11px] text-[#707781]">
            Compare raw selector failure against automatic repair.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={demoRunning || discovering}
            onClick={() => void runDemoInvoke(true)}
            className="inline-flex items-center gap-1.5 rounded-md border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs font-medium text-amber-900 hover:bg-amber-500/20 disabled:opacity-50"
          >
            <ShieldAlert className="h-3.5 w-3.5" />
            Test Without Healing
          </button>
          <button
            type="button"
            disabled={demoRunning || discovering}
            onClick={() => void runDemoInvoke(false)}
            className="inline-flex items-center gap-1.5 rounded-md bg-[#1F2125] px-4 py-2 text-xs font-semibold text-white hover:bg-[#111315] disabled:opacity-50"
          >
            {demoRunning ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Sparkles className="h-3.5 w-3.5" />
            )}
            Invoke & Watch Self-Heal
          </button>
        </div>
      </div>

      {(demoNoHealResult || demoResult) && (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          {demoNoHealResult && (
            <div className="rounded-md border border-[#E4E7EC] bg-[#FFFFFF] p-4">
              <div className="mb-2 flex items-center justify-between">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-amber-800">
                  <ShieldAlert className="h-4 w-4" /> Without Self-Healing
                </span>
                <span className="font-mono text-[11px] text-[#707781]">
                  {formatDuration(demoNoHealResult.durationMs)}
                </span>
              </div>
              <div className="flex items-center gap-2 text-xs">
                {demoNoHealResult.ok ? (
                  <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                ) : (
                  <XCircle className="h-4 w-4 text-rose-600" />
                )}
                <span className="font-medium text-[#1C1D1F]">
                  {demoNoHealResult.ok
                    ? `Returned ${demoNoHealResult.itemCount} items`
                    : demoNoHealResult.error ?? 'Selectors failed'}
                </span>
              </div>
              {demoNoHealResult.validation?.issues?.length > 0 && (
                <ul className="mt-2 list-disc space-y-0.5 pl-4 text-[11px] text-rose-300/90">
                  {demoNoHealResult.validation.issues.slice(0, 4).map((iss, i) => (
                    <li key={i}>{iss}</li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {demoResult && (
            <div
              className={cn(
                'rounded-md border p-4',
                demoResult.healed
                  ? 'border-sky-500/35 bg-sky-500/10'
                  : demoResult.ok
                    ? 'border-emerald-500/30 bg-emerald-500/10'
                    : 'border-rose-500/35 bg-rose-500/10',
              )}
            >
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#1C1D1F]">
                  {demoResult.healed ? (
                    <Sparkles className="h-4 w-4 text-sky-600" />
                  ) : demoResult.ok ? (
                    <Play className="h-4 w-4 text-emerald-600" />
                  ) : (
                    <AlertTriangle className="h-4 w-4 text-rose-600" />
                  )}
                  {demoResult.healed
                    ? 'Auto-Healed Successfully'
                    : demoResult.ok
                      ? 'Healthy Extraction'
                      : 'Honest Failure (No Hallucination)'}
                </span>
                <div className="flex items-center gap-2">
                  {demoResult.healEvent?.winningTier && (
                    <TierBadge tier={demoResult.healEvent.winningTier} short />
                  )}
                  <span className="font-mono text-[11px] text-[#505967]">
                    {formatDuration(demoResult.durationMs)}
                  </span>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2 text-xs text-[#1C1D1F]">
                <span>
                  {demoResult.ok
                    ? `Extracted ${demoResult.itemCount} validated items (blueprint v${demoResult.blueprintVersion}).`
                    : demoResult.error ?? 'Could not satisfy contract on this markup.'}
                </span>
                {demoResult.pagesFetched !== undefined && demoResult.pagesFetched > 1 && (
                  <span className="rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[10px] text-emerald-700">
                    {demoResult.pagesFetched} pages
                  </span>
                )}
                {demoResult.capturedApis && demoResult.capturedApis.length > 0 && (
                  <span className="rounded border border-sky-500/30 bg-sky-500/10 px-1.5 py-0.5 font-mono text-[10px] text-sky-700">
                    {demoResult.capturedApis.length} {demoResult.capturedApis.length === 1 ? 'API' : 'APIs'}
                  </span>
                )}
              </div>
              {demoResult.healEvent && demoResult.healEvent.diffs.length > 0 && (
                <div className="mt-3 space-y-1 font-mono text-[10px]">
                  {demoResult.healEvent.diffs.slice(0, 4).map((d, i) => (
                    <div key={i} className="overflow-x-auto break-all rounded bg-white/70 px-2 py-1 border border-zinc-200/70">
                      <span className="text-[#707781]">
                        {d.target === 'container' ? 'container' : d.fieldName}:{' '}
                      </span>
                      <span className="text-rose-700 line-through">{d.before}</span>{' '}
                      <span className="text-[#707781]">→</span>{' '}
                      <span className="text-emerald-700">{d.after}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="min-w-0 overflow-hidden rounded-md border border-[#E4E7EC] bg-[#FAFAFB]">
          <div className="flex items-center justify-between border-b border-[#E4E7EC] bg-[#FFFFFF] px-3 py-2">
            <span className="font-mono text-[11px] font-semibold text-emerald-700">
              Baseline HTML (v1)
            </span>
            {loadingPreview && <Loader2 className="h-3 w-3 animate-spin text-[#707781]" />}
          </div>
          <pre className="max-h-96 overflow-auto p-3 font-mono text-[10px] leading-relaxed text-[#707781]">
            {diff.baseLines.map((line, i) => (
              <div
                key={i}
                className={cn(
                  'whitespace-pre px-1',
                  line.changed && activeVersion !== 'v1' && 'diff-line-del',
                )}
              >
                {line.text || ' '}
              </div>
            ))}
          </pre>
        </div>

        <div className="min-w-0 overflow-hidden rounded-md border border-[#E4E7EC] bg-[#FAFAFB]">
          <div className="flex items-center justify-between border-b border-[#E4E7EC] bg-[#FFFFFF] px-3 py-2">
            <span className="font-mono text-[11px] font-semibold text-sky-700">
              Active HTML ({activeVersion} — {VERSION_META[activeVersion].title})
            </span>
            {loadingPreview && <Loader2 className="h-3 w-3 animate-spin text-[#707781]" />}
          </div>
          <pre className="max-h-96 overflow-auto p-3 font-mono text-[10px] leading-relaxed text-[#707781]">
            {diff.targetLines.map((line, i) => (
              <div
                key={i}
                className={cn(
                  'whitespace-pre px-1',
                  line.changed && activeVersion !== 'v1' && 'diff-line-add',
                )}
              >
                {line.text || ' '}
              </div>
            ))}
          </pre>
        </div>
      </div>
    </div>
  );
};
