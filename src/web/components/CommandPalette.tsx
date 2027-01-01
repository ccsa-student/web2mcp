import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Code2,
  CornerDownLeft,
  FlaskConical,
  Globe,
  Inbox,
  Layers,
  Network,
  Play,
  Plus,
  RefreshCw,
  Search,
  Settings,
  X,
} from 'lucide-react';
import type { SiteBlueprint } from '../../shared/types';
import type { StudioTab } from './Sidebar';
import { cn, StatusBadge } from './ui';

interface CommandPaletteProps {
  open: boolean;
  sites: SiteBlueprint[];
  activeSite: SiteBlueprint | null;
  onClose: () => void;
  onSelectSite: (slug: string, tab: StudioTab) => void;
  onSelectTool: (slug: string, toolName: string) => void;
  onSelectTab: (tab: StudioTab) => void;
  onOpenDiscover: () => void;
  onRunHealthCheck: () => void;
  onToggleCodeMode: () => void;
}

interface PaletteItem {
  id: string;
  group: 'Actions' | 'Tools' | 'Sites';
  label: string;
  subtitle: string;
  keywords: string;
  icon: React.ReactNode;
  badge?: React.ReactNode;
  onSelect: () => void;
}

export const CommandPalette: React.FC<CommandPaletteProps> = ({
  open,
  sites,
  activeSite,
  onClose,
  onSelectSite,
  onSelectTool,
  onSelectTab,
  onOpenDiscover,
  onRunHealthCheck,
  onToggleCodeMode,
}) => {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  const items = useMemo<PaletteItem[]>(() => {
    const out: PaletteItem[] = [
      {
        id: 'action-discover',
        group: 'Actions',
        label: 'Discover Site',
        subtitle: 'Analyze a URL and synthesize MCP tools',
        keywords: 'discover new add url site scrape',
        icon: <Plus className="h-4 w-4 text-emerald-600" />,
        onSelect: () => {
          onOpenDiscover();
          onClose();
        },
      },
      {
        id: 'action-map',
        group: 'Actions',
        label: 'Map',
        subtitle: 'See and grow the pages behind a site\'s tools',
        keywords: 'map tree pages branches grow approve explore',
        icon: <Network className="h-4 w-4 text-[#386BE5]" />,
        onSelect: () => {
          onSelectTab('map');
          onClose();
        },
      },
      {
        id: 'action-requests',
        group: 'Actions',
        label: 'Requests',
        subtitle: 'Answer what tools want to send, and see the log',
        keywords: 'requests send approve answer waiting log',
        icon: <Inbox className="h-4 w-4 text-[#386BE5]" />,
        onSelect: () => {
          onSelectTab('requests');
          onClose();
        },
      },
      {
        id: 'action-drift-lab',
        group: 'Actions',
        label: 'Drift Lab',
        subtitle: 'Test self-healing against live layout mutations',
        keywords: 'drift lab mutation test v1 v2 v3 v4',
        icon: <FlaskConical className="h-4 w-4 text-amber-700" />,
        onSelect: () => {
          onSelectTab('drift-lab');
          onClose();
        },
      },
      {
        id: 'action-heal-log',
        group: 'Actions',
        label: 'Self-Heal Log',
        subtitle: 'Inspect repair diffs, tiers, and revision rollbacks',
        keywords: 'heal log timeline repair rollback history',
        icon: <Activity className="h-4 w-4 text-sky-600" />,
        onSelect: () => {
          onSelectTab('heal-log');
          onClose();
        },
      },
      {
        id: 'action-settings',
        group: 'Actions',
        label: 'Settings',
        subtitle: 'Configure LLM providers, webhooks, and watchdog',
        keywords: 'settings config llm webhook watchdog token',
        icon: <Settings className="h-4 w-4 text-[#505967]" />,
        onSelect: () => {
          onSelectTab('settings');
          onClose();
        },
      },
    ];

    if (activeSite) {
      out.push({
        id: 'action-health-check',
        group: 'Actions',
        label: 'Run Health Check',
        subtitle: `Check and auto-heal tools on /${activeSite.slug}`,
        keywords: `health check verify heal ${activeSite.slug} ${activeSite.name}`,
        icon: <RefreshCw className="h-4 w-4 text-emerald-600" />,
        onSelect: () => {
          onRunHealthCheck();
          onClose();
        },
      });
      const codeModeOn = Boolean(activeSite.mcpCodeMode);
      out.push({
        id: 'action-toggle-codemode',
        group: 'Actions',
        label: 'Toggle MCP Code Mode',
        subtitle: `Switch /${activeSite.slug} ${codeModeOn ? 'from Code Mode to Standard' : 'to Code Mode (execute_code)'}`,
        keywords: `code mode mcp execute_code sdk toggle ${activeSite.slug} ${activeSite.name}`,
        icon: <Code2 className={cn('h-4 w-4', codeModeOn ? 'text-[#386BE5]' : 'text-[#707781]')} />,
        badge: (
          <span
            className={cn(
              'rounded border px-1.5 py-0.5 font-mono text-[9px] font-semibold uppercase',
              codeModeOn
                ? 'border-[#386BE5]/35 bg-[#EDF2FF] text-[#2458B3]'
                : 'border-[#CAD0D9] bg-[#FFFFFF] text-[#707781]',
            )}
          >
            {codeModeOn ? 'ON' : 'OFF'}
          </span>
        ),
        onSelect: () => {
          onToggleCodeMode();
          onClose();
        },
      });

      for (const tool of activeSite.tools) {
        out.push({
          id: `tool-${activeSite.slug}-${tool.id}`,
          group: 'Tools',
          label: tool.name,
          subtitle: tool.description || `${tool.kind} tool on /${activeSite.slug}`,
          keywords: `${tool.name} ${tool.kind} ${tool.sourceMode ?? 'html'} ${tool.description} ${activeSite.slug}`,
          icon: <Play className="h-4 w-4 text-emerald-600" />,
          badge: (
            <span className="rounded bg-[#FFFFFF] px-1.5 py-0.5 font-mono text-[10px] text-[#707781]">
              {tool.kind}
            </span>
          ),
          onSelect: () => {
            onSelectTool(activeSite.slug, tool.name);
            onClose();
          },
        });
      }
    }

    for (const site of sites) {
      out.push({
        id: `site-play-${site.id}`,
        group: 'Sites',
        label: site.name,
        subtitle: `Open Playground for /${site.slug} (${site.tools.length} tools)`,
        keywords: `${site.name} ${site.slug} ${site.url} playground`,
        icon: <Globe className="h-4 w-4 text-[#505967]" />,
        badge: <StatusBadge status={site.status} compact />,
        onSelect: () => {
          onSelectSite(site.slug, 'playground');
          onClose();
        },
      });
      out.push({
        id: `site-bp-${site.id}`,
        group: 'Sites',
        label: `${site.name} — Blueprint`,
        subtitle: `Inspect recipes & settings for /${site.slug}`,
        keywords: `${site.name} ${site.slug} blueprint recipes selectors inspector`,
        icon: <Layers className="h-4 w-4 text-[#707781]" />,
        badge: (
          <span className="rounded bg-[#FFFFFF] px-1.5 py-0.5 font-mono text-[10px] text-[#707781]">
            v{site.version}
          </span>
        ),
        onSelect: () => {
          onSelectSite(site.slug, 'blueprint');
          onClose();
        },
      });
    }

    return out;
  }, [
    sites,
    activeSite,
    onClose,
    onSelectSite,
    onSelectTool,
    onSelectTab,
    onOpenDiscover,
    onRunHealthCheck,
    onToggleCodeMode,
  ]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    const terms = q.split(/\s+/).filter(Boolean);
    return items.filter((item) => {
      const haystack = `${item.label} ${item.subtitle} ${item.keywords} ${item.group}`.toLowerCase();
      return terms.every((term) => haystack.includes(term));
    });
  }, [items, query]);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setActiveIndex(0);
    const frame = window.requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open]);

  useEffect(() => {
    setActiveIndex((prev) => {
      if (filtered.length === 0) return 0;
      return Math.min(prev, filtered.length - 1);
    });
  }, [filtered.length]);

  useEffect(() => {
    if (!open) return;
    const node = listRef.current?.querySelector(`[data-palette-index="${activeIndex}"]`);
    if (node instanceof HTMLElement) {
      node.scrollIntoView({ block: 'nearest' });
    }
  }, [activeIndex, open]);

  useEffect(() => {
    if (!open) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        setActiveIndex((prev) => (filtered.length === 0 ? 0 : (prev + 1) % filtered.length));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActiveIndex((prev) =>
          filtered.length === 0 ? 0 : (prev - 1 + filtered.length) % filtered.length,
        );
      } else if (e.key === 'Enter') {
        const current = filtered[activeIndex];
        if (current) {
          e.preventDefault();
          current.onSelect();
        }
      }
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [open, filtered, activeIndex, onClose]);

  if (!open) return null;

  const groups: Array<PaletteItem['group']> = ['Actions', 'Tools', 'Sites'];
  let runningIdx = 0;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Command Palette"
      className="fixed inset-0 z-[65] flex items-start justify-center p-3 pt-[10vh] sm:p-4 sm:pt-[12vh]"
    >
      <div
        className="absolute inset-0 bg-[#1C1D1F]/35"
        onClick={onClose}
        aria-hidden="true"
      />
      <div className="relative z-10 border-[#CAD0D9] bg-[#FFFFFF] shadow-xl shadow-slate-900/12 flex max-h-[75vh] w-full max-w-lg min-w-0 flex-col overflow-hidden rounded-lg border">
        <div className="flex items-center gap-2.5 border-b border-[#E4E7EC] px-3.5 py-3">
          <Search className="h-4 w-4 shrink-0 text-[#707781]" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIndex(0);
            }}
            placeholder="Search sites, tools, or actions…"
            aria-label="Search commands"
            className="min-w-0 flex-1 bg-transparent text-sm text-[#1C1D1F] placeholder:text-[#949BA5] focus:outline-none"
          />
          <button
            type="button"
            onClick={onClose}
            aria-label="Close command palette"
            className="shrink-0 rounded p-1 text-[#707781] transition hover:bg-[#FAFAFB] hover:text-[#1C1D1F]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto p-2">
          {filtered.length === 0 ? (
            <div className="px-4 py-8 text-center text-xs text-[#707781]">
              No matching sites, tools, or actions.
            </div>
          ) : (
            groups.map((groupName) => {
              const groupItems = filtered.filter((item) => item.group === groupName);
              if (groupItems.length === 0) return null;
              return (
                <div key={groupName} className="mb-2 last:mb-0">
                  <div className="px-2.5 pb-1 pt-1.5 text-[10px] font-semibold uppercase tracking-wider text-[#707781]">
                    {groupName}
                  </div>
                  <div className="space-y-0.5">
                    {groupItems.map((item) => {
                      const idx = runningIdx;
                      runningIdx += 1;
                      const selected = idx === activeIndex;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          data-palette-index={idx}
                          onMouseEnter={() => setActiveIndex(idx)}
                          onClick={item.onSelect}
                          className={cn(
                            'flex w-full min-w-0 items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition',
                            selected
                              ? 'bg-[#FFFFFF] text-[#1C1D1F]'
                              : 'text-[#505967] hover:bg-zinc-900/[0.05]',
                          )}
                        >
                          <span className="shrink-0">{item.icon}</span>
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-xs font-medium">{item.label}</span>
                            <span className="block truncate text-[11px] text-[#707781]">
                              {item.subtitle}
                            </span>
                          </span>
                          {item.badge && <span className="shrink-0">{item.badge}</span>}
                          {selected && (
                            <CornerDownLeft className="h-3.5 w-3.5 shrink-0 text-[#707781]" />
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#E4E7EC] bg-[#FAFAFB] px-3.5 py-2 text-[10px] text-[#707781]">
          <div className="flex items-center gap-2.5">
            <span className="inline-flex items-center gap-1">
              <kbd className="rounded border border-[#CAD0D9] bg-[#FFFFFF] px-1 py-0.5 font-mono text-[9px] text-[#505967]">
                ↑↓
              </kbd>
              Navigate
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className="rounded border border-[#CAD0D9] bg-[#FFFFFF] px-1 py-0.5 font-mono text-[9px] text-[#505967]">
                ↵
              </kbd>
              Select
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className="rounded border border-[#CAD0D9] bg-[#FFFFFF] px-1 py-0.5 font-mono text-[9px] text-[#505967]">
                Esc
              </kbd>
              Close
            </span>
          </div>
          <span className="font-mono text-[#949BA5]">{filtered.length} items</span>
        </div>
      </div>
    </div>
  );
};
