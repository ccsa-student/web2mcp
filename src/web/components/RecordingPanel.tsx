import React, { useEffect, useRef, useState } from 'react';
import type { CapturedApiEndpoint, RecordingStatus, SiteBlueprint } from '../../shared/types';
import { api as client, type RecordingAnswer } from '../api/client';
import { ActionButton } from './BranchDetails';
import { countOf } from './BranchTree';
import { ErrorBanner, type ToastMessage } from './ui';

const REFRESH_MS = 2_000;
const OPENING = 'Opening…';
const MAX_HOSTS = 3;

interface RecordingPanelProps {
  site: SiteBlueprint;
  onSuggestions: (suggestions: CapturedApiEndpoint[]) => void;
  onShowSuggestions?: () => void;
  onToast: (tone: ToastMessage['tone'], title: string, desc?: string) => void;
}

function progressText({ startedAt, endsAt, calls, apis }: RecordingStatus): string {
  const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(startedAt)) / 1000));
  const clock = [Math.floor(seconds / 60), seconds % 60].map((part) => String(part).padStart(2, '0')).join(':');
  const end = new Date(endsAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return `Recording ${clock} · ${countOf(calls, 'call')} · ${countOf(apis, 'API')} · stops by itself at ${end}`;
}

const ResultText: React.FC<{ recording: RecordingStatus; onShowSuggestions?: () => void }> = ({
  recording: { calls, apis, added, alreadyKnown, notKept, otherHosts },
  onShowSuggestions,
}) => {
  if (apis === 0) {
    const isBuiltOnServer = calls === 0 && otherHosts.length === 0;
    return <>No usable APIs seen.{isBuiltOnServer && ' The site may build its pages on the server; use Grow instead.'}</>;
  }
  return (
    <>
      Recording finished:{' '}
      {added > 0 && onShowSuggestions ? (
        <button
          type="button"
          onClick={onShowSuggestions}
          className="rounded text-[#2458B3] underline focus:outline-none focus-visible:ring-2 focus-visible:ring-[#386BE5]/60"
        >
          {added} new
        </button>
      ) : (
        `${added} new`
      )}
      {alreadyKnown > 0 && `, ${alreadyKnown} already known`}
      {notKept > 0 && `, ${notKept} not kept because the list is full`}
    </>
  );
};

export const RecordingPanel: React.FC<RecordingPanelProps> = ({ site, onSuggestions, onShowSuggestions, onToast }) => {
  const { slug } = site;
  const [recording, setRecording] = useState<RecordingStatus | null>(null);
  const [hosts, setHosts] = useState<string[]>([]);
  const [hasLogin, setHasLogin] = useState(false);
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string | null>(null);
  const state = recording?.state;
  const isRecording = state === 'recording';
  const isChanging = isRecording || recording?.askAboutLogin === true;
  const recordRef = useRef<HTMLButtonElement>(null);
  const stopRef = useRef<HTMLButtonElement>(null);
  const resultRef = useRef<HTMLParagraphElement>(null);
  const shouldMoveFocus = useRef(false);

  useEffect(() => {
    if (busy || !shouldMoveFocus.current) return;
    shouldMoveFocus.current = false;
    (stopRef.current ?? resultRef.current ?? recordRef.current)?.focus();
  }, [busy]);

  const show = ({ recording: latest, suggestions }: RecordingAnswer) => {
    setRecording(latest);
    onSuggestions(suggestions);
  };

  useEffect(() => {
    let isCurrent = true;
    const refresh = async () => {
      const latest = await client.getRecording(slug);
      if (isCurrent) show(latest);
    };
    const refreshQuietly = () => void refresh().catch(() => undefined);
    refreshQuietly();
    const timer = isChanging ? setInterval(refreshQuietly, REFRESH_MS) : undefined;
    return () => {
      isCurrent = false;
      clearInterval(timer);
    };
  }, [slug, isChanging]);

  useEffect(() => {
    if (!state) return;
    void client
      .getSiteSession(slug)
      .then(({ hasSession }) => setHasLogin(hasSession))
      .catch(() => undefined);
  }, [slug, state]);

  const run = async (label: string, task: () => Promise<void>) => {
    if (busy) return;
    setBusy(label);
    setError(null);
    try {
      await task();
      shouldMoveFocus.current = true;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unexpected error');
    } finally {
      setBusy(undefined);
    }
  };

  const start = (chosen: string[]) =>
    void run(OPENING, async () => {
      show(await client.startRecording(slug, chosen));
      setHosts(chosen);
    });

  const stop = () =>
    void run('Stopping…', async () => show(await client.stopRecording(slug)));

  const dismiss = () => void run('Dismissing…', async () => show(await client.dismissRecording(slug)));

  const answerLogin = (save: boolean) =>
    void run('Saving…', async () => {
      show(await client.answerRecordingLogin(slug, save));
      if (save) onToast('success', 'Login saved', site.name);
    });

  return (
    <>
      {!isRecording && (
        <ActionButton
          buttonRef={recordRef}
          label={busy === OPENING ? busy : 'Record'}
          busy={busy}
          onClick={() => start([])}
        />
      )}
      {(recording || error) && (
        <section aria-label="Recording" className="order-last min-w-0 basis-full space-y-2">
          {error && <ErrorBanner title="Recording" message={error} onDismiss={() => setError(null)} />}
          {recording && (
            <div className="space-y-2 rounded border border-[#CAD0D9] bg-[#FAFAFB] px-4 py-3 text-xs leading-relaxed text-[#505967] [overflow-wrap:anywhere]">
              <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                {isRecording ? (
                  <>
                    <p className="min-w-0 font-medium text-[#1C1D1F]">{progressText(recording)}</p>
                    <ActionButton buttonRef={stopRef} label={busy ?? 'Stop'} busy={busy} onClick={stop} />
                  </>
                ) : (
                  <>
                    <p
                      ref={resultRef}
                      role="status"
                      tabIndex={-1}
                      className="min-w-0 rounded font-medium text-[#1C1D1F] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#386BE5]/60"
                    >
                      <ResultText recording={recording} onShowSuggestions={onShowSuggestions} />
                    </p>
                    <ActionButton label="Dismiss" busy={busy} onClick={dismiss} />
                  </>
                )}
              </div>
              {isRecording && <p>Use the site in the window that opened. Nothing you do there is repeated.</p>}
              {isRecording && hasLogin && <p>The window opens signed in with the saved login.</p>}
              {recording.askAboutLogin && (
                <div className="flex flex-wrap items-center gap-2">
                  <p className="mr-auto min-w-0">
                    <span>Save this window's login for {new URL(site.url).hostname}?</span>{' '}
                    {hasLogin && <span>It replaces the one saved now.</span>}
                  </p>
                  <div className="flex gap-2">
                    <ActionButton label="Save login" busy={busy} onClick={() => answerLogin(true)} />
                    <ActionButton label="Discard" busy={busy} onClick={() => answerLogin(false)} />
                  </div>
                </div>
              )}
              {!isRecording && recording.unused.length > 0 && (
                <details>
                  <summary className="cursor-pointer rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-[#386BE5]/60">
                    Not used ({recording.unused.length})
                  </summary>
                  <ul className="mt-1 space-y-1">
                    {recording.unused.map(({ method, path, reason }) => (
                      <li key={`${method} ${path} ${reason}`} className="flex flex-wrap gap-x-3">
                        <span className="min-w-0 font-mono text-[#1C1D1F]">
                          {method} {path}
                        </span>
                        <span>{reason}</span>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
              {!isRecording && recording.otherHosts.length > 0 && (
                <div>
                  Other hosts
                  <ul className="mt-1 space-y-1">
                    {recording.otherHosts.map(({ host, calls }) => (
                      <li key={host} className="flex flex-wrap items-center justify-between gap-2">
                        <span className="min-w-0 font-mono text-[#1C1D1F]">
                          {host} ({calls})
                        </span>
                        <ActionButton
                          label="Record again with this host"
                          busy={busy}
                          onClick={() => start([...hosts, host].slice(-MAX_HOSTS))}
                        />
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </section>
      )}
    </>
  );
};
