import React, { useCallback, useEffect, useState } from 'react';
import { Menu, Sparkles } from 'lucide-react';
import type { SiteBlueprint } from '../shared/types';
import { api } from './api/client';
import { BlueprintInspector } from './components/BlueprintInspector';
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
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);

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

  const loadSites = useCallback(async () => {
    setLoadingSites(true);
    setGlobalError(null);
    try {
      const list = await api.listSites();
      setSites(list);
      setActiveSlug((curr) => {
        if (curr && list.some((s) => s.slug === curr)) return curr;
        return list[0]?.slug ?? null;
      });
    } catch (err) {
      setGlobalError(
        err instanceof Error
          ? `${err.message} — ensure the web2mcp server is running on port 4321.`
          : 'Could not connect to the web2mcp backend.',
      );
    } finally {
      setLoadingSites(false);
    }
  }, []);

  useEffect(() => {
    void loadSites();
  }, [loadSites]);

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

  const handleSiteDeleted = useCallback((slug: string) => {
    setSites((prev) => {
      const next = prev.filter((s) => s.slug !== slug);
      setActiveSlug((curr) => (curr === slug ? next[0]?.slug ?? null : curr));
      return next;
    });
  }, []);

  return (
    <div className="flex h-full overflow-hidden bg-zinc-950 text-zinc-100">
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
        onRefresh={() => void loadSites()}
      />

      <div className="flex min-w-0 flex-1 flex-col overflow-x-hidden">
        <header className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-zinc-800/80 bg-zinc-950/90 px-3 backdrop-blur sm:px-4 lg:px-6">
          <div className="flex min-w-0 items-center gap-3">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Open navigation"
              className="rounded-md p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 lg:hidden"
            >
              <Menu className="h-4 w-4" />
            </button>
            <div className="flex min-w-0 items-center gap-2">
              <span className="inline-flex items-center gap-1.5 font-mono text-xs font-semibold text-zinc-300 lg:hidden">
                <Sparkles className="h-3.5 w-3.5 text-emerald-400" /> web2mcp
              </span>
              {activeSite ? (
                <div className="hidden min-w-0 items-center gap-2 sm:flex">
                  <span className="truncate font-mono text-xs text-zinc-200">
                    /{activeSite.slug}
                  </span>
                  <StatusBadge status={activeSite.status} compact />
                  <span className="rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-[10px] text-zinc-400">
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
              className="whitespace-nowrap rounded-md border border-amber-500/25 bg-amber-500/10 px-2.5 py-1 text-[11px] font-medium text-amber-300 transition hover:bg-amber-500/20"
            >
              Drift Lab
            </button>
          </div>
        </header>

        <main className="studio-grid-bg min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden px-3 py-5 sm:px-4 sm:py-6 lg:px-8">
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

      <ToastContainer toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}

export default App;
