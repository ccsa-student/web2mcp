import React, { useState } from 'react';
import { Inbox } from 'lucide-react';
import { isFinished } from '../../shared/requests';
import type { ActionRequest } from '../../shared/types';
import { api } from '../api/client';
import { ActionButton } from './BranchDetails';
import { RequestCard, STATE_LABELS, timeOf } from './RequestCard';
import { EmptyState, SectionHeader, type ToastMessage } from './ui';

interface RequestsPanelProps {
  requests: ActionRequest[];
  onChanged: () => Promise<unknown>;
  onToast: (tone: ToastMessage['tone'], title: string, description?: string) => void;
}

const LogEntry: React.FC<{ request: ActionRequest; onChanged: () => Promise<unknown> }> = ({ request, onChanged }) => {
  const [isOpen, setIsOpen] = useState(false);
  const { siteName, toolName, state, createdAt, answeredIn } = request;
  return (
    <li>
      <details onToggle={(e) => setIsOpen(e.currentTarget.open)}>
        <summary className="cursor-pointer rounded px-1 py-2 text-xs text-[#505967] [overflow-wrap:anywhere] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#386BE5]/60">
          {timeOf(createdAt)} <bdi className="text-[#1C1D1F]">{siteName}</bdi> ·{' '}
          <span className="font-mono text-[#1C1D1F]">{toolName}</span>{' '}
          <strong className="font-medium text-[#1C1D1F]">{STATE_LABELS[state]}</strong>
          {answeredIn && ` answered in ${answeredIn === 'studio' ? 'Studio' : 'the AI app'}`}
        </summary>
        {isOpen && <RequestCard request={request} onChanged={onChanged} />}
      </details>
    </li>
  );
};

export const RequestsPanel: React.FC<RequestsPanelProps> = ({ requests, onChanged, onToast }) => {
  const [openedAt] = useState(() => new Date().toISOString());
  const finished = requests.filter(({ state }) => isFinished(state));
  const current = requests
    .filter(
      ({ state, finishedAt, answeredAt, expiresAt }) =>
        !isFinished(state) || (finishedAt ?? answeredAt ?? expiresAt) > openedAt,
    )
    .reverse();

  const clearLog = async () => {
    try {
      await api.clearRequests();
      await onChanged();
    } catch (err) {
      onToast('error', 'Could not clear the log', err instanceof Error ? err.message : undefined);
    }
  };

  return (
    <div className="space-y-6">
      <SectionHeader
        title="Requests"
        subtitle="An agent that can run commands on this computer could answer these requests itself."
      />
      {current.length === 0 && (
        <EmptyState
          icon={<Inbox className="h-5 w-5" />}
          title="Nothing is waiting"
          description="Before a tool changes a website, web2mcp asks you here."
        />
      )}
      {current.map((request) => (
        <RequestCard key={request.id} request={request} onChanged={onChanged} keepsHeight />
      ))}
      {finished.length > 0 && (
        <section aria-label="Log">
          <div className="flex items-center justify-between gap-3 border-b border-[#E4E7EC] pb-2">
            <h2 className="text-sm font-medium text-[#1C1D1F]">Log</h2>
            <ActionButton label="Clear log" onClick={() => void clearLog()} />
          </div>
          <ul className="divide-y divide-[#EEEFF1]">
            {finished.map((request) => (
              <LogEntry key={request.id} request={request} onChanged={onChanged} />
            ))}
          </ul>
        </section>
      )}
    </div>
  );
};
