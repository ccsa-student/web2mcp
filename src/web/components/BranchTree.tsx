import React from 'react';
import {
  Ban,
  CheckCircle2,
  CircleDashed,
  CircleSlash,
  Copy,
  Eye,
  Loader2,
  Split,
  XCircle,
  type LucideIcon,
} from 'lucide-react';
import { isBranchDisallowed } from '../../shared/robots';
import { branchName, branchTools, findBranch } from '../../shared/siteTree';
import type { BranchState, SiteBlueprint, SiteBranch } from '../../shared/types';
import { cn } from './ui';

export function countOf(count: number, one: string, many = `${one}s`): string {
  return `${count.toLocaleString('en')} ${count === 1 ? one : many}`;
}

export function foundText(tree: SiteBranch[] = []): string {
  const found = tree.filter(({ parentId, state }) => parentId && state !== 'skipped');
  return `${countOf(found.length, 'branch', 'branches')} found.`;
}

export function stateText(site: SiteBlueprint, branch: SiteBranch): string {
  const tree = site.tree ?? [];
  switch (branch.state) {
    case 'live': {
      const [first, ...others] = branchTools(site, branch);
      return first ? `Live · ${first.name}${others.length > 0 ? ` +${others.length}` : ''}` : 'Live · no tools';
    }
    case 'pending':
      return `${countOf(branch.proposedTools?.length ?? 0, 'tool')} to review`;
    case 'duplicate': {
      const original = findBranch(tree, branch.duplicateOf ?? '');
      return `Same as ${original ? branchName(original) : 'another branch'}`;
    }
    case 'split':
      return `Split into ${countOf(tree.filter(({ parentId }) => parentId === branch.id).length, 'page')}`;
    case 'empty':
      return 'Nothing to extract';
    case 'failed':
      return 'Failed';
    case 'skipped':
      return 'Never opened';
    case 'unexplored':
      return isBranchDisallowed(site.published?.rules, branch) ? 'Robots asked to stay out' : 'Not explored';
  }
}

const STATE_ICONS: Record<BranchState, [LucideIcon, string]> = {
  live: [CheckCircle2, 'text-[#16A34A]'],
  pending: [Eye, 'text-[#D97706]'],
  unexplored: [CircleDashed, 'text-[#949BA5]'],
  duplicate: [Copy, 'text-[#949BA5]'],
  empty: [CircleSlash, 'text-[#949BA5]'],
  failed: [XCircle, 'text-[#DC2626]'],
  skipped: [Ban, 'text-[#949BA5]'],
  split: [Split, 'text-[#386BE5]'],
};

interface BranchListProps {
  site: SiteBlueprint;
  selectedId?: string;
  busyLabel: (branch: SiteBranch) => string | undefined;
  onSelect: (branchId: string) => void;
  inline: boolean;
  details: React.ReactNode;
}

const BranchRow: React.FC<BranchListProps & { branch: SiteBranch }> = ({
  site,
  branch,
  selectedId,
  busyLabel,
  onSelect,
  inline,
}) => {
  const [Icon, color] = STATE_ICONS[branch.state];
  const selected = branch.id === selectedId;
  const busy = busyLabel(branch);
  return (
    <button
      type="button"
      id={`row-${branch.id}`}
      data-branch={branch.pattern}
      aria-current={selected || undefined}
      aria-expanded={inline ? selected : undefined}
      onClick={() => onSelect(branch.id)}
      className={cn(
        'flex w-full min-w-0 items-start gap-2 rounded px-2 py-1.5 text-left transition-colors duration-75 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#386BE5]/60',
        selected ? 'bg-[#EDF2FF]' : 'hover:bg-[#FAFAFB]',
      )}
    >
      {busy ? (
        <Loader2 aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin text-[#386BE5]" />
      ) : (
        <Icon aria-hidden="true" className={cn('mt-0.5 h-3.5 w-3.5 shrink-0', color)} />
      )}
      <span className="flex min-w-0 flex-1 flex-col gap-x-3 sm:flex-row sm:justify-between">
        <span className="min-w-0 sm:flex-1">
          <span
            className={cn(
              'line-clamp-2 font-mono text-[12.5px] leading-[18px] text-[#1C1D1F] [overflow-wrap:anywhere]',
              selected && 'font-medium',
            )}
          >
            {branchName(branch)}
          </span>
        </span>
        <span className="flex shrink-0 flex-wrap items-baseline gap-x-2 text-[11px] leading-[18px] text-[#707781] sm:max-w-[60%] sm:justify-end">
          {branch.linkCount > 1 && <span>{branch.linkCount} pages</span>}
          {!branch.enabled && (
            <span className="rounded border border-[#CAD0D9] bg-[#FFFFFF] px-1 font-mono text-[10px] leading-4 text-[#505967]">
              Off
            </span>
          )}
          <span
            className={cn(
              '[overflow-wrap:anywhere]',
              branch.state === 'pending' && 'font-medium text-[#92400E]',
              branch.state === 'failed' && 'text-[#9F1239]',
            )}
          >
            {busy ?? stateText(site, branch)}
          </span>
        </span>
      </span>
    </button>
  );
};

const BranchNode: React.FC<BranchListProps & { branch: SiteBranch }> = (props) => {
  const { site, branch, selectedId, inline, details } = props;
  const children = site.tree!.filter(
    ({ parentId, state }) => parentId === branch.id && state !== 'skipped',
  );
  return (
    <li className="min-w-0">
      <BranchRow {...props} />
      {inline && branch.id === selectedId && details}
      {children.length > 0 && (
        <ul className="ml-[15px] border-l border-[#E4E7EC] pl-2">
          {children.map((child) => (
            <BranchNode key={child.id} {...props} branch={child} />
          ))}
        </ul>
      )}
    </li>
  );
};

export const BranchTree: React.FC<BranchListProps> = (props) => {
  const tree = props.site.tree!;
  const root = tree.find(({ parentId }) => !parentId)!;
  const skipped = tree.filter(({ state }) => state === 'skipped');
  return (
    <div className="min-w-0 space-y-5">
      <ul aria-label={`Pages of ${props.site.name}`}>
        <BranchNode {...props} branch={root} />
      </ul>
      {skipped.length > 0 && (
        <div>
          <h2 className="text-xs font-medium text-[#1C1D1F]">Skipped ({skipped.length})</h2>
          <p className="mb-1.5 mt-0.5 text-[11px] text-[#707781]">
            These links perform an action, such as signing out, so they are never opened.
          </p>
          <ul aria-label="Skipped">
            {skipped.map((branch) => (
              <BranchNode key={branch.id} {...props} branch={branch} />
            ))}
          </ul>
        </div>
      )}
    </div>
  );
};
