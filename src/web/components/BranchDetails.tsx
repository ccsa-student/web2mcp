import React, { useEffect, useRef } from 'react';
import { Loader2 } from 'lucide-react';
import { isBranchDisallowed } from '../../shared/robots';
import { branchName, branchTools, findBranch, isGrowable, TREE_LIMITS } from '../../shared/siteTree';
import type { BranchState, SiteBlueprint, SiteBranch, ToolSpec } from '../../shared/types';
import { stateText } from './BranchTree';
import { cn, ErrorBanner, formatRelativeTime } from './ui';

const STATE_HELP: Record<BranchState, string> = {
  live: 'Agents can call the tools of this branch.',
  pending: 'Check the tools and sample items. Agents can call the tools once you approve them.',
  unexplored: 'Growing opens up to two example pages, which takes a few seconds, and proposes tools for them.',
  duplicate: 'These pages show the same content, so they got no tools of their own.',
  empty: 'No tool could be built from the example pages.',
  failed: 'The example pages could not be explored.',
  skipped: 'This link performs an action on the site, so it is never opened.',
  split: 'These pages differ too much for one tool, so each has its own branch below this one.',
};

const SWITCHED_OFF_HELP: Partial<Record<BranchState, string>> = {
  live: 'Switched off, so agents cannot call the tools of this branch.',
  pending:
    'Check the tools and sample items. This branch is switched off, so agents cannot call its tools, even after you approve them.',
};

const SWITCHABLE: BranchState[] = ['live', 'pending', 'unexplored', 'failed'];
const RESETTABLE: BranchState[] = ['live', 'duplicate', 'empty', 'failed', 'split'];

export function exploredBranches(tree: SiteBranch[]): SiteBranch[] {
  return tree.filter(({ parentId, exploredAt }) => parentId && exploredAt);
}

function growBlocker(tree: SiteBranch[], branch: SiteBranch): string | undefined {
  if (exploredBranches(tree).filter((other) => other !== branch).length >= TREE_LIMITS.explored) {
    return `This site has ${TREE_LIMITS.explored} explored branches, the most it can have. Remove one to grow another.`;
  }
  const parent = findBranch(tree, branch.parentId ?? '');
  return parent?.state === 'pending' ? `Approve ${branchName(parent)} before growing this branch.` : undefined;
}

export const ActionButton: React.FC<{
  label: string;
  busy?: string;
  tone?: 'primary' | 'plain' | 'danger';
  type?: 'button' | 'submit';
  onClick?: () => void;
  buttonRef?: React.Ref<HTMLButtonElement>;
}> = ({ label, busy, tone = 'plain', type = 'button', onClick, buttonRef }) => (
  <button
    ref={buttonRef}
    type={type}
    aria-disabled={busy !== undefined}
    onClick={onClick}
    className={cn(
      'inline-flex items-center gap-1.5 rounded border px-3 py-1.5 font-mono text-[11px] font-medium uppercase tracking-[0.04em] transition focus:outline-none focus:ring-2 focus:ring-[#386BE5]/40 aria-disabled:cursor-not-allowed aria-disabled:opacity-60',
      tone === 'primary' && 'border-[#1F2125] bg-[#1F2125] text-[#FFFFFF] hover:bg-[#111315]',
      tone === 'plain' && 'border-[#CAD0D9] bg-[#FFFFFF] text-[#1C1D1F] hover:border-[#505967] hover:bg-[#FAFAFB]',
      tone === 'danger' && 'border-[#CAD0D9] bg-[#FFFFFF] text-[#9F1239] hover:border-[#DC2626] hover:bg-[#FFF1F2]',
    )}
  >
    {tone === 'primary' && busy && <Loader2 aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />}
    {(tone === 'primary' && busy) || label}
  </button>
);

const PageText: React.FC<{ value: unknown }> = ({ value }) => {
  const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
  if (!/^https?:\/\//i.test(text) || !URL.canParse(text)) return <>{text}</>;
  return (
    <a
      href={text}
      target="_blank"
      rel="noreferrer"
      className="rounded text-[#2458B3] hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-[#386BE5]/60"
    >
      {text}
    </a>
  );
};

const Block: React.FC<{ title: string; children: React.ReactNode }> = ({ title, children }) => (
  <div className="border-t border-[#E4E7EC] pt-3">
    <h3 className="mb-1.5 text-xs font-medium text-[#1C1D1F]">{title}</h3>
    {children}
  </div>
);

const ToolList: React.FC<{ tools: ToolSpec[]; onOpen?: (toolName: string) => void }> = ({ tools, onOpen }) => (
  <ul className="space-y-3">
    {tools.map((tool) => (
      <li key={tool.id} className="min-w-0 text-[11.5px] leading-relaxed text-[#505967] [overflow-wrap:anywhere]">
        {onOpen ? (
          <button
            type="button"
            title="Open in the Playground"
            onClick={() => onOpen(tool.name)}
            className="rounded text-left font-mono text-[12.5px] text-[#2458B3] hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-[#386BE5]/60"
          >
            {tool.name}
          </button>
        ) : (
          <span className="font-mono text-[12.5px] text-[#1C1D1F]">{tool.name}</span>
        )}
        <p>{tool.description}</p>
        {tool.params.length > 0 && <p>Inputs: {tool.params.map(({ name }) => name).join(', ')}</p>}
        <p>Fields: {tool.fields.map(({ name }) => name).join(', ')}</p>
      </li>
    ))}
  </ul>
);

const SampleItems: React.FC<{ items: Record<string, unknown>[] }> = ({ items }) => (
  <ul className="space-y-2">
    {items.map((item, index) => (
      <li key={index} className="rounded border border-[#E4E7EC] bg-[#FAFAFB] px-3 py-2">
        <dl className="space-y-1 text-[11.5px] leading-relaxed">
          {Object.entries(item).map(([field, value]) => (
            <div key={field} className="flex min-w-0 gap-2">
              <dt className="w-20 shrink-0 font-mono text-[10.5px] leading-[19px] text-[#707781] [overflow-wrap:anywhere]">
                {field}
              </dt>
              <dd className="line-clamp-3 min-w-0 flex-1 text-[#1C1D1F] [overflow-wrap:anywhere]">
                <PageText value={value} />
              </dd>
            </div>
          ))}
        </dl>
      </li>
    ))}
  </ul>
);

const AgentSwitch: React.FC<{ enabled: boolean; busy: boolean; onChange: (enabled: boolean) => void }> = ({
  enabled,
  busy,
  onChange,
}) => (
  <div className="flex items-start justify-between gap-4 border-t border-[#E4E7EC] pt-3">
    <div className="min-w-0">
      <div className="text-xs font-medium text-[#1C1D1F]">Available to agents: {enabled ? 'on' : 'off'}</div>
      <p className="mt-0.5 text-[11px] leading-relaxed text-[#707781]">
        Off hides this branch&apos;s own tools from agents, REST, OpenAPI and exports. Branches below it keep
        theirs, and the Playground still runs all of them.
      </p>
    </div>
    <button
      type="button"
      role="switch"
      aria-checked={enabled}
      aria-label="Available to agents"
      aria-disabled={busy}
      onClick={() => onChange(!enabled)}
      className={cn(
        'relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition focus:outline-none focus:ring-2 focus:ring-[#386BE5]/40 aria-disabled:cursor-not-allowed aria-disabled:opacity-50',
        enabled ? 'border-[#1F2125] bg-[#1F2125]' : 'border-[#949BA5] bg-[#CAD0D9]',
      )}
    >
      <span
        className={cn(
          'inline-block h-4 w-4 rounded-full bg-white shadow transition-transform',
          enabled ? 'translate-x-5' : 'translate-x-0.5',
        )}
      />
    </button>
  </div>
);

export interface BranchDetailsProps {
  site: SiteBlueprint;
  branch: SiteBranch;
  busy?: string;
  className?: string;
  onGrow: () => void;
  onApprove: () => void;
  onRemove: () => void;
  onSetEnabled: (enabled: boolean) => void;
  onOpenTool: (toolName: string) => void;
}

export const BranchDetails: React.FC<BranchDetailsProps> = ({
  site,
  branch,
  busy,
  className,
  onGrow,
  onApprove,
  onRemove,
  onSetEnabled,
  onOpenTool,
}) => {
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const { state, parentId, depth, linkCount, samples, landedUrl, sampleItems, error, exploredAt, grownBy } = branch;
  const tools = branchTools(site, branch);
  const growable = isGrowable(branch);
  const blocker = growable ? growBlocker(site.tree!, branch) : undefined;
  const note = state === 'failed' ? blocker : (blocker ?? error);

  useEffect(() => {
    if (document.activeElement === document.body) headingRef.current?.focus({ preventScroll: true });
  }, [state]);

  return (
    <section aria-label="Branch details" className={cn('min-w-0 space-y-4', className)}>
      <div className="min-w-0">
        <h2
          ref={headingRef}
          tabIndex={-1}
          className="rounded font-mono text-sm font-medium text-[#1C1D1F] [overflow-wrap:anywhere] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#386BE5]/60"
        >
          {branchName(branch)}
        </h2>
        <p className="mt-1 text-[11.5px] text-[#707781] [overflow-wrap:anywhere]">
          {stateText(site, branch)}
          {linkCount > 1 && ` · ${linkCount} pages`}
          {exploredAt && ` · explored ${formatRelativeTime(exploredAt)} by ${grownBy === 'agent' ? 'an agent' : 'you'}`}
        </p>
        <p className="mt-2 text-xs leading-relaxed text-[#505967]">
          {(!branch.enabled && SWITCHED_OFF_HELP[state]) || STATE_HELP[state]}
        </p>
        {depth >= TREE_LIMITS.depth && state !== 'skipped' && (
          <p className="mt-2 text-xs leading-relaxed text-[#505967]">
            This branch is {TREE_LIMITS.depth} levels below Home, so links found on it are not added to the map.
          </p>
        )}
        {growable && isBranchDisallowed(site.published?.rules, branch) && (
          <p className="mt-2 text-xs leading-relaxed text-[#92400E]">
            The site&apos;s robots.txt asks robots to stay out. Settings decide whether agents follow that.
          </p>
        )}
        {note && <p className="mt-2 text-xs leading-relaxed text-[#92400E] [overflow-wrap:anywhere]">{note}</p>}
      </div>

      {state === 'failed' && error && <ErrorBanner title="Why it failed" message={error} />}

      {parentId && state !== 'skipped' && (
        <div className="flex flex-wrap gap-2 empty:hidden">
          {growable && !blocker && (
            <ActionButton
              tone="primary"
              label={state === 'failed' ? 'Grow again' : 'Grow'}
              busy={busy}
              onClick={onGrow}
            />
          )}
          {state === 'pending' && (
            <>
              <ActionButton tone="primary" label="Approve" busy={busy} onClick={onApprove} />
              <ActionButton label="Discard" busy={busy} onClick={onRemove} />
            </>
          )}
          {RESETTABLE.includes(state) && (
            <ActionButton tone="danger" label="Remove" busy={busy} onClick={onRemove} />
          )}
        </div>
      )}

      {SWITCHABLE.includes(state) && (
        <AgentSwitch enabled={branch.enabled} busy={busy !== undefined} onChange={onSetEnabled} />
      )}

      {branch.proposedTools && (
        <Block title="Proposed tools">
          <ToolList tools={branch.proposedTools} />
        </Block>
      )}
      {tools.length > 0 && (
        <Block title="Tools">
          <ToolList tools={tools} onOpen={onOpenTool} />
        </Block>
      )}
      {sampleItems && sampleItems.length > 0 && (
        <Block title="Sample items">
          <SampleItems items={sampleItems} />
        </Block>
      )}
      <Block title={samples.length > 1 ? 'Example addresses' : 'Address'}>
        <ul className="space-y-1 text-[11.5px] leading-relaxed text-[#505967] [overflow-wrap:anywhere]">
          {samples.map((url) => (
            <li key={url}>
              <PageText value={url} />
            </li>
          ))}
          {landedUrl && (
            <li>
              Leads to <PageText value={landedUrl} />
            </li>
          )}
        </ul>
      </Block>
    </section>
  );
};
