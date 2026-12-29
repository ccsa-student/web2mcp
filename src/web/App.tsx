import React, { useCallback, useEffect, useState } from 'react';
import { KeyRound, Loader2, Lock, Menu, Sparkles } from 'lucide-react';
import type { SiteBlueprint } from '../shared/types';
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
import { CommandPalette } from './components/CommandPalette';
import { DiscoverModal } from './components/DiscoverModal';
import { DriftLabPanel } from './components/DriftLabPanel';
import { HealTimeline } from './components/HealTimeline';
import { SettingsPanel } from './components/SettingsPanel';
import { Sidebar, type StudioTab } from './components/Sidebar';
import { ToolPlayground } from './components/ToolPlayground';
import {
  ErrorBanner,
  StatusBadge,
  ToastContainer,
  type ToastMessage,
} from './components/ui';

export function App() {
  const [sites, setSites] = useState<SiteBlueprint[]>([]);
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

  const pushToast = useCallback(
    (tone: ToastMessage['tone'], title: string, description?: string) => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      setToasts((prev) => [...prev.slice(-3), { id, tone, title, description }]);
      window.setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, 4500);
    },
    [],
  );

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const loadSites = useCallback(async (options?: { silent?: boolean }) => {
    const silent = Boolean(options?.silent);
    if (!silent) {
      setLoadingSites(true);
      setGlobalError(null);
    }
    try {
      const list = await api.listSites();
      setSites(list);
      setActiveSlug((curr) => {
        if (curr && list.some((s) => s.slug === curr)) return curr;
        return list[0]?.slug ?? null;
      });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setAuthRequired(true);
        setAuthModalOpen(true);
        setGlobalError(null);
      } else if (!silent) {
        setGlobalError(
          err instanceof Error
            ? `${err.message} — ensure the web2mcp server is running on port 4321.`
            : 'Could not connect to the web2mcp backend.',
        );
      }
    } finally {
      if (!silent) {
        setLoadingSites(false);
      }
    }
  }, []);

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
    return subscribeStudioEvents((event) => {
      if (
        event.type === 'site_updated' ||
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

      if (event.type === 'pending_heal') {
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
  }, [studioReady, authModalOpen, authRequired, hasToken, loadSites, pushToast]);

  const handleUnlockSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = unlockTokenInput.trim();
    if (!trimmed) {
      setUnlockError('Enter your WEB2MCP_API_TOKEN.');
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
        setUnlockError('Invalid API token. Verify WEB2MCP_API_TOKEN and try again.');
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
      next[idx] = site;
      return next;
    });
  }, []);

  const handleSiteDiscovered = useCallback(
    (site: SiteBlueprint) => {
      upsertSite(site);
      setActiveSlug(site.slug);
      setActiveTab('playground');
      pushToast(
        'success',
        `Discovered ${site.name}`,
        `Synthesized ${site.tools.length} tool(s) at blueprint v${site.version}.`,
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

  const handleSiteDeleted = useCallback((slug: string) => {
    setSites((prev) => {
      const next = prev.filter((s) => s.slug !== slug);
      setActiveSlug((curr) => (curr === slug ? next[0]?.slug ?? null : curr));
      return next;
    });
  }, []);

  return (
    <div className="studio-canvas flex h-full overflow-hidden text-zinc-900">
      <div aria-hidden="true" className="studio-ambient-orbs" />
      <div className="relative z-10 flex h-full w-full min-w-0 overflow-hidden lg:gap-3 lg:p-3">
      <Sidebar
        sites={sites}
        activeSlug={activeSlug}
        activeTab={activeTab}
        loading={loadingSites}
        mobileOpen={mobileMenuOpen}
        onCloseMobile={() => setMobileMenuOpen(false)}
        onSelectSite={(slug) => {
          setActiveSlug(slug);
          if (activeTab === 'settings') setActiveTab('playground');
        }}
        onSelectTab={setActiveTab}
        onOpenDiscover={() => setDiscoverOpen(true)}
        onOpenCommandPalette={() => setPaletteOpen(true)}
        onRefresh={() => void loadSites()}
      />

      <div className="flex min-w-0 flex-1 flex-col overflow-x-hidden lg:gap-2">
        <header className="glass-header flex h-12 shrink-0 items-center justify-between gap-2 border-b px-3 sm:px-4 lg:rounded-2xl lg:border lg:px-5">
          <div className="flex min-w-0 items-center gap-3">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Open navigation"
              className="rounded-md p-1.5 text-zinc-600 hover:bg-white/85 hover:text-zinc-900 lg:hidden"
            >
              <Menu className="h-4 w-4" />
            </button>
            <div className="flex min-w-0 items-center gap-2">
              <span className="inline-flex items-center gap-1.5 font-mono text-xs font-semibold text-zinc-700 lg:hidden">
                <Sparkles className="h-3.5 w-3.5 text-emerald-600" /> web2mcp
              </span>
              {activeSite ? (
                <div className="hidden min-w-0 items-center gap-2 sm:flex">
                  <span className="truncate font-mono text-xs text-zinc-800">
                    /{activeSite.slug}
                  </span>
                  <StatusBadge status={activeSite.status} compact />
                  <span className="rounded bg-white/75 px-1.5 py-0.5 font-mono text-[10px] text-zinc-600">
                    v{activeSite.version}
                  </span>
                </div>
              ) : (
                <span className="hidden text-xs text-zinc-500 sm:inline">
                  Self-Healing Web-to-MCP Studio
                </span>
              )}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => setActiveTab('drift-lab')}
              className="whitespace-nowrap rounded-md border border-amber-500/25 bg-amber-500/10 px-2.5 py-1 text-[11px] font-medium text-amber-800 transition hover:bg-amber-500/20"
            >
              Drift Lab
            </button>
          </div>
        </header>

        <main className="studio-grid-bg min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden px-3 py-5 sm:px-4 sm:py-6 lg:rounded-2xl lg:px-6">
          <div className="mx-auto w-full min-w-0 max-w-6xl space-y-5">
            {globalError && (
              <ErrorBanner
                title="Connection issue"
                message={globalError}
                onDismiss={() => setGlobalError(null)}
              />
            )}

            {activeTab === 'playground' && (
              <ToolPlayground
                site={activeSite}
                requestedTool={
                  activeSite && requestedTool?.slug === activeSite.slug
                    ? { toolName: requestedTool.toolName, nonce: requestedTool.nonce }
                    : null
                }
                onSiteUpdated={upsertSite}
                onOpenDiscover={() => setDiscoverOpen(true)}
                onJumpToHealLog={() => setActiveTab('heal-log')}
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
        </main>
      </div>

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
        onSelectTool={(slug, toolName) => {
          setActiveSlug(slug);
          setActiveTab('playground');
          setRequestedTool({ slug, toolName, nonce: Date.now() });
        }}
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
          className="fixed inset-0 z-[70] flex items-center justify-center bg-zinc-900/20 p-4 backdrop-blur-md"
        >
          <div className="glass-modal w-full max-w-md min-w-0 rounded-2xl border p-5 sm:p-6">
            <div className="mb-4 flex items-start gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-emerald-500/30 bg-emerald-500/10 text-emerald-600">
                <Lock className="h-5 w-5" />
              </div>
              <div className="min-w-0">
                <h2
                  id="unlock-studio-title"
                  className="text-base font-semibold text-zinc-900"
                >
                  Unlock Studio
                </h2>
                <p className="mt-0.5 text-xs leading-relaxed text-zinc-600 [overflow-wrap:anywhere]">
                  This server requires a Bearer token. Enter{' '}
                  <span className="font-mono text-zinc-800">WEB2MCP_API_TOKEN</span> to access
                  the Studio UI.
                </p>
              </div>
            </div>

            <form onSubmit={handleUnlockSubmit} className="space-y-4">
              <div>
                <label
                  htmlFor="unlock-token-input"
                  className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-zinc-700"
                >
                  <KeyRound className="h-3.5 w-3.5 text-zinc-600" />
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
                  placeholder="Paste WEB2MCP_API_TOKEN…"
                  className="w-full rounded-lg border border-zinc-300/75 bg-white/55 px-3 py-2.5 font-mono text-xs text-zinc-900 placeholder:text-zinc-400 focus:border-emerald-500 focus:outline-none focus:ring-2 focus:ring-emerald-500/30"
                />
              </div>

              {unlockError && (
                <div
                  role="alert"
                  className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-800 [overflow-wrap:anywhere]"
                >
                  {unlockError}
                </div>
              )}

              <button
                type="submit"
                disabled={unlocking}
                className="flex w-full items-center justify-center gap-2 rounded-lg bg-emerald-600 px-4 py-2.5 text-xs font-semibold text-white transition hover:bg-emerald-500 focus:outline-none focus:ring-2 focus:ring-emerald-500/40 disabled:opacity-60"
              >
                {unlocking ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Lock className="h-3.5 w-3.5" />
                )}
                {unlocking ? 'Verifying Token…' : 'Unlock Studio'}
              </button>
              <p className="text-center text-[11px] text-zinc-500">
                Stored only in <span className="font-mono text-zinc-600">sessionStorage</span> for
                this tab.
              </p>
            </form>
          </div>
        </div>
      )}

      <ToastContainer toasts={toasts} onDismiss={dismissToast} />
      </div>
    </div>
  );
}

export default App;
