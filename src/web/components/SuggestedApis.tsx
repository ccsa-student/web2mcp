import React, { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { APIS_PER_SOURCE, findApiTool, isSameAddress, suggestedApis } from '../../shared/capturedApis';
import { isDisallowed } from '../../shared/robots';
import type { ApiSource, CapturedApiEndpoint, SiteBlueprint, ToolParam } from '../../shared/types';
import { api as client, ApiError } from '../api/client';
import { ActionButton } from './BranchDetails';
import { ErrorBanner, type ToastMessage } from './ui';

const FIRST = 10;

const SOURCE_LABELS: Record<ApiSource, string> = {
  published: 'Published',
  recorded: 'Recorded',
  script: 'Found in scripts',
};

interface SuggestedApisProps {
  site: SiteBlueprint;
  sectionRef: React.RefObject<HTMLElement>;
  recorded: CapturedApiEndpoint[];
  onRecordedChange: (recorded: CapturedApiEndpoint[]) => void;
  onSiteUpdated: (site: SiteBlueprint) => void;
  onToast: (tone: ToastMessage['tone'], title: string, desc?: string) => void;
  onOpenTool: (toolName: string) => void;
}

function typedValue(type: ToolParam['type'], value: string): string | number | boolean {
  if (value === '' || type === 'string') return value;
  return type === 'number' ? Number(value) : value === 'true';
}

const ParamInput: React.FC<{ param: ToolParam; value: string; onChange: (value: string) => void }> = ({
  param,
  value,
  onChange,
}) => {
  const field = {
    value,
    onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => onChange(event.target.value),
    className:
      'w-32 rounded border border-[#CAD0D9] bg-[#FFFFFF] px-2 py-1 font-mono text-xs text-[#1C1D1F] focus:border-[#386BE5] focus:outline-none focus:ring-2 focus:ring-[#386BE5]/20',
  };
  return (
    <label title={param.description} className="flex items-center gap-2 font-mono text-[11px] text-[#505967]">
      {param.name}
      {param.type === 'boolean' ? (
        <select {...field}>
          <option value="" />
          <option value="true">true</option>
          <option value="false">false</option>
        </select>
      ) : (
        <input {...field} type={param.type === 'number' ? 'number' : 'text'} step="any" />
      )}
    </label>
  );
};

const QueryText: React.FC<{ body: string }> = ({ body }) => {
  const { query, variables = {} } = JSON.parse(body) as { query: string; variables?: object };
  return (
    <details>
      <summary className="cursor-pointer rounded text-[#505967] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#386BE5]/60">
        Show query
      </summary>
      <pre className="mt-1 max-h-60 overflow-auto whitespace-pre-wrap font-mono text-[#1C1D1F] [overflow-wrap:anywhere]">
        {query}
        {Object.keys(variables).length > 0 && `\n\nVariables: ${JSON.stringify(variables)}`}
      </pre>
    </details>
  );
};

const FieldNames: React.FC<{ api: CapturedApiEndpoint }> = ({
  api: { source, sampleKeys, itemsJsonPath, pagePaths = [] },
}) => {
  const place = itemsJsonPath && itemsJsonPath !== '$' ? `, found in ${itemsJsonPath}` : '';
  const reason = source === 'script' ? 'a script does not show the answer' : 'the recorded answer had none';
  if (!sampleKeys) return <p>Fields are chosen when you add it, because {reason}{place}</p>;
  return (
    <details>
      <summary className="cursor-pointer rounded text-[#505967] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#386BE5]/60">
        Fields ({sampleKeys.length}){place}
      </summary>
      <p className="mt-1 font-mono text-[#1C1D1F]">{sampleKeys.join(', ')}</p>
      {pagePaths.length > 0 && <p>Next page from {pagePaths.join(', ')}</p>}
    </details>
  );
};

const ApiRow: React.FC<SuggestedApisProps & { api: CapturedApiEndpoint; source: ApiSource; onRemoved: () => void }> = ({
  site,
  api,
  source,
  onRemoved,
  onRecordedChange,
  onSiteUpdated,
  onToast,
  onOpenTool,
}) => {
  const { params = [], leftOut = [] } = api;
  const required = params.filter((param) => param.required);
  const rowRef = useRef<HTMLLIElement>(null);
  const addedHere = useRef(false);
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(required.map(({ name, defaultValue = '' }) => [name, String(defaultValue)])),
  );
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<{ title: string; message: string } | null>(null);
  const { origin, host } = new URL(api.url);
  const isOwnHost = origin === site.origin;
  const tool = findApiTool(site, api);

  useEffect(() => {
    if (!tool || !addedHere.current) return;
    addedHere.current = false;
    rowRef.current?.focus();
  }, [tool]);

  const run = async (label: string, failureTitle: string, task: () => Promise<void>) => {
    if (busy) return;
    setBusy(label);
    setError(null);
    try {
      await task();
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unexpected error';
      const isGone = source === 'recorded' && err instanceof ApiError && err.status === 404;
      const left = isGone ? await client.getRecording(site.slug).catch(() => undefined) : undefined;
      if (left) {
        onToast('error', failureTitle, message);
        onRemoved();
        onRecordedChange(left.suggestions);
      } else setError({ title: failureTitle, message });
    } finally {
      setBusy(undefined);
    }
  };

  const add = () =>
    void run('Testing…', 'Not added', async () => {
      const updated = await client.promoteCapturedApi(site.slug, {
        apiUrl: api.url,
        method: api.method,
        operation: api.graphqlOperationName,
        params: Object.fromEntries(required.map(({ name, type }) => [name, typedValue(type, values[name])])),
      });
      addedHere.current = true;
      onSiteUpdated(updated);
      onToast('success', `Added ${findApiTool(updated, api)?.name ?? 'the tool'}`, api.url);
    });

  const dismiss = () =>
    void run('Dismissing…', 'Not dismissed', async () => {
      const updated = await client.setApiDismissed(site.slug, api, true);
      onRemoved();
      onSiteUpdated(updated);
    });

  const remove = () =>
    void run('Removing…', 'Not removed', async () => {
      const left = await client.removeSuggestion(site.slug, api);
      onRemoved();
      onSiteUpdated(left.site);
      onRecordedChange(left.suggestions);
    });

  return (
    <li
      ref={rowRef}
      tabIndex={-1}
      data-api={`${api.method} ${api.url}`}
      className="min-w-0 space-y-2 rounded py-3 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#386BE5]/60"
    >
      <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
        <div className="min-w-0 flex-1 text-[11.5px] leading-relaxed text-[#707781] [overflow-wrap:anywhere]">
          <p className="font-mono text-[12.5px] text-[#1C1D1F]">
            {api.method} {api.url.slice(origin.length)}
            {api.graphqlOperationName && ` · ${api.graphqlOperationName}`}
          </p>
          <p>
            <span className="mr-2 rounded border border-[#CAD0D9] px-1.5 py-0.5 text-[10px] text-[#505967]">
              {SOURCE_LABELS[source]}
            </span>
            {api.description}
          </p>
          {!isOwnHost && <p>on {host}</p>}
          {isOwnHost && isDisallowed(site.published?.rules, api.url) && (
            <p className="text-[#92400E]">The site asks robots not to use this address</p>
          )}
          {leftOut.length > 0 && (
            <p>Also sent {leftOut.join(', ')} (not saved). If adding fails, set it under Headers.</p>
          )}
          {tool && <p className="font-mono text-[#15803D]">{tool.name}</p>}
          {params.length > 0 && (
            <details>
              <summary className="cursor-pointer rounded text-[#505967] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#386BE5]/60">
                Parameters ({params.length})
              </summary>
              <dl className="mt-1 space-y-1">
                {params.map((param) => (
                  <div key={param.name}>
                    <dt className="inline font-mono text-[#1C1D1F]">{param.name}</dt>{' '}
                    <dd className="inline">{param.description}</dd>
                  </div>
                ))}
              </dl>
            </details>
          )}
          {source !== 'published' && <FieldNames api={api} />}
          {api.methodGuessed && <p>The script does not show clearly how this is called. It will be tried as a read (GET).</p>}
          {source === 'recorded' && !tool && <p>Kept until unlatch restarts</p>}
          {api.requestBody && <QueryText body={api.requestBody} />}
        </div>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            add();
          }}
          className="flex min-w-0 flex-wrap items-center gap-3 sm:max-w-[50%] sm:justify-end"
        >
          {tool ? (
            <ActionButton label="Open" onClick={() => onOpenTool(tool.name)} />
          ) : (
            <>
              {(source === 'recorded' || (source === 'script' && required.length > 0)) && (
                <p className="basis-full text-[11.5px] leading-relaxed text-[#505967] sm:text-right">
                  After adding, agents can see this address{required.length > 0 && ' and the value you enter'}
                </p>
              )}
              {required.map((param) => (
                <ParamInput
                  key={param.name}
                  param={param}
                  value={values[param.name]}
                  onChange={(value) => setValues((current) => ({ ...current, [param.name]: value }))}
                />
              ))}
              <ActionButton type="submit" label={busy ?? 'Add as tool'} busy={busy} />
              {source !== 'recorded' && <ActionButton label="Dismiss" busy={busy} onClick={dismiss} />}
            </>
          )}
          {source === 'recorded' && (
            <button
              type="button"
              aria-label="Remove this suggestion"
              aria-disabled={busy !== undefined}
              onClick={remove}
              className="rounded p-1 text-[#707781] transition hover:bg-[#FFF1F2] hover:text-[#9F1239] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#386BE5]/60 aria-disabled:opacity-60"
            >
              <X aria-hidden="true" className="h-4 w-4" />
            </button>
          )}
        </form>
      </div>
      {error && <ErrorBanner {...error} onDismiss={() => setError(null)} />}
    </li>
  );
};

const DismissedApis: React.FC<SuggestedApisProps & { apis: CapturedApiEndpoint[] }> = ({
  site,
  apis,
  sectionRef,
  onSiteUpdated,
  onToast,
}) => {
  const [busy, setBusy] = useState<string>();
  const restore = async (api: CapturedApiEndpoint) => {
    if (busy) return;
    setBusy(api.url);
    try {
      onSiteUpdated(await client.setApiDismissed(site.slug, api, false));
      sectionRef.current?.focus();
    } catch (err) {
      onToast('error', 'Not restored', err instanceof Error ? err.message : 'Unexpected error');
    } finally {
      setBusy(undefined);
    }
  };
  return (
    <details className="border-t border-[#E4E7EC] pt-3 text-[11.5px] text-[#707781]">
      <summary className="cursor-pointer rounded text-[#505967] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#386BE5]/60">
        Dismissed ({apis.length})
      </summary>
      <ul className="mt-2 space-y-2">
        {apis.map((api) => (
          <li key={`${api.source} ${api.method} ${api.url}`} className="flex min-w-0 items-center justify-between gap-4">
            <span className="min-w-0 font-mono [overflow-wrap:anywhere]">
              {api.method} {api.url.replace(site.origin, '')}
            </span>
            <ActionButton
              label={busy === api.url ? 'Restoring…' : 'Restore'}
              busy={busy}
              onClick={() => void restore(api)}
            />
          </li>
        ))}
      </ul>
    </details>
  );
};

function unusedText(unused: number, isCut = false): string {
  if (isCut) {
    const are = unused === 1 ? 'is' : 'are';
    return `${unused} more ${are} not shown: we keep ${APIS_PER_SOURCE}, and skip those that change data or need something we cannot send`;
  }
  return unused === 1
    ? '1 more is not used: it changes data or needs something we cannot send'
    : `${unused} more are not used: they change data or need something we cannot send`;
}

export const SuggestedApis: React.FC<SuggestedApisProps> = (props) => {
  const { site, recorded, sectionRef } = props;
  const [showAll, setShowAll] = useState(false);
  const isRecorded = (api: CapturedApiEndpoint) => recorded.some((other) => isSameAddress(api, other));
  const stored = suggestedApis(site).filter((api) => api.source !== 'script' || !isRecorded(api));
  const apis = [...stored, ...recorded];
  const dismissed = (site.capturedApis ?? []).filter((api) => api.dismissed);
  const unused = (site.published?.unusedApis ?? 0) + (site.scripts?.unusedApis ?? 0);
  const listRef = useRef<HTMLUListElement>(null);
  const [removed, setRemoved] = useState<{ siteId: string; at: number }>();

  useEffect(() => {
    if (showAll) (listRef.current?.children[FIRST] as HTMLElement | undefined)?.focus();
  }, [showAll]);

  useEffect(() => {
    if (!removed) return;
    const rows = listRef.current?.children ?? [];
    const next = (rows[removed.at] ?? rows[rows.length - 1]) as HTMLElement | undefined;
    (next ?? sectionRef.current)?.focus();
  }, [removed]);

  if (apis.length === 0 && dismissed.length === 0 && removed?.siteId !== site.id) return null;

  return (
    <section
      ref={sectionRef}
      tabIndex={-1}
      aria-label="Suggested APIs"
      className="min-w-0 scroll-mt-20 border-t border-[#E4E7EC] pt-4 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#386BE5]/60"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 className="text-sm font-medium text-[#1C1D1F]">Suggested APIs ({apis.length})</h2>
        {unused > 0 && (
          <p className="text-[11px] leading-relaxed text-[#707781]">
            {unusedText(unused, site.published?.apisCut || site.scripts?.apisCut)}
          </p>
        )}
      </div>
      {apis.length === 0 && <p className="mt-1 text-xs leading-relaxed text-[#505967]">Nothing left to add</p>}
      <ul ref={listRef} className="divide-y divide-[#E4E7EC]">
        {(showAll ? apis : apis.slice(0, FIRST)).map((api, at) => (
          <ApiRow
            key={`${site.id} ${api.method} ${api.url} ${api.graphqlOperationName ?? ''}`}
            {...props}
            api={api}
            source={api.source!}
            onRemoved={() => setRemoved({ siteId: site.id, at })}
          />
        ))}
      </ul>
      {!showAll && apis.length > FIRST && <ActionButton label="Show all" onClick={() => setShowAll(true)} />}
      {dismissed.length > 0 && <DismissedApis {...props} apis={dismissed} />}
    </section>
  );
};
