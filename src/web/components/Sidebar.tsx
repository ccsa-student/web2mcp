import React, { useEffect, useRef, useState } from 'react';
import {
  ChevronDown,
  Globe,
  Menu,
  Plus,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import type { SiteBlueprint } from '../../shared/types';
import { cn, StatusBadge } from './ui';

export type StudioTab = 'playground' | 'map' | 'blueprint' | 'requests' | 'heal-log' | 'drift-lab' | 'settings';

interface SidebarProps {
  sites: SiteBlueprint[];
  activeSlug: string | null;
  activeTab: StudioTab;
  waitingCount: number;
  loading: boolean;
  mobileOpen: boolean;
  onOpenMobile: () => void;
  onCloseMobile: () => void;
  onSelectSite: (slug: string) => void;
  onSelectTab: (tab: StudioTab) => void;
  onOpenDiscover: () => void;
  onOpenCommandPalette: () => void;
  onRefresh: () => void;
}

const NAV_ITEMS: Array<{ id: StudioTab; label: string }> = [
  { id: 'playground', label: 'Playground' },
  { id: 'map', label: 'Map' },
  { id: 'blueprint', label: 'Blueprint' },
  { id: 'requests', label: 'Requests' },
  { id: 'heal-log', label: 'Self-Heal Log' },
  { id: 'drift-lab', label: 'Drift Lab' },
  { id: 'settings', label: 'Settings' },
];

const WaitingCount: React.FC<{ count: number; className?: string }> = ({ count, className }) =>
  count > 0 && (
    <span className={cn('rounded-full bg-[#B45309] px-1.5 font-mono text-[10px] leading-4 text-[#FFFFFF]', className)}>
      {count}
      <span className="sr-only"> waiting</span>
    </span>
  );

export const Sidebar: React.FC<SidebarProps> = ({
  sites,
  activeSlug,
  activeTab,
  waitingCount,
  loading,
  mobileOpen,
  onOpenMobile,
  onCloseMobile,
  onSelectSite,
  onSelectTab,
  onOpenDiscover,
  onOpenCommandPalette,
  onRefresh,
}) => {
  const [siteMenuOpen, setSiteMenuOpen] = useState(false);
  const siteMenuRef = useRef<HTMLDivElement | null>(null);
  const activeSite = sites.find((s) => s.slug === activeSlug) ?? null;

  useEffect(() => {
    if (!siteMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (siteMenuRef.current && !siteMenuRef.current.contains(e.target as Node)) {
        setSiteMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSiteMenuOpen(false);
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [siteMenuOpen]);

  const siteStatusDot = (status: SiteBlueprint['status']) =>
    status === 'healthy'
      ? 'bg-[#16A34A]'
      : status === 'healed'
        ? 'bg-[#386BE5]'
        : status === 'degraded'
          ? 'bg-[#D97706]'
          : status === 'broken'
            ? 'bg-[#DC2626]'
            : 'bg-[#949BA5]';

  return (
    <>
      <header className="relative z-30 flex h-12 shrink-0 items-center justify-between gap-2 border-b border-[#E4E7EC] bg-[#FAFAFB] px-3 sm:px-5 lg:px-6">
        <div className="flex min-w-0 flex-1 items-center gap-2 xl:flex-initial xl:gap-4">
          <button
            type="button"
            onClick={onOpenMobile}
            aria-label={waitingCount > 0 ? `Open navigation, ${waitingCount} waiting` : 'Open navigation'}
            className="relative shrink-0 rounded border border-[#CAD0D9] bg-[#FFFFFF] p-1.5 text-[#1C1D1F] transition-colors duration-75 hover:border-[#505967] xl:hidden"
          >
            <Menu className="h-4 w-4" />
            <WaitingCount count={waitingCount} className="absolute -right-2 -top-1.5" />
          </button>

          <button
            type="button"
            onClick={() => onSelectTab('playground')}
            aria-label="unlatch home"
            className="flex shrink-0 items-center gap-2 text-left focus:outline-none"
          >
            <span className="flex h-4 w-4 items-center justify-center rounded-[3px] bg-[#1C1D1F]">
              <span className="h-1.5 w-1.5 rounded-full bg-[#386BE5]" />
            </span>
            <span className="hidden text-[14px] font-medium tracking-[-0.03em] text-[#1C1D1F] sm:inline">
              unlatch
            </span>
          </button>

          <div ref={siteMenuRef} className="relative min-w-0 flex-1 sm:flex-initial">
            <button
              type="button"
              aria-label="Select site"
              aria-expanded={siteMenuOpen}
              onClick={() => setSiteMenuOpen((v) => !v)}
              className="flex h-[30px] w-full max-w-[172px] items-center justify-between gap-1.5 rounded border border-[#CAD0D9] bg-[#FFFFFF] px-2 text-[12.5px] font-medium text-[#1C1D1F] transition-colors duration-75 hover:border-[#505967] focus:outline-none focus:ring-2 focus:ring-[#386BE5]/30 sm:w-auto sm:max-w-[min(100%,260px)] sm:gap-2 sm:px-2.5"
            >
              {activeSite ? (
                <span className="flex min-w-0 items-center gap-1.5 sm:gap-2">
                  <span className={cn('h-1.5 w-1.5 shrink-0 rounded-full', siteStatusDot(activeSite.status))} />
                  <span className="truncate">{activeSite.name}</span>
                  <span className="hidden min-w-0 shrink-[999] truncate font-mono text-[10px] uppercase tracking-[0.06em] text-[#707781] sm:inline">
                    /{activeSite.slug} · v{activeSite.version}
                  </span>
                </span>
              ) : (
                <span className="truncate text-[#707781]">No sites ({sites.length})</span>
              )}
              <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[#707781]" />
            </button>

            {siteMenuOpen && (
              <div
                role="menu"
                aria-label="Registered sites"
                className="absolute left-0 top-[calc(100%+6px)] z-50 w-72 max-w-[calc(100vw-2rem)] overflow-hidden rounded-md border border-[#CAD0D9] bg-[#FFFFFF] shadow-lg shadow-slate-900/10"
              >
                <div className="flex items-center justify-between border-b border-[#E4E7EC] bg-[#FAFAFB] px-3 py-2">
                  <span className="eyebrow-mono">Sites ({sites.length})</span>
                  <button
                    type="button"
                    onClick={onRefresh}
                    title="Refresh sites"
                    className="rounded p-1 text-[#707781] transition hover:bg-[#EEEFF1] hover:text-[#1C1D1F]"
                  >
                    <RefreshCw className={cn('h-3 w-3', loading && 'animate-spin')} />
                  </button>
                </div>
                <div className="max-h-72 overflow-y-auto p-1">
                  {sites.length === 0 ? (
                    <div className="px-3 py-6 text-center text-xs text-[#707781]">
                      No sites discovered yet.
                    </div>
                  ) : (
                    sites.map((site) => {
                      const selected = site.slug === activeSlug;
                      return (
                        <button
                          key={site.id}
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            onSelectSite(site.slug);
                            setSiteMenuOpen(false);
                          }}
                          className={cn(
                            'flex w-full items-center justify-between gap-2 rounded px-2.5 py-2 text-left transition',
                            selected
                              ? 'bg-[#EDF2FF] text-[#1C1D1F]'
                              : 'text-[#505967] hover:bg-[#FAFAFB] hover:text-[#1C1D1F]',
                          )}
                        >
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5">
                              <span
                                className={cn(
                                  'h-1.5 w-1.5 shrink-0 rounded-full',
                                  siteStatusDot(site.status),
                                )}
                              />
                              <span className="truncate text-xs font-medium text-[#1C1D1F]">
                                {site.name}
                              </span>
                            </div>
                            <div className="mt-0.5 truncate font-mono text-[10.5px] text-[#707781]">
                              /{site.slug} · {site.tools.length} tool{site.tools.length === 1 ? '' : 's'}
                            </div>
                          </div>
                          <span className="shrink-0 font-mono text-[10px] text-[#707781]">
                            v{site.version}
                          </span>
                        </button>
                      );
                    })
                  )}
                </div>
                <div className="border-t border-[#E4E7EC] bg-[#FAFAFB] p-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      setSiteMenuOpen(false);
                      onOpenDiscover();
                    }}
                    className="flex w-full items-center justify-center gap-1.5 rounded bg-[#1F2125] px-2.5 py-1.5 font-mono text-[10.5px] font-medium uppercase tracking-[0.05em] text-[#FFFFFF] transition hover:bg-[#111315]"
                  >
                    <Plus className="h-3 w-3" />
                    Discover New Site
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>

        <nav aria-label="Studio sections" className="hidden h-full items-stretch gap-1 xl:flex">
          {NAV_ITEMS.map((item) => {
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onSelectTab(item.id)}
                className={cn(
                  'relative -mb-px inline-flex items-center gap-1.5 whitespace-nowrap border-b-2 px-3.5 text-[13px] transition-colors duration-75 focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#386BE5]/60',
                  active
                    ? 'border-[#386BE5] font-medium text-[#1C1D1F]'
                    : 'border-transparent font-normal text-[#707781] hover:text-[#1C1D1F]',
                )}
              >
                <span>{item.label}</span>
                {item.id === 'requests' && <WaitingCount count={waitingCount} />}
                {item.id === 'blueprint' && activeSite && (
                  <span className="font-mono text-[10px] text-[#707781]">
                    {String(activeSite.tools.length).padStart(2, '0')}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            onClick={onOpenCommandPalette}
            className="hidden h-[30px] items-center gap-1.5 rounded border border-[#CAD0D9] bg-transparent px-2.5 font-mono text-[10.5px] font-medium uppercase tracking-[0.04em] text-[#1C1D1F] transition hover:border-[#505967] hover:bg-[#FFFFFF] focus:outline-none focus:ring-2 focus:ring-[#386BE5]/30 sm:inline-flex"
          >
            <Search className="h-3 w-3 text-[#707781]" />
            <span>Ctrl+K</span>
          </button>

          <button
            type="button"
            onClick={onOpenDiscover}
            className="inline-flex h-[30px] shrink-0 items-center gap-1.5 rounded border border-[#1F2125] bg-[#1F2125] px-2.5 font-mono text-[10.5px] font-medium uppercase tracking-[0.05em] text-[#FFFFFF] transition-colors duration-75 hover:bg-[#111315] focus:outline-none focus:ring-2 focus:ring-[#386BE5]/40 sm:px-3"
          >
            <Plus className="h-3 w-3 shrink-0" />
            <span className="whitespace-nowrap">Discover Site</span>
          </button>
        </div>
      </header>

      {mobileOpen && (
        <div className="fixed inset-0 z-50 flex xl:hidden">
          <div
            className="fixed inset-0 bg-[#1C1D1F]/30"
            onClick={onCloseMobile}
            aria-hidden="true"
          />
          <aside className="relative z-10 flex h-full w-72 max-w-[85vw] flex-col border-r border-[#E4E7EC] bg-[#FFFFFF]">
            <div className="flex items-center justify-between border-b border-[#E4E7EC] px-4 py-3">
              <div className="flex items-center gap-2">
                <span className="flex h-4 w-4 items-center justify-center rounded-[3px] bg-[#1C1D1F]">
                  <span className="h-1.5 w-1.5 rounded-full bg-[#386BE5]" />
                </span>
                <span className="text-sm font-medium tracking-[-0.02em] text-[#1C1D1F]">
                  unlatch
                </span>
              </div>
              <button
                type="button"
                onClick={onCloseMobile}
                aria-label="Close sidebar"
                className="rounded p-1 text-[#707781] hover:bg-[#F3F4F5] hover:text-[#1C1D1F]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="border-b border-[#E4E7EC] p-3">
              <button
                type="button"
                onClick={() => {
                  onOpenDiscover();
                  onCloseMobile();
                }}
                className="flex w-full items-center justify-center gap-1.5 rounded bg-[#1F2125] px-3 py-2 font-mono text-[11px] font-medium uppercase tracking-[0.05em] text-[#FFFFFF] hover:bg-[#111315]"
              >
                <Plus className="h-3.5 w-3.5" />
                Discover Site
              </button>
            </div>

            <nav aria-label="Studio sections" className="border-b border-[#E4E7EC] p-2">
              <div className="eyebrow-mono px-2 pb-1.5 pt-1">Workspace</div>
              <div className="space-y-0.5">
                {NAV_ITEMS.map((item) => {
                  const active = activeTab === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => {
                        onSelectTab(item.id);
                        onCloseMobile();
                      }}
                      className={cn(
                        'flex w-full items-center justify-between rounded px-2.5 py-2 text-left text-xs font-medium transition',
                        active
                          ? 'bg-[#EDF2FF] text-[#1C1D1F]'
                          : 'text-[#505967] hover:bg-[#FAFAFB] hover:text-[#1C1D1F]',
                      )}
                    >
                      <span>{item.label}</span>
                      {item.id === 'requests' && <WaitingCount count={waitingCount} />}
                      {active && <span className="h-1.5 w-1.5 rounded-full bg-[#386BE5]" />}
                    </button>
                  );
                })}
              </div>
            </nav>

            <div className="flex min-h-0 flex-1 flex-col p-2">
              <div className="flex items-center justify-between px-2 pb-2 pt-1">
                <span className="eyebrow-mono">Sites ({sites.length})</span>
                <button
                  type="button"
                  onClick={onRefresh}
                  title="Refresh sites"
                  className="rounded p-1 text-[#707781] hover:bg-[#F3F4F5] hover:text-[#1C1D1F]"
                >
                  <RefreshCw className={cn('h-3 w-3', loading && 'animate-spin')} />
                </button>
              </div>
              <div className="min-h-0 flex-1 space-y-1 overflow-y-auto">
                {sites.length === 0 ? (
                  <div className="flex flex-col items-center justify-center rounded border border-dashed border-[#CAD0D9] px-3 py-6 text-center">
                    <Globe className="mb-2 h-4 w-4 text-[#949BA5]" />
                    <div className="text-xs text-[#707781]">No sites yet</div>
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
                          'w-full rounded border px-2.5 py-2 text-left transition',
                          selected
                            ? 'border-[#386BE5]/30 bg-[#EDF2FF]/70 text-[#1C1D1F]'
                            : 'border-transparent text-[#505967] hover:bg-[#FAFAFB]',
                        )}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate text-xs font-medium text-[#1C1D1F]">
                            {site.name}
                          </span>
                          <span className="font-mono text-[10px] text-[#707781]">
                            v{site.version}
                          </span>
                        </div>
                        <div className="mt-1 flex items-center justify-between gap-2">
                          <span className="truncate font-mono text-[10px] text-[#707781]">
                            /{site.slug}
                          </span>
                          <StatusBadge status={site.status} compact />
                        </div>
                      </button>
                    );
                  })
                )}
              </div>
            </div>
          </aside>
        </div>
      )}
    </>
  );
};
