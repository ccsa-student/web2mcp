import React, { useRef, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { isFinished, requestMessage } from '../../shared/requests';
import type { ActionRequest, RequestState } from '../../shared/types';
import { api, ApiError, type RequestAnswer } from '../api/client';
import { ActionButton } from './BranchDetails';
import { cn, ErrorBanner } from './ui';

export const STATE_LABELS: Record<RequestState, string> = {
  waiting: 'Waiting',
  sending: 'Sending',
  accepted: 'Accepted',
  unclear: 'Unclear',
  not_sent: 'Not sent',
  declined: 'Declined',
  expired: 'Expired',
};

export function timeOf(iso: string): string {
  const date = new Date(iso);
  const isToday = date.toDateString() === new Date().toDateString();
  return date.toLocaleString([], { dateStyle: isToday ? undefined : 'short', timeStyle: 'short', hourCycle: 'h23' });
}

function explain(request: ActionRequest): string {
  const { state, expiresAt } = request;
  const ownWords: Partial<Record<RequestState, string>> = {
    waiting: `Nothing has been sent yet. You can answer until ${timeOf(expiresAt)}.`,
    sending: 'The answer was yes. It is being sent, which can take up to two minutes.',
    unclear: 'It may or may not have worked. Check the site before you send it again.',
    not_sent: 'Nothing was sent.',
    declined: 'The answer was no. Nothing was sent.',
  };
  return ownWords[state] ?? requestMessage(request);
}

const Fact: React.FC<{ name: string; value: string }> = ({ name, value }) => (
  <div className="flex min-w-0 gap-3">
    <dt className="w-24 shrink-0 font-mono text-[11px] leading-5 text-[#707781]">{name}</dt>
    <dd dir="auto" className="min-w-0 flex-1 whitespace-break-spaces leading-5 text-[#1C1D1F]">
      {value || <em className="text-[#707781]">empty</em>}
    </dd>
  </div>
);

export const RequestCard: React.FC<{
  request: ActionRequest;
  onChanged: () => Promise<unknown>;
  onAnswered?: (answer: RequestAnswer) => void;
  keepsHeight?: boolean;
}> = ({ request, onChanged, onAnswered, keepsHeight = false }) => {
  const { id, siteName, toolName, url, values, steps, origin, createdAt, warning, state, error, note, data } = request;
  const [isAnswering, setIsAnswering] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  const reason = [error, note].filter(Boolean).join(' ');
  const busy = isAnswering ? 'Answering…' : undefined;

  const answer = async (choice: RequestAnswer) => {
    if (isAnswering) return;
    setIsAnswering(true);
    setProblem(null);
    statusRef.current?.focus({ preventScroll: true });
    try {
      await api.answerRequest(id, choice);
      onAnswered?.(choice);
    } catch (err) {
      setProblem(
        err instanceof ApiError
          ? err.message
          : 'web2mcp did not answer, so your answer may not have arrived. You can answer again: it is never sent twice.',
      );
    }
    await onChanged().catch(() => undefined);
    setIsAnswering(false);
  };

  return (
    <article
      aria-label={`Request ${id}`}
      className="min-w-0 space-y-3 rounded-md border border-[#E4E7EC] bg-[#FFFFFF] p-4 text-xs text-[#505967] [overflow-wrap:anywhere]"
    >
      <header>
        <h2 className="text-sm font-medium text-[#1C1D1F]">
          <bdi>{siteName}</bdi> · <span className="font-mono">{toolName}</span>
        </h2>
        <p>
          asked by <bdi>{origin}</bdi>, {timeOf(createdAt)}
        </p>
      </header>
      <dl className="space-y-1">
        <Fact name="Address" value={url} />
        {values.map(({ name, value }) => (
          <Fact key={name} name={name} value={value} />
        ))}
      </dl>
      {steps.length > 0 && (
        <div>
          <h3 className="font-medium text-[#1C1D1F]">Steps</h3>
          <ol className="list-decimal space-y-1 pl-5">
            {steps.map((step, index) => (
              <li key={index} dir="auto" className="whitespace-break-spaces">
                {step}
              </li>
            ))}
          </ol>
        </div>
      )}
      {warning && (
        <p className="flex gap-2 rounded border border-[#F59E0B]/35 bg-[#FFFBEB] px-3 py-2 text-[#92400E]">
          <AlertTriangle aria-hidden="true" className="h-4 w-4 shrink-0" />
          {warning}
        </p>
      )}
      <p
        ref={statusRef}
        role="status"
        tabIndex={-1}
        className={cn('focus:outline-none', state === 'unclear' && 'text-[#92400E]')}
      >
        <strong className="font-medium text-[#1C1D1F]">{STATE_LABELS[state]}.</strong> {explain(request)}
        {reason && <span className="sr-only"> {reason}</span>}
      </p>
      {state === 'waiting' && problem && <ErrorBanner message={problem} />}
      <div className="min-h-8">
        {state === 'waiting' && (
          <div className="flex justify-end gap-2" onClickCapture={(e) => e.detail > 1 && e.stopPropagation()}>
            <ActionButton label="Don't send" busy={busy} onClick={() => void answer('decline')} />
            <ActionButton label="Send" tone="primary" busy={busy} onClick={() => void answer('send')} />
          </div>
        )}
        {isFinished(state) && (reason || data != null) && (
          <details open={!keepsHeight} className="group">
            <summary className="cursor-pointer truncate rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-[#386BE5]/60 group-open:whitespace-normal">
              {[data != null && 'What the site said', reason].filter(Boolean).join(' · ')}
            </summary>
            {data != null && (
              <pre className="mt-3 max-h-72 overflow-auto whitespace-pre-wrap rounded border border-[#E4E7EC] bg-[#FAFAFB] p-3 font-mono text-[11px] text-[#1C1D1F]">
                {JSON.stringify(data, null, 2)}
              </pre>
            )}
          </details>
        )}
      </div>
    </article>
  );
};
