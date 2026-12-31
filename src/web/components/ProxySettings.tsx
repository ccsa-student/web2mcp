import React, { useEffect, useId, useRef, useState } from 'react';
import { Loader2, Network, Trash2 } from 'lucide-react';
import type { ProxyOverview, ProxyProblem, PublicProxy } from '../../shared/types';
import { api, type ProxyTestAnswer } from '../api/client';
import { cn, ErrorBanner, formatDuration, formatRelativeTime } from './ui';

const REFRESH_MS = 3_000;
const PROBLEMS: Record<ProxyProblem, string> = {
  refused: 'Connection refused',
  timeout: 'No answer within 5 s',
  login: 'Login refused (407)',
  unreachable: 'Cannot reach this site',
  dropped: 'Drops its connections',
};
const FIELD =
  'w-full min-w-0 rounded-md border border-[#CAD0D9] bg-[#FAFAFB] px-3 py-2 font-mono text-xs text-[#1C1D1F] placeholder:text-[#949BA5] focus:border-[#386BE5] focus:outline-none';
const BUTTON =
  'inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg border border-[#CAD0D9] bg-[#FFFFFF] px-3.5 py-2 text-xs font-semibold text-[#1C1D1F] hover:bg-[#FAFAFB] disabled:opacity-50 aria-disabled:opacity-50';

function describeUse({ visits, lastUsedAt, lastProblem, pausedUntil }: PublicProxy): string {
  const wait = pausedUntil ? Math.max(0, Math.ceil((Date.parse(pausedUntil) - Date.now()) / 1000)) : 0;
  return [
    pausedUntil && `next try in ${wait} s`,
    lastProblem && PROBLEMS[lastProblem],
    lastUsedAt ? `last used ${formatRelativeTime(lastUsedAt)}` : !lastProblem && 'Not used yet',
    visits > 0 && `${visits} ${visits === 1 ? 'visit' : 'visits'}`,
  ]
    .filter(Boolean)
    .join(' · ');
}

const ProxyRow: React.FC<{ proxy: PublicProxy; isBusy: boolean; onRemove: (row: Element) => void }> = ({
  proxy,
  isBusy,
  onRemove,
}) => (
  <li className="flex items-start gap-3 px-3 py-2.5" data-proxy={proxy.label}>
    <div className="min-w-0 flex-1">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="font-mono text-xs font-medium text-[#1C1D1F] [overflow-wrap:anywhere]">{proxy.label}</span>
        <span
          className={cn(
            'rounded border px-1.5 py-0.5 font-mono text-[10px] font-medium',
            proxy.pausedUntil
              ? 'border-amber-500/30 bg-amber-500/10 text-amber-800'
              : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700',
          )}
        >
          {proxy.pausedUntil ? 'Paused' : 'Ready'}
        </span>
        <span className="font-mono text-[11px] text-[#707781]">
          {proxy.username ? `${proxy.username}${proxy.hasPassword ? ' •••' : ''}` : 'no login'}
        </span>
      </div>
      <p className="mt-0.5 text-[11px] text-[#707781]">{describeUse(proxy)}</p>
    </div>
    <button
      type="button"
      aria-disabled={isBusy}
      onClick={(e) => onRemove(e.currentTarget.closest('li')!)}
      aria-label={`Remove ${proxy.label}`}
      className="rounded-md border border-[#CAD0D9] p-2 text-[#707781] hover:border-rose-500/40 hover:text-rose-600 aria-disabled:opacity-50"
    >
      <Trash2 className="h-3.5 w-3.5" />
    </button>
  </li>
);

export const ProxySettings: React.FC<{
  onToast: (tone: 'success' | 'error' | 'info' | 'warning', title: string, desc?: string) => void;
}> = ({ onToast }) => {
  const [overview, setOverview] = useState<ProxyOverview | null>(null);
  const [text, setText] = useState('');
  const [direct, setDirect] = useState<string>();
  const [address, setAddress] = useState('');
  const [results, setResults] = useState<ProxyTestAnswer['results']>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const actions = useRef(0);
  const id = useId();

  useEffect(() => {
    let isShown = true;
    const refresh = async () => {
      const before = actions.current;
      const latest = await api.getProxies().catch(() => null);
      if (isShown && latest && actions.current === before) setOverview(latest);
    };
    void refresh();
    const timer = setInterval(() => void refresh(), REFRESH_MS);
    void api
      .listSites()
      .then((sites) => sites.find(({ url }) => !/^https?:\/\/(localhost|127\.|\[::1\])/.test(url)))
      .then((site) => setAddress((typed) => typed || (site?.url ?? '')))
      .catch(() => undefined);
    return () => {
      isShown = false;
      clearInterval(timer);
    };
  }, []);

  const focus = (field: string) => document.getElementById(`${id}-${field}`)?.focus();

  const act = async (work: () => Promise<ProxyOverview>, done?: string) => {
    if (busy) return;
    actions.current += 1;
    setBusy(true);
    setError(null);
    try {
      setOverview(await work());
      if (done) onToast('success', done);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The proxies could not be changed');
    } finally {
      actions.current += 1;
      setBusy(false);
    }
  };

  const add = () =>
    act(async () => {
      const latest = await api.addProxies(text);
      setText('');
      focus('add');
      return latest;
    }, 'Proxies added');

  const remove = (proxyId: string, row: Element) =>
    act(async () => {
      const latest = await api.removeProxy(proxyId);
      const next = (row.nextElementSibling ?? row.previousElementSibling)?.querySelector('button');
      if (next) next.focus();
      else focus('add');
      return latest;
    });

  const test = () =>
    act(async () => {
      setResults([]);
      const answer = await api.testProxies(address.trim());
      setResults(answer.results);
      return answer.overview;
    });

  const saveDirect = () =>
    act(async () => {
      const latest = await api.updateProxies({ direct: (direct ?? '').split(/[\s,]+/) });
      setDirect(undefined);
      focus('direct');
      return latest;
    }, 'Hosts saved');

  if (!overview) return null;
  const { enabled, proxies } = overview;
  const switchTo = (isOn: boolean) => {
    if (busy) return;
    setOverview({ ...overview, enabled: isOn });
    void act(() => api.updateProxies({ enabled: isOn }));
  };
  const numberOf = (proxyId: string) => proxies.findIndex((proxy) => proxy.id === proxyId) + 1;

  return (
    <section
      aria-label="Proxies"
      className="min-w-0 space-y-4 rounded-md border border-[#E4E7EC] bg-[#FFFFFF] p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Network className="h-4 w-4 text-[#386BE5]" />
          <h2 className="text-sm font-semibold text-[#1C1D1F]">Proxies</h2>
          {busy && <Loader2 className="h-3.5 w-3.5 animate-spin text-[#707781]" />}
        </div>
        <label className="flex cursor-pointer items-center gap-2 text-xs text-[#505967]">
          <input
            type="checkbox"
            checked={enabled}
            disabled={!enabled && proxies.length === 0}
            aria-disabled={busy}
            onChange={(e) => switchTo(e.target.checked)}
            className="h-3.5 w-3.5 rounded border-[#CAD0D9] bg-[#FAFAFB] accent-[#1F2125]"
          />
          Send website visits through these proxies
        </label>
      </div>

      {error && <ErrorBanner message={error} onDismiss={() => setError(null)} />}

      {proxies.length > 0 && (
        <ul className="divide-y divide-[#E4E7EC] rounded-md border border-[#E4E7EC]">
          {proxies.map((proxy) => (
            <ProxyRow
              key={proxy.id}
              proxy={proxy}
              isBusy={busy}
              onRemove={(row) => void remove(proxy.id, row)}
            />
          ))}
        </ul>
      )}

      <div>
        <label htmlFor={`${id}-add`} className="mb-1 block text-xs font-medium text-[#707781]">
          Add proxies, one per line
        </label>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-start">
          <textarea
            id={`${id}-add`}
            rows={3}
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="http://user:password@host:port"
            spellCheck={false}
            autoComplete="off"
            className={FIELD}
          />
          <button
            type="button"
            disabled={!text.trim()}
            aria-disabled={busy}
            onClick={() => void add()}
            className={BUTTON}
          >
            Add
          </button>
        </div>
      </div>

      <div>
        <label htmlFor={`${id}-test`} className="mb-1 block text-xs font-medium text-[#707781]">
          Test address
        </label>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-start">
          <input
            id={`${id}-test`}
            type="text"
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            placeholder="https://shop.example"
            className={FIELD}
          />
          <button
            type="button"
            disabled={proxies.length === 0 || !address.trim()}
            aria-disabled={busy}
            onClick={() => void test()}
            className={BUTTON}
          >
            Test all
          </button>
        </div>
        {results.length > 0 && (
          <p role="status" className="mt-1.5 text-[11px] text-[#505967]">
            {results
              .filter((result) => numberOf(result.id) > 0)
              .map(
                ({ id: proxyId, ms, problem }) =>
                  `${numberOf(proxyId)}: ${problem ? PROBLEMS[problem] : `works, ${formatDuration(ms)}`}`,
              )
              .join(' · ')}
          </p>
        )}
      </div>

      <div>
        <label htmlFor={`${id}-direct`} className="mb-1 block text-xs font-medium text-[#707781]">
          Connect directly to these hosts
        </label>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-start">
          <textarea
            id={`${id}-direct`}
            rows={2}
            value={direct ?? overview.direct.join('\n')}
            onChange={(e) => setDirect(e.target.value)}
            placeholder="intranet.example"
            spellCheck={false}
            className={FIELD}
          />
          <button
            type="button"
            disabled={direct === undefined}
            aria-disabled={busy}
            onClick={() => void saveDirect()}
            className={BUTTON}
          >
            Save
          </button>
        </div>
      </div>

      <p className="text-[11px] text-[#707781]">
        Only a broken proxy is skipped, never a site&apos;s refusal. If no proxy works, nothing is sent.
        States are this Studio&apos;s own: agents that started their own web2mcp server keep separate ones.
      </p>
    </section>
  );
};
