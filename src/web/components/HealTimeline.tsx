import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  History,
  Loader2,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  X,
  XCircle,
} from 'lucide-react';
import type {
  BlueprintRevision,
  HealEvent,
  HealTier,
  SiteBlueprint,
} from '../../shared/types';
import { api } from '../api/client';
import {
  CanaryBadge,
  cn,
  ConfirmDialog,
  EmptyState,
  ErrorBanner,
  formatDuration,
  formatRelativeTime,
  SectionHeader,
  TierBadge,
} from './ui';

interface HealTimelineProps {
  sites: SiteBlueprint[];
  activeSite: SiteBlueprint | null;
  refreshKey?: number;
  onSiteUpdated: (site: SiteBlueprint) => void;
  onToast: (tone: 'success' | 'error' | 'info' | 'warning', title: string, desc?: string) => void;
}

const STATUS_META: Record<
  HealEvent['status'],
  { label: string; badgeClass: string }
> = {
  healed: {
    label: 'Healed',
    badgeClass: 'bg-emerald-500/10 text-emerald-700 border-emerald-500/25',
  },
  pending: {
    label: 'Pending Approval',
    badgeClass: 'bg-amber-500/15 text-amber-900 border-amber-500/35',
  },
  rejected: {
    label: 'Rejected',
    badgeClass: 'bg-[#FFFFFF] text-[#505967] border-zinc-300/90',
  },
  rolled_back: {
    label: 'Rolled Back',
    badgeClass: 'bg-sky-500/10 text-sky-700 border-sky-500/25',
  },
  transient_error: {
    label: 'Transient Error',
    badgeClass: 'bg-amber-500/10 text-amber-800 border-amber-500/25',
  },
  failed: {
    label: 'Failed',
    badgeClass: 'bg-rose-500/10 text-rose-700 border-rose-500/25',
  },
};

const ValidationSummaryBlock: React.FC<{
  validationSummary?: HealEvent['validationSummary'];
}> = ({ validationSummary }) => {
  if (!validationSummary) return null;
  const reqPct = Math.round(validationSummary.requiredCoverage * 100);
  const missingGapPct = Math.max(0, 100 - reqPct);
  const typePct = Math.round(validationSummary.typeAccuracy * 100);
  return (
    <div className="rounded border border-[#E4E7EC] bg-[#FAFAFB] p-3">
      <div className="mb-2 text-[10px] font-semibold uppercase tracking-wider text-[#707781]">
        Validation Summary
      </div>
      <div className="flex flex-wrap gap-4 font-mono text-xs text-[#505967]">
        <span>items: {validationSummary.itemCount}</span>
        <span>
          required: {reqPct}%
          {missingGapPct > 0 ? ` (${missingGapPct}% missing)` : ' (0% missing)'}
        </span>
        <span>type acc: {typePct}%</span>
        <span>kind: {validationSummary.failureKind}</span>
      </div>
      {validationSummary.issues.length > 0 && (
        <ul className="mt-2 list-disc space-y-0.5 pl-4 text-[11px] text-rose-700">
          {validationSummary.issues.map((issue, idx) => (
            <li key={idx}>{issue}</li>
          ))}
        </ul>
      )}
    </div>
  );
};

const SampleComparisonPanels: React.FC<{
  beforeSamples?: Record<string, unknown>[];
  afterSamples?: Record<string, unknown>[];
}> = ({ beforeSamples, afterSamples }) => {
  const hasBefore = Boolean(beforeSamples && beforeSamples.length > 0);
  const hasAfter = Boolean(afterSamples && afterSamples.length > 0);
  if (!hasBefore && !hasAfter) return null;
  return (
    <div className="min-w-0">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <span className="text-[10px] font-semibold uppercase tracking-wider text-[#707781]">
          Before vs. After Sample Data
        </span>
        <span className="font-mono text-[10px] text-[#707781]">
          Sample preview (first 2 rows, truncated)
        </span>
      </div>
      <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
        <div className="min-w-0 overflow-hidden rounded-lg border border-rose-500/25 bg-[#FFFFFF]">
          <div className="flex items-center justify-between border-b border-rose-500/20 bg-rose-500/10 px-2.5 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-rose-700">
            <span>Before</span>
            <span className="font-mono font-normal">
              {hasBefore ? `${beforeSamples!.length} ${beforeSamples!.length === 1 ? 'row' : 'rows'}` : 'empty'}
            </span>
          </div>
          <pre className="max-h-52 overflow-auto p-2.5 font-mono text-[10px] leading-relaxed text-[#505967]">
            {hasBefore ? JSON.stringify(beforeSamples, null, 2) : '(no valid sample rows)'}
          </pre>
        </div>
        <div className="min-w-0 overflow-hidden rounded-lg border border-emerald-500/25 bg-[#FFFFFF]">
          <div className="flex items-center justify-between border-b border-emerald-500/20 bg-emerald-500/10 px-2.5 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-emerald-700">
            <span>After</span>
            <span className="font-mono font-normal">
              {hasAfter ? `${afterSamples!.length} ${afterSamples!.length === 1 ? 'row' : 'rows'}` : 'empty'}
            </span>
          </div>
          <pre className="max-h-52 overflow-auto p-2.5 font-mono text-[10px] leading-relaxed text-emerald-200/90">
            {hasAfter ? JSON.stringify(afterSamples, null, 2) : '(no sample rows)'}
          </pre>
        </div>
      </div>
    </div>
  );
};

const SOURCE_LABELS: Record<BlueprintRevision['source'], string> = {
  discovery: 'Discovery',
  heal_tier1: 'Tier 1 Heal',
  heal_tier2: 'Tier 2 Heal',
  heal_tier3: 'Tier 3 Heal',
  manual: 'Manual Edit',
  rollback: 'Rollback',
  growth: 'Growth',
};

export const HealTimeline: React.FC<HealTimelineProps> = ({
  sites,
  activeSite,
  refreshKey,
  onSiteUpdated,
  onToast,
}) => {
  const [filterSite, setFilterSite] = useState<string>('');
  const [filterTier, setFilterTier] = useState<HealTier | ''>('');
  const [filterOutcome, setFilterOutcome] = useState<HealEvent['status'] | ''>('');
  const [events, setEvents] = useState<HealEvent[]>([]);
  const [pendingEvents, setPendingEvents] = useState<HealEvent[]>([]);
  const [revisions, setRevisions] = useState<BlueprintRevision[]>([]);
  const [loadingEvents, setLoadingEvents] = useState(false);
  const [loadingRevisions, setLoadingRevisions] = useState(false);
  const [expandedEvents, setExpandedEvents] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [rollbackTarget, setRollbackTarget] = useState<BlueprintRevision | null>(null);
  const [rollingBack, setRollingBack] = useState(false);
  const [resolvingId, setResolvingId] = useState<string | null>(null);

  const loadEvents = useCallback(async () => {
    setLoadingEvents(true);
    setError(null);
    try {
      const [data, pending] = await Promise.all([
        api.listHealEvents({
          siteSlug: filterSite || undefined,
          tier: filterTier || undefined,
          outcome: filterOutcome || undefined,
          limit: 100,
        }),
        api.listHealEvents({
          siteSlug: filterSite || undefined,
          outcome: 'pending',
          limit: 50,
        }),
      ]);
      setEvents(data);
      setPendingEvents(pending.filter((ev) => ev.status === 'pending'));
      if (data.length > 0) {
        setExpandedEvents((prev) => (prev.size === 0 ? new Set([data[0].id]) : prev));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load self-heal events');
    } finally {
      setLoadingEvents(false);
    }
  }, [filterSite, filterTier, filterOutcome]);

  const loadRevisions = useCallback(async () => {
    if (!activeSite) {
      setRevisions([]);
      return;
    }
    setLoadingRevisions(true);
    try {
      const data = await api.listRevisions(activeSite.slug);
      setRevisions(data.sort((a, b) => b.version - a.version));
    } catch {
      setRevisions([]);
    } finally {
      setLoadingRevisions(false);
    }
  }, [activeSite]);

  useEffect(() => {
    void loadEvents();
  }, [loadEvents, refreshKey]);

  useEffect(() => {
    void loadRevisions();
  }, [loadRevisions, activeSite?.version, refreshKey]);

  const toggleEvent = (id: string) => {
    setExpandedEvents((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleRollback = async () => {
    if (!activeSite || !rollbackTarget) return;
    setRollingBack(true);
    setError(null);
    try {
      const updated = await api.rollbackRevision(
        activeSite.slug,
        rollbackTarget.version,
        `Rolled back to v${rollbackTarget.version} via Studio UI`,
      );
      onSiteUpdated(updated);
      setRollbackTarget(null);
      onToast(
        'success',
        `Rolled back to v${rollbackTarget.version}`,
        `Active blueprint is now v${updated.version}.`,
      );
      await Promise.all([loadRevisions(), loadEvents()]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Rollback failed');
    } finally {
      setRollingBack(false);
    }
  };

  const siteLookup = new Map(sites.map((s) => [s.id, s]));

  const handleApproveProposal = async (ev: HealEvent) => {
    const targetSite = siteLookup.get(ev.siteId);
    if (!targetSite) {
      const msg = 'Unable to locate site for this pending proposal.';
      setError(msg);
      onToast('error', 'Approval failed', msg);
      return;
    }
    setResolvingId(ev.id);
    setError(null);
    try {
      const { site: updatedSite, healEvent } = await api.approveHealEvent(targetSite.slug, ev.id);
      onSiteUpdated(updatedSite);
      onToast(
        'success',
        `Approved heal for ${ev.toolName}`,
        `${updatedSite.name} updated to v${healEvent.toVersion ?? updatedSite.version}.${healEvent.diffs.length < ev.diffs.length ? ' Parts that were changed meanwhile stay as they are.' : ''}`,
      );
      await Promise.all([loadEvents(), loadRevisions()]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to approve heal proposal';
      setError(msg);
      onToast('error', 'Approval failed', msg);
    } finally {
      setResolvingId(null);
    }
  };

  const handleRejectProposal = async (ev: HealEvent) => {
    const targetSite = siteLookup.get(ev.siteId);
    if (!targetSite) {
      const msg = 'Unable to locate site for this pending proposal.';
      setError(msg);
      onToast('error', 'Rejection failed', msg);
      return;
    }
    setResolvingId(ev.id);
    setError(null);
    try {
      await api.rejectHealEvent(targetSite.slug, ev.id);
      onToast(
        'info',
        `Rejected heal for ${ev.toolName}`,
        `${targetSite.name} blueprint remains unchanged.`,
      );
      await Promise.all([loadEvents(), loadRevisions()]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to reject heal proposal';
      setError(msg);
      onToast('error', 'Rejection failed', msg);
    } finally {
      setResolvingId(null);
    }
  };

  return (
    <div className="space-y-6">
      <SectionHeader
        title="Self-Heal Log"
        actions={
          <button
            type="button"
            onClick={() => {
              void loadEvents();
              void loadRevisions();
            }}
            disabled={loadingEvents}
            className="inline-flex items-center gap-1.5 rounded-md border border-[#CAD0D9] bg-[#FFFFFF] px-3 py-1.5 text-xs font-medium text-[#1C1D1F] hover:bg-[#F3F4F5] disabled:opacity-50"
          >
            <RefreshCw className={cn('h-3.5 w-3.5', loadingEvents && 'animate-spin')} />
            Refresh
          </button>
        }
      />

      {error && <ErrorBanner message={error} onDismiss={() => setError(null)} />}

      {pendingEvents.length > 0 && (
        <section
          aria-label="Pending Heal Proposals"
          className="space-y-3 rounded-md border border-amber-500/35 bg-amber-500/5 p-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <ShieldAlert className="h-4 w-4 shrink-0 text-amber-700" />
              <h2 className="text-xs font-semibold uppercase tracking-wider text-amber-900">
                Pending Heal Proposals
              </h2>
              <span className="rounded-full border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 font-mono text-[10px] font-semibold text-amber-900">
                {pendingEvents.length}
              </span>
            </div>
            <span className="text-[11px] text-amber-800">
              Review diffs before applying.
            </span>
          </div>

          <div className="space-y-3">
            {pendingEvents.map((ev) => {
              const site = siteLookup.get(ev.siteId);
              const busy = resolvingId === ev.id;
              const confidencePct = Math.round(Math.max(0, Math.min(1, ev.confidence)) * 100);
              return (
                <div
                  key={ev.id}
                  className="min-w-0 space-y-3 rounded-md border border-amber-500/30 bg-white/70 p-3.5 sm:p-4"
                >
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-xs font-semibold text-[#1C1D1F]">
                          {ev.toolName}
                        </span>
                        {site && (
                          <span className="rounded bg-[#FFFFFF] px-1.5 py-0.5 text-[10px] text-[#505967]">
                            {site.name}
                          </span>
                        )}
                        {site?.url.includes('/lab/') && (
                          <span className="rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[10px] text-amber-800">
                            Sandbox
                          </span>
                        )}
                        {ev.winningTier && <TierBadge tier={ev.winningTier} short />}
                        {ev.canaryPassed !== undefined && <CanaryBadge passed={ev.canaryPassed} />}
                        <span className="rounded border border-amber-500/35 bg-amber-500/15 px-1.5 py-0.5 font-mono text-[10px] text-amber-900">
                          Pending Approval
                        </span>
                      </div>
                      <p className="mt-1 break-words text-xs text-[#505967]">{ev.triggerReason}</p>
                      <div className="mt-1.5 flex flex-wrap items-center gap-3 font-mono text-[11px] text-[#707781]">
                        <span className="inline-flex items-center gap-1">
                          <Clock className="h-3 w-3" /> {formatRelativeTime(ev.timestamp)}
                        </span>
                        <span>v{ev.fromVersion}</span>
                        <span
                          className="text-[#505967]"
                          title="Deterministic heuristic rank, not a calibrated probability"
                        >
                          Heuristic · {confidencePct}%
                        </span>
                      </div>
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleApproveProposal(ev)}
                        className="inline-flex items-center gap-1.5 rounded-md bg-[#1F2125] px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-[#111315] disabled:opacity-50"
                      >
                        {busy ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Check className="h-3.5 w-3.5" />
                        )}
                        {ev.diffs.length > 0
                          ? `Approve & Apply (${ev.diffs.length} ${ev.diffs.length === 1 ? 'diff' : 'diffs'})`
                          : 'Approve & Apply'}
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleRejectProposal(ev)}
                        className="inline-flex items-center gap-1.5 rounded-md border border-rose-500/35 bg-[#FFFFFF] px-3 py-1.5 text-xs font-medium text-rose-700 transition hover:bg-rose-500/15 disabled:opacity-50"
                      >
                        <X className="h-3.5 w-3.5" />
                        Reject
                      </button>
                    </div>
                  </div>

                  {ev.diffs.length > 0 && (
                    <div className="space-y-1.5">
                      <div className="text-[10px] font-semibold uppercase tracking-wider text-[#707781]">
                        Proposed Selector Diffs ({ev.diffs.length})
                      </div>
                      {ev.diffs.map((d, idx) => (
                        <div
                          key={idx}
                          className="rounded border border-[#E4E7EC] bg-[#FAFAFB] p-2.5"
                        >
                          <div className="mb-1 flex items-center justify-between text-[10px] text-[#707781]">
                            <span className="font-mono font-medium uppercase">
                              {d.target === 'container'
                                ? 'Container'
                                : d.target === 'endpoint'
                                  ? 'Endpoint'
                                  : `Field: ${d.fieldName}`}
                            </span>
                            {d.beforeStrategy && d.afterStrategy && (
                              <span className="font-mono text-[#707781]">
                                {d.beforeStrategy} → {d.afterStrategy}
                              </span>
                            )}
                          </div>
                          <div className="grid grid-cols-1 gap-1.5 font-mono text-[11px] md:grid-cols-2">
                            <div className="diff-line-del overflow-x-auto break-all rounded px-2 py-1">
                              - {d.before || '(empty)'}
                            </div>
                            <div className="diff-line-add overflow-x-auto break-all rounded px-2 py-1">
                              + {d.after}
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}

                  <ValidationSummaryBlock validationSummary={ev.validationSummary} />

                  <SampleComparisonPanels
                    beforeSamples={ev.beforeSamples}
                    afterSamples={ev.afterSamples}
                  />
                </div>
              );
            })}
          </div>
        </section>
      )}

      <div className="grid grid-cols-1 gap-6 xl:grid-cols-12">
        <div className="min-w-0 space-y-4 xl:col-span-8">
          <div className="flex min-w-0 flex-wrap items-center gap-2 rounded-md border border-[#E4E7EC] bg-[#FFFFFF] p-3">
            <select
              aria-label="Filter by site"
              value={filterSite}
              onChange={(e) => setFilterSite(e.target.value)}
              className="min-w-0 max-w-full rounded-md border border-[#CAD0D9] bg-[#FAFAFB] px-2.5 py-1.5 text-xs text-[#1C1D1F] focus:border-[#386BE5] focus:outline-none"
            >
              <option value="">All Sites</option>
              {sites.map((s) => (
                <option key={s.id} value={s.slug}>
                  {s.name}
                </option>
              ))}
            </select>

            <select
              aria-label="Filter by tier"
              value={filterTier}
              onChange={(e) =>
                setFilterTier(e.target.value ? (Number(e.target.value) as HealTier) : '')
              }
              className="min-w-0 max-w-full rounded-md border border-[#CAD0D9] bg-[#FAFAFB] px-2.5 py-1.5 text-xs text-[#1C1D1F] focus:border-[#386BE5] focus:outline-none"
            >
              <option value="">All Tiers</option>
              <option value="1">Tier 1 Fallback</option>
              <option value="2">Tier 2 Deterministic</option>
              <option value="3">Tier 3 LLM</option>
            </select>

            <select
              aria-label="Filter by outcome"
              value={filterOutcome}
              onChange={(e) => setFilterOutcome(e.target.value as HealEvent['status'] | '')}
              className="min-w-0 max-w-full rounded-md border border-[#CAD0D9] bg-[#FAFAFB] px-2.5 py-1.5 text-xs text-[#1C1D1F] focus:border-[#386BE5] focus:outline-none"
            >
              <option value="">All Outcomes</option>
              <option value="pending">Pending Approval</option>
              <option value="healed">Healed</option>
              <option value="rejected">Rejected</option>
              <option value="failed">Failed</option>
              <option value="rolled_back">Rolled Back</option>
              <option value="transient_error">Transient Error</option>
            </select>

            <span className="ml-auto font-mono text-[11px] text-[#707781]">
              {events.length} {events.length === 1 ? 'event' : 'events'}
            </span>
          </div>

          {loadingEvents && events.length === 0 ? (
            <div className="flex items-center justify-center rounded-md border border-[#E4E7EC] bg-[#FAFAFB] py-14 text-xs text-[#707781]">
              <Loader2 className="mr-2 h-4 w-4 animate-spin" /> Loading self-heal events…
            </div>
          ) : events.length === 0 ? (
            <EmptyState
              icon={<Activity className="h-5 w-5" />}
              title="No self-healing events yet"
              description="Open the Drift Lab, mutate a site from v1 to v2 or v3, and run a tool to see live Tier 1–3 selector repair diffs recorded here."
            />
          ) : (
            <div className="space-y-3">
              {events.map((ev) => {
                const expanded = expandedEvents.has(ev.id);
                const site = siteLookup.get(ev.siteId);
                const statusIcon =
                  ev.status === 'healed' ? (
                    <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" />
                  ) : ev.status === 'pending' ? (
                    <ShieldAlert className="h-4 w-4 shrink-0 text-amber-700" />
                  ) : ev.status === 'rejected' ? (
                    <X className="h-4 w-4 shrink-0 text-[#707781]" />
                  ) : ev.status === 'rolled_back' ? (
                    <RotateCcw className="h-4 w-4 shrink-0 text-sky-600" />
                  ) : ev.status === 'transient_error' ? (
                    <AlertTriangle className="h-4 w-4 shrink-0 text-amber-700" />
                  ) : (
                    <XCircle className="h-4 w-4 shrink-0 text-rose-600" />
                  );
                const statusMeta = STATUS_META[ev.status] ?? STATUS_META.failed;
                const confidencePct = Math.round(Math.max(0, Math.min(1, ev.confidence)) * 100);

                return (
                  <div
                    key={ev.id}
                    className="overflow-hidden rounded-md border border-[#E4E7EC] bg-[#FFFFFF]"
                  >
                    <button
                      type="button"
                      onClick={() => toggleEvent(ev.id)}
                      className="flex w-full items-start gap-3 px-4 py-3 text-left transition hover:bg-[#FFFFFF]"
                    >
                      <div className="mt-0.5">{statusIcon}</div>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono text-xs font-semibold text-[#1C1D1F]">
                            {ev.toolName}
                          </span>
                          {site && (
                            <span className="rounded bg-[#FFFFFF] px-1.5 py-0.5 text-[10px] text-[#707781]">
                              {site.name}
                            </span>
                          )}
                          {site?.url.includes('/lab/') && (
                            <span className="rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[10px] text-amber-800">
                              Sandbox
                            </span>
                          )}
                          {ev.winningTier && <TierBadge tier={ev.winningTier} short />}
                          {ev.canaryPassed !== undefined && (
                            <CanaryBadge passed={ev.canaryPassed} />
                          )}
                          <span
                            className={cn(
                              'rounded border px-1.5 py-0.5 font-mono text-[10px]',
                              statusMeta.badgeClass,
                            )}
                          >
                            {statusMeta.label}
                          </span>
                        </div>
                        <p className="mt-1 break-words text-xs text-[#707781]">{ev.triggerReason}</p>
                        <div className="mt-2 flex flex-wrap items-center gap-3 text-[11px] text-[#707781]">
                          <span className="inline-flex items-center gap-1 font-mono">
                            <Clock className="h-3 w-3" /> {formatRelativeTime(ev.timestamp)}
                          </span>
                          <span className="font-mono">{formatDuration(ev.durationMs)}</span>
                          <span className="font-mono">
                            v{ev.fromVersion}
                            {ev.toVersion ? ` → v${ev.toVersion}` : ''}
                          </span>
                          {ev.resolvedAt && (
                            <span className="font-mono text-[#707781]">
                              resolved {formatRelativeTime(ev.resolvedAt)}
                            </span>
                          )}
                          <span
                            className="inline-flex items-center gap-1.5"
                            title="Deterministic heuristic rank, not a calibrated probability"
                          >
                            <span>Heuristic</span>
                            <span className="h-1.5 w-16 overflow-hidden rounded-full bg-[#FFFFFF]">
                              <span
                                className={cn(
                                  'block h-full rounded-full',
                                  confidencePct >= 75
                                    ? 'bg-emerald-400'
                                    : confidencePct >= 45
                                      ? 'bg-amber-400'
                                      : 'bg-rose-400',
                                )}
                                style={{ width: `${confidencePct}%` }}
                              />
                            </span>
                            <span className="font-mono text-[#505967]">Heuristic · {confidencePct}%</span>
                          </span>
                        </div>
                      </div>
                      {expanded ? (
                        <ChevronDown className="mt-1 h-4 w-4 shrink-0 text-[#707781]" />
                      ) : (
                        <ChevronRight className="mt-1 h-4 w-4 shrink-0 text-[#707781]" />
                      )}
                    </button>

                    {expanded && (
                      <div className="space-y-4 border-t border-[#E4E7EC] bg-[#FAFAFB] p-4">
                        {ev.status === 'pending' && (
                          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3">
                            <span className="mr-auto text-xs font-medium text-amber-900">
                              Awaiting your review before modifying the blueprint.
                            </span>
                            <button
                              type="button"
                              disabled={resolvingId === ev.id}
                              onClick={() => void handleApproveProposal(ev)}
                              className="inline-flex items-center gap-1.5 rounded-md bg-[#1F2125] px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-[#111315] disabled:opacity-50"
                            >
                              {resolvingId === ev.id ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <Check className="h-3.5 w-3.5" />
                              )}
                              {ev.diffs.length > 0
                                ? `Approve & Apply (${ev.diffs.length} ${ev.diffs.length === 1 ? 'diff' : 'diffs'})`
                                : 'Approve & Apply'}
                            </button>
                            <button
                              type="button"
                              disabled={resolvingId === ev.id}
                              onClick={() => void handleRejectProposal(ev)}
                              className="inline-flex items-center gap-1.5 rounded-md border border-rose-500/35 bg-[#FFFFFF] px-3 py-1.5 text-xs font-medium text-rose-700 transition hover:bg-rose-500/15 disabled:opacity-50"
                            >
                              <X className="h-3.5 w-3.5" />
                              Reject
                            </button>
                          </div>
                        )}

                        {(ev.canaryPassed !== undefined ||
                          (ev.canaryNotes && ev.canaryNotes.length > 0)) && (
                          <div className="rounded border border-[#E4E7EC] bg-[#FFFFFF] p-3">
                            <div className="text-[10px] font-semibold uppercase tracking-wider text-[#707781]">
                              Canary Checks
                            </div>
                            {ev.canaryNotes && ev.canaryNotes.length > 0 && (
                              <ul className="mt-2 list-disc space-y-0.5 pl-4 text-[11px] text-[#505967]">
                                {ev.canaryNotes.map((note, idx) => (
                                  <li key={idx} className="[overflow-wrap:anywhere]">
                                    {note}
                                  </li>
                                ))}
                              </ul>
                            )}
                          </div>
                        )}

                        {ev.diffs.length > 0 && (
                          <div>
                            <div className="mb-2 text-[10px] font-semibold uppercase tracking-wider text-[#707781]">
                              Selector Diffs ({ev.diffs.length})
                            </div>
                            <div className="space-y-2">
                              {ev.diffs.map((d, idx) => (
                                <div
                                  key={idx}
                                  className="rounded border border-[#E4E7EC] bg-[#FAFAFB] p-2.5"
                                >
                                  <div className="mb-1.5 flex items-center justify-between text-[10px] text-[#707781]">
                                    <span className="font-mono font-medium uppercase">
                                      {d.target === 'container'
                                        ? 'Container'
                                        : d.target === 'endpoint'
                                          ? 'Endpoint'
                                          : `Field: ${d.fieldName}`}
                                    </span>
                                    {d.beforeStrategy && d.afterStrategy && (
                                      <span className="font-mono text-[#707781]">
                                        {d.beforeStrategy} → {d.afterStrategy}
                                      </span>
                                    )}
                                  </div>
                                  <div className="grid grid-cols-1 gap-1.5 font-mono text-[11px] md:grid-cols-2">
                                    <div className="diff-line-del overflow-x-auto break-all rounded px-2 py-1">
                                      - {d.before || '(empty)'}
                                    </div>
                                    <div className="diff-line-add overflow-x-auto break-all rounded px-2 py-1">
                                      + {d.after}
                                    </div>
                                  </div>
                                </div>
                              ))}
                            </div>
                          </div>
                        )}

                        <ValidationSummaryBlock validationSummary={ev.validationSummary} />

                        <SampleComparisonPanels
                          beforeSamples={ev.beforeSamples}
                          afterSamples={ev.afterSamples}
                        />

                        {ev.attempts.length > 0 && (
                          <div>
                            <div className="mb-2 text-[10px] font-semibold uppercase tracking-wider text-[#707781]">
                              Tier Attempts
                            </div>
                            <div className="space-y-1.5">
                              {ev.attempts.map((a, idx) => (
                                <div
                                  key={idx}
                                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[#E4E7EC] bg-[#FAFAFB] px-3 py-2 text-xs"
                                >
                                  <div className="flex items-center gap-2">
                                    <TierBadge tier={a.tier} short />
                                    <span className="font-mono text-[11px] text-[#1C1D1F]">
                                      {a.strategyName}
                                    </span>
                                    <span
                                      className={cn(
                                        'text-[11px] font-medium',
                                        a.succeeded ? 'text-emerald-600' : 'text-rose-600',
                                      )}
                                    >
                                      {a.succeeded ? 'succeeded' : 'rejected'}
                                    </span>
                                  </div>
                                  <div className="font-mono text-[10px] text-[#707781]">
                                    {Math.round(a.confidence * 100)}% · {formatDuration(a.durationMs)}
                                  </div>
                                  <div className="w-full break-words text-[11px] text-[#707781]">{a.reason}</div>
                                </div>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="min-w-0 xl:col-span-4">
          <div className="rounded-md border border-[#E4E7EC] bg-[#FFFFFF] p-4">
            <div className="mb-3 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <History className="h-4 w-4 text-emerald-600" />
                <h2 className="text-xs font-semibold uppercase tracking-wider text-[#1C1D1F]">
                  Revision History
                </h2>
              </div>
              {activeSite && (
                <span className="font-mono text-[10px] text-[#707781]">/{activeSite.slug}</span>
              )}
            </div>

            {!activeSite ? (
              <p className="text-xs text-[#707781]">
                Select a site in the sidebar to inspect and roll back its blueprint revisions.
              </p>
            ) : loadingRevisions && revisions.length === 0 ? (
              <div className="flex items-center py-6 text-xs text-[#707781]">
                <Loader2 className="mr-2 h-3.5 w-3.5 animate-spin" /> Loading revisions…
              </div>
            ) : revisions.length === 0 ? (
              <p className="text-xs text-[#707781]">No revisions recorded yet.</p>
            ) : (
              <div className="relative space-y-2.5 before:absolute before:bottom-3 before:left-[11px] before:top-3 before:w-px before:bg-zinc-800">
                {revisions.map((rev) => {
                  const isCurrent = rev === revisions[0];
                  return (
                    <div key={rev.id} className="relative pl-7">
                      <span
                        className={cn(
                          'absolute left-1.5 top-2 h-2.5 w-2.5 rounded-full border-2 border-zinc-950',
                          isCurrent ? 'bg-emerald-400' : 'bg-zinc-600',
                        )}
                      />
                      <div
                        className={cn(
                          'rounded-lg border p-3',
                          isCurrent
                            ? 'border-emerald-500/30 bg-emerald-500/5'
                            : 'border-[#E4E7EC] bg-[#FAFAFB]',
                        )}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-1.5">
                            <span className="font-mono text-xs font-semibold text-[#1C1D1F]">
                              v{rev.version}
                            </span>
                            <span className="rounded bg-[#FFFFFF] px-1.5 py-0.5 text-[10px] text-[#505967]">
                              {SOURCE_LABELS[rev.source] ?? rev.source}
                            </span>
                          </div>
                          {isCurrent ? (
                            <span className="text-[10px] font-medium text-emerald-600">Active</span>
                          ) : (
                            <button
                              type="button"
                              onClick={() => setRollbackTarget(rev)}
                              className="inline-flex items-center gap-1 rounded border border-[#CAD0D9] bg-[#FFFFFF] px-2 py-0.5 text-[10px] font-medium text-[#1C1D1F] transition hover:border-amber-500/40 hover:bg-amber-500/15 hover:text-amber-900"
                            >
                              <RotateCcw className="h-2.5 w-2.5" /> Rollback
                            </button>
                          )}
                        </div>
                        <p className="mt-1 break-words text-[11px] leading-snug text-[#707781]">{rev.reason}</p>
                        <div className="mt-1.5 font-mono text-[10px] text-[#707781]">
                          {formatRelativeTime(rev.createdAt)} · {rev.blueprint.tools.length} tools
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>

      <ConfirmDialog
        open={Boolean(rollbackTarget)}
        title={`Rollback to v${rollbackTarget?.version}`}
        description={`Restore ${activeSite?.name}'s blueprint to revision v${rollbackTarget?.version} (${rollbackTarget?.reason}). A new revision snapshot will be created so history remains immutable.`}
        confirmLabel="Rollback Blueprint"
        busy={rollingBack}
        onConfirm={() => void handleRollback()}
        onCancel={() => setRollbackTarget(null)}
      />
    </div>
  );
};
