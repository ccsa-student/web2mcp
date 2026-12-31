import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Loader2, Network } from 'lucide-react';
import {
  branchName,
  findBranch,
  hasLoginHeader,
  liveTools,
  subtreeIds,
  TREE_LIMITS,
} from '../../shared/siteTree';
import { findApiTool, HOST_NAME, suggestedApis } from '../../shared/capturedApis';
import type { AgentGrowthPolicy, CapturedApiEndpoint, SiteBlueprint, SiteBranch } from '../../shared/types';
import { api, type BranchResponse } from '../api/client';
import { ActionButton, BranchDetails, exploredBranches } from './BranchDetails';
import { BranchTree, countOf, foundText, stateText } from './BranchTree';
import { RecordingPanel } from './RecordingPanel';
import { SuggestedApis } from './SuggestedApis';
import { ConfirmDialog, EmptyState, ErrorBanner, SectionHeader, type ToastMessage } from './ui';

const MANY_TOOLS = 30;
const PRIMARY_BUTTON =
  'inline-flex items-center gap-1.5 rounded bg-[#1F2125] px-4 py-2 font-mono text-[11px] font-medium uppercase tracking-[0.05em] text-[#FFFFFF] transition hover:bg-[#111315] focus:outline-none focus:ring-2 focus:ring-[#386BE5]/40 disabled:opacity-60';

const GROWTH_HELP: Record<AgentGrowthPolicy, string> = {
  propose: 'Agents can explore pages. You approve the tools they find.',
  auto: 'Agents can explore pages, and the tools they find go live at once.',
  off: 'Agents cannot explore pages.',
};

type Notice = [tone: ToastMessage['tone'], title: string, description?: string];

let busyLabels: Record<string, string> = {};
const busyListeners = new Set<() => void>();

function setBusy(key: string, label?: string): void {
  const { [key]: _, ...others } = busyLabels;
  busyLabels = label ? { ...others, [key]: label } : others;
  busyListeners.forEach((notify) => notify());
}

function subscribeBusy(notify: () => void): () => void {
  busyListeners.add(notify);
  return () => busyListeners.delete(notify);
}

const wideScreen = window.matchMedia('(min-width: 1024px)');

function subscribeWide(notify: () => void): () => void {
  wideScreen.addEventListener('change', notify);
  return () => wideScreen.removeEventListener('change', notify);
}

function useSavedLogin(site: SiteBlueprint): boolean {
  const [sessionSlug, setSessionSlug] = useState<string | null>(null);
  const { slug } = site;
  const auto = site.agentGrowth === 'auto';

  useEffect(() => {
    if (!auto) return;
    let current = true;
    void api
      .getSiteSession(slug)
      .then(({ hasSession }) => current && setSessionSlug(hasSession ? slug : null))
      .catch(() => undefined);
    return () => {
      current = false;
    };
  }, [slug, auto]);

  return hasLoginHeader(site) || sessionSlug === slug;
}

const GrowthChoice: React.FC<{
  site: SiteBlueprint;
  saving?: string;
  onChange: (policy: AgentGrowthPolicy) => void;
}> = ({ site, saving, onChange }) => {
  const policy = site.agentGrowth ?? 'propose';
  const savedLogin = useSavedLogin(site);
  return (
    <div className="min-w-0 sm:max-w-xs">
      <label className="flex items-center gap-2 text-xs font-medium text-[#1C1D1F] sm:justify-end">
        Agent growth
        <select
          value={saving ?? policy}
          onChange={(event) => onChange(event.target.value as AgentGrowthPolicy)}
          className="rounded border border-[#CAD0D9] bg-[#FFFFFF] px-2 py-1.5 text-xs font-normal text-[#1C1D1F] focus:border-[#386BE5] focus:outline-none focus:ring-2 focus:ring-[#386BE5]/20"
        >
          <option value="propose">Propose</option>
          <option value="auto">Auto</option>
          <option value="off">Off</option>
        </select>
      </label>
      <p className="mt-1 text-[11px] leading-relaxed text-[#707781] sm:text-right">
        {saving
          ? 'Saving…'
          : policy === 'auto' && savedLogin
            ? 'This site has a saved login or key, so proposals still need your approval.'
            : GROWTH_HELP[policy]}
      </p>
    </div>
  );
};

const CodeModeHint: React.FC<{ count: number; busy: boolean; onEnable: () => void }> = ({
  count,
  busy,
  onEnable,
}) => (
  <div className="flex flex-col gap-3 rounded border border-[#386BE5]/25 bg-[#EDF2FF] px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
    <p className="min-w-0 text-xs leading-relaxed text-[#1C1D1F]">
      This site has {count} live tools, which is a lot for an agent to choose from. Code Mode replaces
      them with one tool to look them up and one to run them.
    </p>
    <button type="button" disabled={busy} onClick={onEnable} className={`${PRIMARY_BUTTON} shrink-0 self-start sm:self-auto`}>
      Turn on Code Mode
    </button>
  </div>
);

function removedTools(site: SiteBlueprint, branch: SiteBranch): number {
  const ids = subtreeIds(site.tree!, branch.id);
  return site.tools.filter(({ branchId }) => branchId && ids.has(branchId)).length;
}

function removalText(site: SiteBlueprint, branch: SiteBranch): string {
  const below = subtreeIds(site.tree!, branch.id).size - 1;
  const tools = countOf(removedTools(site, branch), 'tool');
  const goes = below > 0 ? `${tools} and ${countOf(below, 'branch', 'branches')} below it` : tools;
  return `${goes} will be removed. The branch itself stays on the map as not explored, so you can grow it again.`;
}

function publishedText({ published }: SiteBlueprint): string {
  if (!published?.readAt) return 'Published files not checked yet';
  const { rules, rulesCut, sitemapPages = 0, specUrl } = published;
  const found = [
    rulesCut ? 'robots.txt (too long, read in part)' : rules.length > 0 && 'robots.txt',
    sitemapPages > 0 && `sitemap ${countOf(sitemapPages, 'page')}`,
    specUrl && new URL(specUrl).pathname,
  ];
  return found.filter(Boolean).join(' · ') || 'No robots rules, sitemap or API description found';
}

function scriptsText({ scripts }: SiteBlueprint): string {
  if (!scripts) return '';
  const notRead = scripts.skippedFiles > 0 ? `, ${scripts.skippedFiles} not read` : '';
  return ` · ${countOf(scripts.files, 'script')}${notRead}`;
}

function foundInScripts(site: SiteBlueprint): string {
  const count = suggestedApis(site).filter((api) => api.source === 'script' && !findApiTool(site, api)).length;
  const files = site.scripts?.files ?? 0;
  const place = files > 0 ? countOf(files, 'script') : 'the pages';
  return count > 0 ? `${countOf(count, 'API')} found in ${place}` : `No new API addresses in ${place}`;
}

interface SiteMapProps {
  site: SiteBlueprint | null;
  requestedBranchId: string | null;
  onRequestedBranchShown: () => void;
  onSiteUpdated: (site: SiteBlueprint) => void;
  onToast: (tone: ToastMessage['tone'], title: string, desc?: string) => void;
  onOpenDiscover: () => void;
  onOpenTool: (toolName: string) => void;
}

export const SiteMap: React.FC<SiteMapProps> = ({
  site,
  requestedBranchId,
  onRequestedBranchShown,
  onSiteUpdated,
  onToast,
  onOpenDiscover,
  onOpenTool,
}) => {
  const wide = useSyncExternalStore(subscribeWide, () => wideScreen.matches);
  const busy = useSyncExternalStore(subscribeBusy, () => busyLabels);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const suggestionsRef = useRef<HTMLElement>(null);
  const searchRef = useRef<HTMLButtonElement>(null);
  const [recorded, setRecorded] = useState<Record<string, CapturedApiEndpoint[]>>({});
  const [approvedHosts, setApprovedHosts] = useState<Record<string, string[]>>({});
  const [failure, setFailure] = useState<{ siteId: string; title: string; message: string } | null>(null);

  useEffect(() => {
    if (!requestedBranchId) return;
    setSelectedId(requestedBranchId);
    document.getElementById(`row-${requestedBranchId}`)?.scrollIntoView({ block: 'center' });
    onRequestedBranchShown();
  }, [requestedBranchId]);

  if (!site) {
    return (
      <EmptyState
        icon={<Network className="h-5 w-5" />}
        title="No site selected"
        description="Discover a website to see its pages and turn more of them into tools."
        action={
          <button type="button" onClick={onOpenDiscover} className={PRIMARY_BUTTON}>
            Discover Site
          </button>
        }
      />
    );
  }

  const run = async (
    key: string,
    label: string,
    failureTitle: string,
    task: () => Promise<{ site: SiteBlueprint; notice?: Notice }>,
  ) => {
    if (busyLabels[key]) return;
    setBusy(key, label);
    setFailure(null);
    try {
      const { site: updated, notice } = await task();
      onSiteUpdated(updated);
      if (notice) onToast(...notice);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unexpected error';
      setFailure({ siteId: site.id, title: failureTitle, message });
      onToast('error', failureTitle, message);
    } finally {
      setBusy(key);
    }
  };

  const failureBanner = failure?.siteId === site.id && (
    <ErrorBanner title={failure.title} message={failure.message} onDismiss={() => setFailure(null)} />
  );

  const { tree } = site;
  if (!tree) {
    return (
      <div className="space-y-4">
        {failureBanner}
        <EmptyState
          icon={<Network className="h-5 w-5" />}
          title={`${site.name} has no map yet`}
          description="Mapping reads the links on the home page once. The tools you have stay as they are."
          action={
            <button
              type="button"
              disabled={Boolean(busy[site.id])}
              onClick={() =>
                void run(site.id, 'Mapping…', 'Mapping failed', async () => {
                  const mapped = await api.startTree(site.slug);
                  return { site: mapped, notice: ['success', `Mapped ${site.name}`, foundText(mapped.tree)] };
                })
              }
              className={PRIMARY_BUTTON}
            >
              {busy[site.id] && <Loader2 aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />}
              {busy[site.id] ?? 'Map this site'}
            </button>
          }
        />
      </div>
    );
  }

  const root = tree.find(({ parentId }) => !parentId);
  const selected = findBranch(tree, selectedId ?? '') ?? (wide ? root : undefined);
  const removing = findBranch(tree, removingId ?? '');
  const busyKey = (branch: SiteBranch) => `${site.id}/${branch.id}`;

  const runOnBranch = (
    branch: SiteBranch,
    label: string,
    verb: string,
    request: () => Promise<BranchResponse>,
    noticeOf?: (response: BranchResponse) => Notice,
  ) =>
    void run(busyKey(branch), label, `${branchName(branch)} could not be ${verb}`, async () => {
      const response = await request();
      return { site: response.site, notice: noticeOf?.(response) };
    });

  const growthKey = `${site.id}/growth`;
  const chooseGrowth = (choice: AgentGrowthPolicy) => {
    if (busyLabels[growthKey]) {
      setBusy(growthKey, choice);
      return;
    }
    void run(growthKey, choice, 'Saving failed', async () => {
      let updated: SiteBlueprint;
      let agentGrowth: AgentGrowthPolicy;
      do {
        agentGrowth = busyLabels[growthKey] as AgentGrowthPolicy;
        updated = await api.updateSite(site.slug, { agentGrowth });
        onSiteUpdated(updated);
      } while (busyLabels[growthKey] !== agentGrowth);
      return { site: updated };
    });
  };

  const publishedKey = `${site.id}/published`;
  const checkPublished = () =>
    void run(publishedKey, 'Checking…', 'Published files could not be read', async () => {
      const updated = await api.readPublished(site.slug);
      return { site: updated, notice: ['success', 'Checked published files', publishedText(updated)] };
    });

  const scriptsKey = `${site.id}/scripts`;
  const searchScripts = (hosts: string[] = []) =>
    void run(scriptsKey, 'Searching…', 'Scripts could not be searched', async () => {
      const updated = await api.searchScripts(site.slug, hosts);
      setApprovedHosts((known) => ({ ...known, [site.id]: hosts }));
      return { site: updated, notice: ['success', foundInScripts(updated)] };
    });

  const enableCodeMode = () =>
    void run(site.id, 'Saving…', 'Saving failed', async () => ({
      site: await api.updateSite(site.slug, { mcpCodeMode: true }),
    }));

  const grow = (branch: SiteBranch) =>
    runOnBranch(
      branch,
      'Exploring…',
      'explored',
      () => api.growBranch(site.slug, branch.id),
      ({ site: updated, branch: grown }) => [
        grown.state === 'pending' ? 'success' : grown.state === 'failed' ? 'error' : 'info',
        `${branchName(grown)}: ${stateText(updated, grown)}`,
        grown.error ?? updated.name,
      ],
    );

  const remove = (branch: SiteBranch) => {
    setRemovingId(null);
    void run(busyKey(branch), 'Removing…', `${branchName(branch)} could not be removed`, async () => ({
      site: await api.removeBranch(site.slug, branch.id),
    }));
  };

  const details = selected && (
    <BranchDetails
      key={selected.id}
      site={site}
      branch={selected}
      busy={busy[busyKey(selected)]}
      className={
        wide
          ? 'sticky top-0 max-h-[calc(100vh-6rem)] overflow-y-auto rounded border border-[#E4E7EC] p-4'
          : 'my-2 rounded border border-[#CAD0D9] bg-[#FFFFFF] p-3'
      }
      onGrow={() => grow(selected)}
      onApprove={() =>
        runOnBranch(selected, 'Approving…', 'approved', () => api.approveBranch(site.slug, selected.id))
      }
      onRemove={() =>
        selected.state === 'pending' && removedTools(site, selected) === 0
          ? remove(selected)
          : setRemovingId(selected.id)
      }
      onSetEnabled={(enabled) =>
        runOnBranch(selected, 'Saving…', 'switched', () => api.setBranchEnabled(site.slug, selected.id, enabled))
      }
      onOpenTool={onOpenTool}
    />
  );

  const live = liveTools(site).length;

  const showSuggestions = () => {
    suggestionsRef.current?.scrollIntoView({ block: 'start' });
    suggestionsRef.current?.focus({ preventScroll: true });
  };

  const showRecorded = (apis: CapturedApiEndpoint[]) => setRecorded((known) => ({ ...known, [site.id]: apis }));

  return (
    <div>
      <div className="space-y-5">
        <SectionHeader
          title={site.name}
          subtitle={`Explored ${exploredBranches(tree).length} of ${TREE_LIMITS.explored}`}
          eyebrow="Map"
          actions={
            <GrowthChoice site={site} saving={busy[growthKey]} onChange={chooseGrowth} />
          }
        />
        <div className="flex flex-wrap items-center gap-x-2 gap-y-2">
          <p className="min-w-0 flex-1 basis-full font-mono text-[11.5px] text-[#707781] [overflow-wrap:anywhere] sm:basis-0">
            {publishedText(site)}
            {scriptsText(site)}
          </p>
          <RecordingPanel
            key={site.id}
            site={site}
            onSuggestions={showRecorded}
            onShowSuggestions={recorded[site.id]?.length ? showSuggestions : undefined}
            onToast={onToast}
          />
          <ActionButton
            label={busy[publishedKey] ?? 'Check published files'}
            busy={busy[publishedKey]}
            onClick={checkPublished}
          />
          <ActionButton
            label={busy[scriptsKey] ?? 'Search scripts'}
            busy={busy[scriptsKey]}
            buttonRef={searchRef}
            onClick={() => searchScripts()}
          />
        </div>
        {site.scripts && site.scripts.otherHosts.length > 0 && (
          <ul className="space-y-2">
            {site.scripts.otherHosts.map(({ host, files }) => (
              <li key={host} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-xs text-[#505967]">
                <span className="min-w-0 [overflow-wrap:anywhere]">
                  {countOf(files, 'file')} on {host} {files === 1 ? 'was' : 'were'} not read
                </span>
                {HOST_NAME.test(host) && (
                  <ActionButton
                    label={files === 1 ? 'Read it too' : 'Read them too'}
                    busy={busy[scriptsKey]}
                    onClick={() => {
                      searchRef.current?.focus();
                      searchScripts([...(approvedHosts[site.id] ?? []), host]);
                    }}
                  />
                )}
              </li>
            ))}
          </ul>
        )}
        {failureBanner}
        {live > MANY_TOOLS && !site.mcpCodeMode && (
          <CodeModeHint
            count={live}
            busy={Boolean(busy[site.id])}
            onEnable={enableCodeMode}
          />
        )}
        <div className="grid min-w-0 items-start gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,25rem)]">
          <BranchTree
            site={site}
            selectedId={selected?.id}
            busyLabel={(branch) => busy[busyKey(branch)]}
            onSelect={(branchId) => setSelectedId(!wide && branchId === selected?.id ? null : branchId)}
            inline={!wide}
            details={details}
          />
          {wide && details}
        </div>
        <SuggestedApis
          site={site}
          sectionRef={suggestionsRef}
          recorded={recorded[site.id] ?? []}
          onRecordedChange={showRecorded}
          onSiteUpdated={onSiteUpdated}
          onToast={onToast}
          onOpenTool={onOpenTool}
        />
      </div>
      <ConfirmDialog
        open={Boolean(removing)}
        danger
        title={`Remove ${removing ? branchName(removing) : ''}?`}
        description={removing ? removalText(site, removing) : ''}
        confirmLabel="Remove"
        onCancel={() => setRemovingId(null)}
        onConfirm={() => removing && remove(removing)}
      />
    </div>
  );
};
