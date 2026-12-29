import React from 'react';
import {
  Activity,
  FlaskConical,
  Globe,
  Layers,
  Play,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Sparkles,
  X,
} from 'lucide-react';
import type { SiteBlueprint } from '../../shared/types';
import { cn, StatusBadge } from './ui';

export type StudioTab = 'playground' | 'blueprint' | 'heal-log' | 'drift-lab' | 'settings';

interface SidebarProps {
  sites: SiteBlueprint[];
  activeSlug: string | null;
  activeTab: StudioTab;
  loading: boolean;
  mobileOpen: boolean;
  onCloseMobile: () => void;
  onSelectSite: (slug: string) => void;
  onSelectTab: (tab: StudioTab) => void;
  onOpenDiscover: () => void;
  onOpenCommandPalette: () => void;
  onRefresh: () => void;
}

const NAV_ITEMS: Array<{ id: StudioTab; label: string; icon: React.ReactNode }> = [
  { id: 'playground', label: 'Playground', icon: <Play className="h-4 w-4" /> },
  { id: 'blueprint', label: 'Blueprint', icon: <Layers className="h-4 w-4" /> },
  { id: 'heal-log', label: 'Self-Heal Log', icon: <Activity className="h-4 w-4" /> },
  { id: 'drift-lab', label: 'Drift Lab', icon: <FlaskConical className="h-4 w-4" /> },
  { id: 'settings', label: 'Settings', icon: <Settings className="h-4 w-4" /> },
];

export const Sidebar: React.FC<SidebarProps> = ({
  sites,
  activeSlug,
  activeTab,
  loading,
  mobileOpen,
  onCloseMobile,
  onSelectSite,
  onSelectTab,
  onOpenDiscover,
  onOpenCommandPalette,
  onRefresh,
}) => {
  const sidebarContent = (
    <aside className="glass-sidebar flex h-full w-64 max-w-[85vw] shrink-0 flex-col border-r lg:rounded-2xl lg:border">
      <div className="flex items-center justify-between border-b border-zinc-200/80 px-4 py-3.5">
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg border border-emerald-500/30 bg-emerald-500/15 text-emerald-600">
            <Sparkles className="h-4 w-4" />
          </div>
          <div>
            <div className="flex items-center gap-1.5 font-mono text-sm font-semibold tracking-tight text-zinc-900">
              web2mcp
            </div>
            <div className="text-[10px] font-medium uppercase tracking-wider text-zinc-500">
              Self-Healing Studio
            </div>
          </div>
        </div>
        <button
          type="button"
          onClick={onCloseMobile}
          aria-label="Close sidebar"
          className="rounded p-1 text-zinc-600 hover:bg-white/85 hover:text-zinc-900 lg:hidden"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="space-y-2 px-3 pt-3">
        <button
          type="button"
          onClick={() => {
            onOpenDiscover();
            onCloseMobile();
          }}
          className="flex w-full items-center justify-center gap-2 rounded-lg bg-emerald-600 px-3 py-2 text-xs font-semibold text-white shadow-sm shadow-emerald-600/25 transition hover:bg-emerald-500 focus:outline-none focus:ring-2 focus:ring-emerald-500/40"
        >
          <Plus className="h-3.5 w-3.5" />
          Discover Site
        </button>
        <button
          type="button"
          onClick={() => {
            onOpenCommandPalette();
            onCloseMobile();
          }}
          className="flex w-full items-center justify-between gap-2 rounded-lg border border-white/75 bg-white/65 px-2.5 py-1.5 text-[11px] text-zinc-600 transition hover:border-zinc-300 hover:bg-white/80 hover:text-zinc-900 focus:outline-none focus:ring-2 focus:ring-emerald-500/40"
        >
          <span className="inline-flex items-center gap-2">
            <Search className="h-3.5 w-3.5" />
            Search…
          </span>
          <kbd className="rounded border border-zinc-300/75 bg-white/55 px-1.5 py-0.5 font-mono text-[9px] text-zinc-600">
            Ctrl+K
          </kbd>
        </button>
      </div>

      <nav aria-label="Studio sections" className="mt-4 px-2.5">
        <div className="mb-1.5 px-2 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
          Workspace
        </div>
        <ul className="space-y-0.5">
          {NAV_ITEMS.map((item) => {
            const active = activeTab === item.id;
            return (
              <li key={item.id}>
                <button
                  type="button"
                  onClick={() => {
                    onSelectTab(item.id);
                    onCloseMobile();
                  }}
                  className={cn(
                    'flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-xs font-medium transition focus:outline-none focus:ring-2 focus:ring-emerald-500/40',
                    active
                      ? 'glass-pill text-zinc-900'
                      : 'border border-transparent text-zinc-600 hover:bg-white/45 hover:text-zinc-900',
                  )}
                >
                  <span className={active ? 'text-emerald-600' : 'text-zinc-500'}>{item.icon}</span>
                  <span>{item.label}</span>
                  {item.id === 'drift-lab' && (
                    <span className="ml-auto rounded border border-amber-500/25 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[9px] font-semibold uppercase text-amber-800">
                      Lab
                    </span>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      </nav>

      <div className="mt-5 flex min-h-0 flex-1 flex-col border-t border-zinc-200/80 px-2.5 pt-3">
        <div className="mb-2 flex items-center justify-between px-2">
          <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
            Sites ({sites.length})
          </span>
          <button
            type="button"
            onClick={onRefresh}
            title="Refresh sites"
            className="rounded p-1 text-zinc-500 transition hover:bg-white/85 hover:text-zinc-900"
          >
            <RefreshCw className={cn('h-3 w-3', loading && 'animate-spin')} />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-1 overflow-y-auto pb-3 pr-0.5">
          {sites.length === 0 ? (
            <div className="rounded-lg border border-dashed border-zinc-200/80 bg-white/40 px-3 py-4 text-center">
              <Globe className="mx-auto mb-1.5 h-4 w-4 text-zinc-400" />
              <div className="text-[11px] font-medium text-zinc-600">No sites yet</div>
              <div className="mt-0.5 text-[10px] text-zinc-500">
                Discover a URL or launch Drift Lab.
              </div>
            </div>
          ) : (
            sites.map((site) => {
              const selected = site.slug === activeSlug;
              return (
                <button
                  key={site.id}
                  type="button"
                  onClick={() => {
                    onSelectSite(site.slug);
                    onCloseMobile();
                  }}
                  className={cn(
                    'group w-full rounded-lg border px-2.5 py-2 text-left transition focus:outline-none focus:ring-2 focus:ring-emerald-500/40',
                    selected
                      ? 'glass-pill border-emerald-500/35 bg-emerald-500/10 text-zinc-900'
                      : 'border-transparent bg-transparent text-zinc-700 hover:border-white/75 hover:bg-white/45 hover:text-zinc-900',
                  )}
                >
                  <div className="flex min-w-0 items-center justify-between gap-2">
                    <span className="min-w-0 truncate text-xs font-medium">{site.name}</span>
                    <span className="shrink-0 rounded bg-white/75 px-1.5 py-0.5 font-mono text-[10px] text-zinc-700">
                      v{site.version}
                    </span>
                  </div>
                  <div className="mt-1 truncate font-mono text-[10px] text-zinc-500">
                    /{site.slug}
                  </div>
                  <div className="mt-1.5 flex items-center justify-between gap-1.5">
                    <StatusBadge status={site.status} compact />
                    <span className="text-[10px] text-zinc-500">
                      {site.tools.length} {site.tools.length === 1 ? 'tool' : 'tools'}
                    </span>
                  </div>
                </button>
              );
            })
          )}
        </div>
      </div>

      <div className="border-t border-zinc-200/80 px-4 py-2.5 text-[10px] text-zinc-500">
        <div className="flex items-center justify-between font-mono">
          <span>MCP + REST</span>
          <span className="text-emerald-400/90">Tier 1–3 Heal</span>
        </div>
      </div>
    </aside>
  );

  return (
    <>
      <div className="hidden h-full lg:flex">{sidebarContent}</div>

      {mobileOpen && (
        <div className="fixed inset-0 z-40 flex lg:hidden">
          <div
            className="fixed inset-0 bg-zinc-900/20 backdrop-blur-sm"
            onClick={onCloseMobile}
            aria-hidden="true"
          />
          <div className="relative z-10 flex h-full">{sidebarContent}</div>
        </div>
      )}
    </>
  );
};
