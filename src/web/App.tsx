import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { KeyRound, Loader2, Lock } from 'lucide-react';
import { suggestedApis } from '../shared/capturedApis';
import { branchName, findBranch } from '../shared/siteTree';
import type { ActionRequest, SiteBlueprint, StudioEvent } from '../shared/types';
import {
  api,
  ApiError,
  clearStoredApiToken,
  getStoredApiToken,
  setStoredApiToken,
  setUnauthorizedHandler,
  subscribeStudioEvents,
} from './api/client';
import { BlueprintInspector } from './components/BlueprintInspector';
import { countOf, foundText } from './components/BranchTree';
import { CommandPalette } from './components/CommandPalette';
import { DiscoverModal } from './components/DiscoverModal';
import { DriftLabPanel } from './components/DriftLabPanel';
import { HealTimeline } from './components/HealTimeline';
import { RequestsPanel } from './components/RequestsPanel';
import { SettingsPanel } from './components/SettingsPanel';
import { Sidebar, type StudioTab } from './components/Sidebar';
import { SiteMap } from './components/SiteMap';
import { ToolPlayground } from './components/ToolPlayground';
import {
  ErrorBanner,
  ToastContainer,
  type ToastMessage,
} from './components/ui';

declare global {
  interface Window {
    unlatchDesktop?: { onOpenRequests(listener: () => void): void };
  }
}

function newerOf(held: SiteBlueprint | undefined, incoming: SiteBlueprint): SiteBlueprint {
  return held?.id === incoming.id && held.updatedAt > incoming.updatedAt ? held : incoming;
}

export function App() {
  const [sites, setSites] = useState<SiteBlueprint[]>([]);
  const [requests, setRequests] = useState<ActionRequest[]>([]);
  const lastRequestsLoad = useRef(0);
  const [activeSlug, setActiveSlug] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<StudioTab>('playground');
  const [loadingSites, setLoadingSites] = useState(true);
  const [globalError, setGlobalError] = useState<string | null>(null);
  const [discoverOpen, setDiscoverOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [requestedTool, setRequestedTool] = useState<{
    slug: string;
    toolName: string;
    nonce: number;
  } | null>(null);
  const [requestedBranchId, setRequestedBranchId] = useState<string | null>(null);
  const [contentChangeSignal, setContentChangeSignal] = useState<{
    siteSlug: string;
    toolName?: string;
    nonce: number;
  } | null>(null);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const [authRequired, setAuthRequired] = useState(false);
  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [hasToken, setHasToken] = useState(() => Boolean(getStoredApiToken()));
  const [studioReady, setStudioReady] = useState(false);
  const [studioRefreshNonce, setStudioRefreshNonce] = useState(0);
  const [unlockTokenInput, setUnlockTokenInput] = useState('');
  const [unlockError, setUnlockError] = useState<string | null>(null);
  const [unlocking, setUnlocking] = useState(false);

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const pushToast = useCallback(
    (
      tone: ToastMessage['tone'],
      title: string,
      description?: string,
      action?: ToastMessage['action'],
      requestId?: string,
    ) => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      setToasts((prev) => [...prev.slice(-3), { id, tone, title, description, action, requestId }]);
      const expire = () => {
        if (document.querySelector('#notices:hover')) window.setTimeout(expire, 1000);
        else dismissToast(id);
      };
      window.setTimeout(expire, action ? 12000 : 4500);
    },
    [dismissToast],
  );

  const loadSites = useCallback(async (options?: { silent?: boolean }) => {
    const silent = Boolean(options?.silent);
    if (!silent) {
      setLoadingSites(true);
      setGlobalError(null);
    }
    try {
      const list = await api.listSites();
      setSites((prev) =>
        list.map((site) => newerOf(prev.find(({ id }) => id === site.id), site)),
      );
      setActiveSlug((curr) => {
        if (curr && list.some((s) => s.slug === curr)) return curr;
        return list[0]?.slug ?? null;
      });
      return list;
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setAuthRequired(true);
        setAuthModalOpen(true);
        setGlobalError(null);
      } else if (!silent) {
        setGlobalError(
          err instanceof Error
            ? `${err.message} — ensure the unlatch server is running on port 4321.`
            : 'Could not connect to the unlatch backend.',
        );
      }
    } finally {
      if (!silent) {
        setLoadingSites(false);
      }
    }
  }, []);

  const loadRequests = useCallback(async () => {
    const load = ++lastRequestsLoad.current;
    const list = await api.listRequests();
    if (load === lastRequestsLoad.current) setRequests(list);
    return list;
  }, []);

  const showAsked = useCallback(
    (asked: ActionRequest) => {
      setRequests((prev) => [asked, ...prev.filter(({ id }) => id !== asked.id)]);
      void loadRequests().catch(() => undefined);
    },
    [loadRequests],
  );

  useLayoutEffect(() => {
    const isDone = (requestId: string) =>
      activeTab === 'requests' || requests.some(({ id, state }) => id === requestId && state !== 'waiting');
    for (const { id, requestId } of toasts) if (requestId && isDone(requestId)) dismissToast(id);
  }, [toasts, activeTab, requests, dismissToast]);

  const announceRequest = useCallback(
    async ({ type, data }: StudioEvent) => {
      const list = await loadRequests().catch(() => undefined);
      const request = list?.find(({ id }) => id === data?.requestId);
      if (type !== 'request_waiting' || request?.state !== 'waiting' || request.origin === 'Studio') return;
      pushToast(
        'warning',
        `${request.siteName} is waiting for your answer`,
        request.toolName,
        { label: 'Open', onClick: () => setActiveTab('requests') },
        request.id,
      );
    },
    [loadRequests, pushToast],
  );

  const announceProposal = useCallback(
    async ({ siteId, siteSlug, summary, data }: StudioEvent) => {
      const list = await loadSites({ silent: true });
      const site = list?.find(({ id }) => id === siteId);
      const branch = findBranch(site?.tree ?? [], String(data?.branchId));
      pushToast(
        'warning',
        `Agent proposal: ${site?.name ?? siteSlug}`,
        branch ? `${branchName(branch)} waits for your approval.` : summary,
        site && {
          label: 'Open Map',
          onClick: () => {
            setActiveSlug(site.slug);
            setActiveTab('map');
            if (branch) setRequestedBranchId(branch.id);
          },
        },
      );
    },
    [loadSites, pushToast],
  );

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setAuthRequired(true);
      setAuthModalOpen(true);
    });
    return () => {
      setUnauthorizedHandler(null);
    };
  }, []);

  useEffect(() => {
    window.unlatchDesktop?.onOpenRequests(() => setActiveTab('requests'));
  }, []);

  useEffect(() => {
    let cancelled = false;
    const boot = async () => {
      try {
        const health = await api.getHealth();
        if (cancelled) return;
        const required = Boolean(health.authRequired ?? health.security?.authRequired);
        setAuthRequired(required);
        if (required && !getStoredApiToken()) {
          setLoadingSites(false);
          setAuthModalOpen(true);
          return;
        }
      } catch {
        if (cancelled) return;
      }
      await loadSites();
      if (!cancelled) {
        setStudioReady(true);
      }
    };
    void boot();
    return () => {
      cancelled = true;
    };
  }, [loadSites]);

  useEffect(() => {
    if (!studioReady || authModalOpen || (authRequired && !hasToken)) {
      return;
    }
    const reloadRequests = () => void loadRequests().catch(() => undefined);
    return subscribeStudioEvents(reloadRequests, (event) => {
      if (
        event.type === 'site_updated' ||
        event.type === 'request_updated' ||
        event.type === 'heal_event' ||
        event.type === 'pending_heal' ||
        event.type === 'watchdog_result'
      ) {
        void loadSites({ silent: true });
      }
      if (
        event.type === 'heal_event' ||
        event.type === 'pending_heal' ||
        event.type === 'watchdog_result'
      ) {
        setStudioRefreshNonce((n) => n + 1);
      }

      if (event.type === 'request_waiting' || event.type === 'request_updated') {
        void announceRequest(event);
      } else if (event.type === 'pending_growth') {
        void announceProposal(event);
      } else if (event.type === 'pending_heal') {
        pushToast(
          'warning',
          `Heal proposed: ${event.toolName ?? event.siteSlug ?? 'tool'}`,
          event.summary,
        );
      } else if (event.type === 'heal_event') {
        const status =
          event.data && typeof event.data.status === 'string'
            ? event.data.status
            : undefined;
        const tone: ToastMessage['tone'] =
          status === 'healed'
            ? 'success'
            : status === 'pending'
              ? 'warning'
              : status === 'failed'
                ? 'error'
                : 'info';
        pushToast(tone, event.toolName ? `Heal event: ${event.toolName}` : 'Heal event', event.summary);
      } else if (event.type === 'content_changed') {
        if (event.siteSlug) {
          setContentChangeSignal({
            siteSlug: event.siteSlug,
            toolName: event.toolName,
            nonce: Date.now(),
          });
        }
        pushToast(
          'info',
          event.toolName ? `Content changed: ${event.toolName}` : 'Content changed',
          event.summary,
        );
      } else if (event.type === 'auth_expired') {
        pushToast(
          'warning',
          `Session expired: ${event.siteSlug ?? 'site'}`,
          event.summary,
        );
      } else if (event.type === 'watchdog_result') {
        const healedCount =
          event.data && typeof event.data.healedCount === 'number'
            ? event.data.healedCount
            : 0;
        const pendingCount =
          event.data && typeof event.data.pendingCount === 'number'
            ? event.data.pendingCount
            : 0;
        const failedCount =
          event.data && typeof event.data.failedCount === 'number'
            ? event.data.failedCount
            : 0;
        if (healedCount > 0 || pendingCount > 0 || failedCount > 0) {
          pushToast(
            pendingCount > 0 ? 'warning' : failedCount > 0 ? 'error' : 'info',
            'Watchdog completed',
            event.summary,
          );
        }
      }
    });
  }, [
    studioReady,
    authModalOpen,
    authRequired,
    hasToken,
    loadSites,
    loadRequests,
    pushToast,
    announceProposal,
    announceRequest,
  ]);

  const handleUnlockSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = unlockTokenInput.trim();
    if (!trimmed) {
      setUnlockError('Enter your UNLATCH_API_TOKEN.');
      return;
    }
    setUnlocking(true);
    setUnlockError(null);
    try {
      const list = await api.validateToken(trimmed);
      setStoredApiToken(trimmed);
      setHasToken(true);
      setAuthModalOpen(false);
      setStudioReady(true);
      setUnlockTokenInput('');
      setGlobalError(null);
      setSites(list);
      setActiveSlug((curr) => {
        if (curr && list.some((s) => s.slug === curr)) return curr;
        return list[0]?.slug ?? null;
      });
      setLoadingSites(false);
      pushToast('success', 'Studio unlocked', 'Bearer token saved for this browser session.');
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setUnlockError('Invalid API token. Verify UNLATCH_API_TOKEN and try again.');
      } else {
        setUnlockError(err instanceof Error ? err.message : 'Unable to validate API token.');
      }
    } finally {
      setUnlocking(false);
    }
  };

  const handleTokenCleared = useCallback(() => {
    clearStoredApiToken();
    setHasToken(false);
    if (authRequired) {
      setUnlockError(null);
      setAuthModalOpen(true);
    }
  }, [authRequired]);

  const activeSite = sites.find((s) => s.slug === activeSlug) ?? null;

  const upsertSite = useCallback((site: SiteBlueprint) => {
    setSites((prev) => {
      const idx = prev.findIndex((s) => s.slug === site.slug || s.id === site.id);
      if (idx === -1) return [site, ...prev];
      const next = prev.slice();
      next[idx] = newerOf(prev[idx], site);
      return next;
    });
  }, []);

  const handleSiteDiscovered = useCallback(
    (site: SiteBlueprint) => {
      const suggested = suggestedApis(site).length;
      upsertSite(site);
      setActiveSlug(site.slug);
      setActiveTab('playground');
      pushToast(
        'success',
        `Discovered ${site.name}`,
        `Synthesized ${site.tools.length} tool(s) at blueprint v${site.version}. ${foundText(site.tree)}${suggested > 0 ? ` ${countOf(suggested, 'API')} suggested.` : ''}`,
      );
    },
    [upsertSite, pushToast],
  );

  useEffect(() => {
    const handleGlobalKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        if (authModalOpen) return;
        e.preventDefault();
        setPaletteOpen((prev) => !prev);
      }
    };
    window.addEventListener('keydown', handleGlobalKey);
    return () => window.removeEventListener('keydown', handleGlobalKey);
  }, [authModalOpen]);

  const handlePaletteHealthCheck = useCallback(async () => {
    if (!activeSite) return;
    try {
      const check = await api.checkSite(activeSite.slug);
      const updated = await api.getSite(activeSite.slug);
      upsertSite(updated);
      pushToast(
        check.status === 'healthy' || check.status === 'healed' ? 'success' : 'warning',
        `Health check: ${check.status}`,
        check.healedAny
          ? 'One or more drifted tools were auto-healed.'
          : `Checked ${check.toolResults.length} tools in ${check.durationMs}ms.`,
      );
    } catch (err) {
      pushToast(
        'error',
        'Health check failed',
        err instanceof Error ? err.message : 'Unable to check site health.',
      );
    }
  }, [activeSite, upsertSite, pushToast]);

  const handlePaletteToggleCodeMode = useCallback(async () => {
    if (!activeSite) return;
    const next = !activeSite.mcpCodeMode;
    try {
      const updated = await api.patchSite(activeSite.slug, { mcpCodeMode: next });
      upsertSite(updated);
      pushToast(
        'success',
        next ? 'MCP Code Mode enabled' : 'MCP Code Mode disabled',
        `/${updated.slug} now exposes ${next ? 'describe_tools + execute_code' : 'individual tools'}.`,
      );
    } catch (err) {
      pushToast(
        'error',
        'Failed to update Code Mode',
        err instanceof Error ? err.message : 'Could not save mcpCodeMode setting.',
      );
    }
  }, [activeSite, upsertSite, pushToast]);

  const openTool = useCallback((slug: string, toolName: string) => {
    setActiveSlug(slug);
    setActiveTab('playground');
    setRequestedTool({ slug, toolName, nonce: Date.now() });
  }, []);

  const handleSiteDeleted = useCallback((slug: string) => {
    setSites((prev) => {
      const next = prev.filter((s) => s.slug !== slug);
      setActiveSlug((curr) => (curr === slug ? next[0]?.slug ?? null : curr));
      return next;
    });
  }, []);

  return (
    <div className="flex h-full flex-col overflow-hidden bg-[#FFFFFF] text-[#1C1D1F]">
      <Sidebar
        sites={sites}
        activeSlug={activeSlug}
        activeTab={activeTab}
        waitingCount={requests.filter(({ state }) => state === 'waiting').length}
        loading={loadingSites}
        mobileOpen={mobileMenuOpen}
        onOpenMobile={() => setMobileMenuOpen(true)}
        onCloseMobile={() => setMobileMenuOpen(false)}
        onSelectSite={(slug) => {
          setActiveSlug(slug);
          if (activeTab === 'settings' || activeTab === 'requests') setActiveTab('playground');
        }}
        onSelectTab={setActiveTab}
        onOpenDiscover={() => setDiscoverOpen(true)}
        onOpenCommandPalette={() => setPaletteOpen(true)}
        onRefresh={() => void loadSites()}
      />

      <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-[#FFFFFF]">
        {globalError && (
          <div className="shrink-0 border-b border-[#E4E7EC] px-4 py-3 lg:px-6">
            <ErrorBanner
              title="Connection issue"
              message={globalError}
              onDismiss={() => setGlobalError(null)}
            />
          </div>
        )}

        {activeTab === 'playground' ? (
          <div className="min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden lg:flex lg:flex-col lg:overflow-hidden">
            <ToolPlayground
              site={activeSite}
              requestedTool={
                activeSite && requestedTool?.slug === activeSite.slug
                  ? { toolName: requestedTool.toolName, nonce: requestedTool.nonce }
                  : null
              }
              onRequestedToolShown={() => setRequestedTool(null)}
              contentChangeSignal={contentChangeSignal}
              requests={requests}
              onRequestsChanged={loadRequests}
              onAsked={showAsked}
              onSiteUpdated={upsertSite}
              onOpenDiscover={() => setDiscoverOpen(true)}
              onJumpToHealLog={() => setActiveTab('heal-log')}
            />
          </div>
        ) : (
          <div className="min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden px-4 py-5 sm:px-6 sm:py-6 lg:px-8">
            <div className="mx-auto w-full min-w-0 max-w-6xl space-y-6">
              {activeTab === 'map' && (
                <SiteMap
                  site={activeSite}
                  requestedBranchId={requestedBranchId}
                  onRequestedBranchShown={() => setRequestedBranchId(null)}
                  onSiteUpdated={upsertSite}
                  onToast={pushToast}
                  onOpenDiscover={() => setDiscoverOpen(true)}
                  onOpenTool={(toolName) => activeSite && openTool(activeSite.slug, toolName)}
                />
              )}

              {activeTab === 'blueprint' && (
                <BlueprintInspector
                  site={activeSite}
                  onSiteUpdated={upsertSite}
                  onSiteDeleted={handleSiteDeleted}
                  onToast={pushToast}
                  onOpenDiscover={() => setDiscoverOpen(true)}
                />
              )}

              {activeTab === 'requests' && (
                <RequestsPanel requests={requests} onChanged={loadRequests} onToast={pushToast} />
              )}

              {activeTab === 'heal-log' && (
                <HealTimeline
                  sites={sites}
                  activeSite={activeSite}
                  refreshKey={studioRefreshNonce}
                  onSiteUpdated={upsertSite}
                  onToast={pushToast}
                />
              )}

              {activeTab === 'drift-lab' && (
                <DriftLabPanel
                  sites={sites}
                  onSiteDiscovered={handleSiteDiscovered}
                  onSiteUpdated={upsertSite}
                  onToast={pushToast}
                />
              )}

              {activeTab === 'settings' && (
                <SettingsPanel
                  onToast={pushToast}
                  onSitesChanged={() => void loadSites()}
                  authTokenPresent={hasToken}
                  onTokenCleared={handleTokenCleared}
                />
              )}
            </div>
          </div>
        )}
      </main>

      <DiscoverModal
        open={discoverOpen}
        onClose={() => setDiscoverOpen(false)}
        onDiscovered={handleSiteDiscovered}
      />

      <CommandPalette
        open={paletteOpen}
        sites={sites}
        activeSite={activeSite}
        onClose={() => setPaletteOpen(false)}
        onSelectSite={(slug, tab) => {
          setActiveSlug(slug);
          setActiveTab(tab);
        }}
        onSelectTool={openTool}
        onSelectTab={setActiveTab}
        onOpenDiscover={() => setDiscoverOpen(true)}
        onRunHealthCheck={() => void handlePaletteHealthCheck()}
        onToggleCodeMode={() => void handlePaletteToggleCodeMode()}
      />

      {authModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="unlock-studio-title"
          className="fixed inset-0 z-[70] flex items-center justify-center bg-[#1C1D1F]/35 p-4"
        >
          <div className="w-full max-w-md min-w-0 rounded-lg border border-[#CAD0D9] bg-[#FFFFFF] p-5 shadow-xl shadow-slate-900/12 sm:p-6">
            <div className="mb-4 flex items-start gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded border border-[#E4E7EC] bg-[#FAFAFB] text-[#1C1D1F]">
                <Lock className="h-5 w-5" />
              </div>
              <div className="min-w-0">
                <h2
                  id="unlock-studio-title"
                  className="text-base font-medium tracking-[-0.02em] text-[#1C1D1F]"
                >
                  Unlock Studio
                </h2>
                <p className="mt-0.5 text-xs leading-relaxed text-[#707781] [overflow-wrap:anywhere]">
                  This server requires a Bearer token. Enter{' '}
                  <span className="font-mono text-[#1C1D1F]">UNLATCH_API_TOKEN</span> to access
                  the Studio UI.
                </p>
              </div>
            </div>

            <form onSubmit={handleUnlockSubmit} className="space-y-4">
              <div>
                <label
                  htmlFor="unlock-token-input"
                  className="mb-1.5 flex items-center gap-1.5 font-mono text-[10.5px] font-medium uppercase tracking-[0.06em] text-[#505967]"
                >
                  <KeyRound className="h-3.5 w-3.5 text-[#707781]" />
                  API Token
                </label>
                <input
                  id="unlock-token-input"
                  type="password"
                  autoFocus
                  autoComplete="off"
                  value={unlockTokenInput}
                  onChange={(e) => {
                    setUnlockTokenInput(e.target.value);
                    if (unlockError) setUnlockError(null);
                  }}
                  placeholder="Paste UNLATCH_API_TOKEN…"
                  className="w-full rounded border border-[#CAD0D9] bg-[#FFFFFF] px-3 py-2 font-mono text-xs text-[#1C1D1F] placeholder:text-[#949BA5] focus:border-[#386BE5] focus:outline-none focus:ring-2 focus:ring-[#386BE5]/20"
                />
              </div>

              {unlockError && (
                <div
                  role="alert"
                  className="rounded border border-[#F43F5E]/35 bg-[#FFF1F2] px-3 py-2 text-xs text-[#9F1239] [overflow-wrap:anywhere]"
                >
                  {unlockError}
                </div>
              )}

              <button
                type="submit"
                disabled={unlocking}
                className="flex w-full items-center justify-center gap-2 rounded bg-[#1F2125] px-4 py-2.5 font-mono text-[11px] font-medium uppercase tracking-[0.05em] text-[#FFFFFF] transition hover:bg-[#111315] focus:outline-none focus:ring-2 focus:ring-[#386BE5]/30 disabled:opacity-60"
              >
                {unlocking ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Lock className="h-3.5 w-3.5" />
                )}
                {unlocking ? 'Verifying Token…' : 'Unlock Studio'}
              </button>
              <p className="text-center text-[11px] text-[#707781]">
                Stored only in <span className="font-mono text-[#505967]">sessionStorage</span> for
                this tab.
              </p>
            </form>
          </div>
        </div>
      )}

      <ToastContainer toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}

export default App;
