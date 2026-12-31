import { setTimeout as sleep } from 'node:timers/promises';
import type { CapturedApiEndpoint, RecordingStatus, SiteBlueprint } from '../../shared/types.js';
import { GrowthError } from '../growth/siteGrower.js';
import { resolveSessionContext } from '../healing/authGuard.js';
import { toolResponseCache } from '../healing/responseCache.js';
import { mayRequest, NoProxyError, proxyForPage, windowProxy } from '../proxy/proxyPool.js';
import type { Proxy } from '../proxy/proxyList.js';
import type { BlueprintStore } from '../store/blueprintStore.js';
import { cookieMatchesDomain, type PlaywrightStorageState, type SessionVault } from '../store/sessionVault.js';
import { addSuggestions, coversApi, groupApiCalls, listAddresses } from './apiPatterns.js';
import { resolveSafeUrl } from './fetcher.js';
import {
  callKey,
  isLoginAddress,
  isRecordedHost,
  judgeCall,
  operationOf,
  summarizeText,
  toSuggestion,
  type RecordedCall,
  type SeenCall,
} from './recordedCall.js';
import { openVisibleBrowser, windowProblem, type VisibleBrowser, type VisibleRequest } from './visibleBrowser.js';

const MINUTE_MS = 60_000;
const OPEN_ANSWERS_MS = 2_000;
const BROWSER_MS = 5_000;
const LIMITS = {
  calls: 2_000,
  answers: 500,
  atOnce: 20,
  answerBytes: 2_000_000,
  bodyBytes: 16_385,
  address: 2_000,
  path: 200,
  unused: 50,
  otherHosts: 10,
  checkedHosts: 1_000,
  loginLength: 5_000_000,
  message: 300,
};

type EndedBy = NonNullable<RecordingStatus['endedBy']>;

export interface SessionRecorderOptions {
  store: BlueprintStore;
  sessionVault?: SessionVault;
  allowLocalhost?: boolean;
  openBrowser?: typeof openVisibleBrowser;
  maxMs?: number;
  loginWaitMs?: number;
}

export interface SessionRecorder {
  start(slug: string, hosts?: string[]): Promise<RecordingStatus>;
  status(slug: string): RecordingStatus | undefined;
  stop(slug: string): Promise<RecordingStatus>;
  answerLogin(slug: string, save: boolean): Promise<RecordingStatus>;
  dismiss(slug: string): void;
  suggestions(slug: string): CapturedApiEndpoint[];
  removeSuggestion(slug: string, api: CapturedApiEndpoint): void;
  forget(slug: string): Promise<void>;
  close(): Promise<void>;
}

interface Recording {
  slug: string;
  siteId: string;
  status(): RecordingStatus;
  finish(endedBy: EndedBy): Promise<void>;
  takeLogin(): PlaywrightStorageState | undefined;
}

interface Answer {
  seen: number;
  call?: RecordedCall;
}

function within<T>(job: Promise<T>, ms: number): Promise<T | undefined> {
  return Promise.race([job, sleep(ms, undefined, { ref: false })]);
}

export function createSessionRecorder(options: SessionRecorderOptions): SessionRecorder {
  const { store, sessionVault, openBrowser = openVisibleBrowser } = options;
  const { maxMs = 30 * MINUTE_MS, loginWaitMs = 10 * MINUTE_MS } = options;
  let opening: { slug: string; work: Promise<RecordingStatus> } | undefined;
  let recording: Recording | undefined;
  let isClosed = false;
  let browserExit = Promise.resolve<unknown>(undefined);
  let suggestions: { slug: string; siteId: string; apis: CapturedApiEndpoint[] }[] = [];

  const suggestionsOf = (slug: string) =>
    suggestions.find((kept) => [kept.slug, kept.siteId].includes(slug))?.apis ?? [];

  const setSuggestions = ({ id: siteId, slug }: Pick<SiteBlueprint, 'id' | 'slug'>, apis: CapturedApiEndpoint[]) => {
    suggestions = [...suggestions.filter((kept) => kept.siteId !== siteId), { slug, siteId, apis }];
  };

  async function record(
    site: SiteBlueprint,
    hosts: string[],
    window: VisibleBrowser,
    allowLocalhost: boolean | undefined,
    proxy: Proxy | undefined,
  ): Promise<Recording> {
    const { context, browser, page } = window;
    const startedAt = Date.now();
    const answers = new Map<string, Answer>();
    const unused = new Map<string, RecordingStatus['unused'][number]>();
    const otherHosts = new Map<string, number>();
    const safeHosts = new Map<string, Promise<{ isLoopback: boolean } | undefined>>();
    const unread = new Map<string, SeenCall>();
    const reads: Promise<void>[] = [];
    const waiting: (() => void)[] = [];
    let reading = 0;
    let calls = 0;
    let hasSignedIn = false;
    let firstCookies: Set<string> | undefined;
    let login: PlaywrightStorageState | undefined;
    let ending: Promise<void> | undefined;
    let result: Partial<RecordingStatus> = {};

    const patterns = (latest = site) =>
      groupApiCalls(
        [...answers.values()].flatMap(({ call, seen }) => (call ? { ...call, seen } : [])),
        listAddresses(latest, suggestionsOf(site.id)),
      );

    const addUnused = ({ method, url }: Pick<SeenCall, 'method' | 'url'>, reason: string) => {
      const [{ url: pattern }] = groupApiCalls([{ method, url: url.slice(0, LIMITS.address) }]);
      const address = pattern.slice(new URL(url).origin.length, new URL(url).origin.length + LIMITS.path);
      const key = `${method} ${address} ${reason}`;
      if (unused.size < LIMITS.unused) unused.set(key, { method, path: address, reason });
    };

    const read = async (call: SeenCall, request: VisibleRequest) => {
      const key = callKey(call);
      const response = answers.has(key) ? undefined : await request.response();
      const known = answers.get(key);
      if (known) known.seen += 1;
      if (known || !response) return;
      const answered = { ...call, status: response.status(), contentType: response.headers()['content-type'] ?? '' };
      if (judgeCall(answered, site.url, hosts).kind !== 'api') return;
      if (answers.size >= LIMITS.answers) return addUnused(call, `more than ${LIMITS.answers} different calls`);
      const answer: Answer = { seen: 1 };
      answers.set(key, answer);
      try {
        const { responseBodySize } = await request.sizes();
        const body = responseBodySize > LIMITS.answerBytes ? undefined : await response.body();
        const summary =
          !body || body.length > LIMITS.answerBytes
            ? { unused: 'answer too large' }
            : summarizeText(answered, body.toString());
        if ('unused' in summary) addUnused(call, summary.unused);
        else answer.call = summary;
      } catch (err) {
        answers.delete(key);
        throw err;
      }
    };

    const readSoon = async (call: SeenCall, request: VisibleRequest) => {
      const key = callKey(call);
      if (!answers.has(key)) unread.set(key, call);
      if (reading < LIMITS.atOnce) reading += 1;
      else await new Promise<void>((resolve) => waiting.push(resolve));
      try {
        await read(call, request);
        unread.delete(key);
      } catch {
        void 0;
      }
      const next = waiting.shift();
      if (next) next();
      else reading -= 1;
    };

    const noticeLogin = async (request: VisibleRequest) => {
      if (hasSignedIn || request.resourceType() !== 'document') return;
      if (!isLoginAddress(request.url(), site.url, hosts)) return;
      const status = (await request.response())?.status() ?? 0;
      if (request.method() === 'POST' || (status >= 300 && status < 400)) hasSignedIn = true;
    };

    const watch = (request: VisibleRequest) => {
      void noticeLogin(request).catch(() => undefined);
      if (ending || calls >= LIMITS.calls || !/^(fetch|xhr)$/.test(request.resourceType())) return;
      const call: SeenCall = {
        method: request.method().toUpperCase(),
        url: request.url(),
        resourceType: request.resourceType(),
        status: 200,
        contentType: 'application/json',
        headers: request.headers(),
        body: request.postDataBuffer()?.subarray(0, LIMITS.bodyBytes).toString(),
      };
      const verdict = judgeCall(call, site.url, hosts);
      if (verdict.kind === 'ignored') return;
      if (verdict.kind === 'otherHost') {
        const { host } = verdict;
        const count = otherHosts.get(host) ?? 0;
        if (count > 0 || otherHosts.size < LIMITS.otherHosts) otherHosts.set(host, count + 1);
        return;
      }
      calls += 1;
      if (call.method === 'POST' && isLoginAddress(call.url, site.url, hosts)) hasSignedIn = true;
      if (verdict.kind === 'unused') addUnused(call, verdict.reason);
      if (verdict.kind === 'api') reads.push(readSoon(call, request));
    };

    const checkHost = (origin: string) => {
      const known = safeHosts.get(origin);
      if (known || safeHosts.size >= LIMITS.checkedHosts) return known;
      const check = resolveSafeUrl(origin, { allowLocalhost }).catch(() => undefined);
      safeHosts.set(origin, check);
      return check;
    };

    const isSafe = async (address: string) => {
      if (!URL.canParse(address)) return false;
      const url = new URL(address);
      const host = await checkHost(url.origin);
      return host !== undefined && mayRequest(proxy, { url, isLoopback: host.isLoopback }, false);
    };

    const readLogin = async () => {
      const state = await within(context.storageState(), BROWSER_MS);
      if (!state) return undefined;
      const { hostname } = new URL(site.url);
      const cookies = state.cookies.filter(({ domain }) => cookieMatchesDomain(domain, hostname));
      const origins = state.origins.filter(
        ({ origin }) => URL.canParse(origin) && isRecordedHost(origin, site.url, hosts),
      );
      const isNew = cookies.some(({ httpOnly, name }) => httpOnly && firstCookies && !firstCookies.has(name));
      if ((!hasSignedIn && !isNew) || cookies.length + origins.length === 0) return undefined;
      return { cookies, origins: JSON.stringify(origins).length > LIMITS.loginLength ? [] : origins };
    };

    const end = async (reason: EndedBy) => {
      let endedBy = reason;
      clearTimeout(timer);
      try {
        login = sessionVault && endedBy !== 'shutdown' ? await readLogin() : undefined;
      } catch {
        if (endedBy === 'window') endedBy = 'crash';
      }
      await within(Promise.all(reads), OPEN_ANSWERS_MS);
      const latest = await store.getSite(site.id).catch(() => undefined);
      const seen = patterns(latest).sort(
        (a, b) =>
          b.calls.reduce((sum, call) => sum + call.seen, 0) - a.calls.reduce((sum, call) => sum + call.seen, 0),
      );
      const found = seen.flatMap((pattern) => {
        const suggestion = toSuggestion(pattern);
        if (!('unused' in suggestion)) return suggestion;
        addUnused(pattern.calls[0], suggestion.unused);
        return [];
      });
      for (const call of unread.values()) {
        const isFound = found.some((api) => coversApi({ ...api, operation: api.graphqlOperationName }, { ...call, operation: operationOf(call) }));
        if (!isFound) addUnused(call, 'the page moved on before the answer could be read; stay on the page a moment and record again');
      }
      const outcome: Partial<RecordingStatus> = { state: 'finished', endedBy, apis: found.length };
      try {
        await within(context.close().catch(() => undefined), BROWSER_MS);
        browserExit = window.close();
        if (latest) {
          const { kept, ...counts } = addSuggestions(suggestionsOf(site.id), found, latest);
          setSuggestions(latest, kept);
          Object.assign(outcome, counts);
        } else login = undefined;
      } finally {
        result = outcome;
        if (login) setTimeout(() => (login = undefined), loginWaitMs).unref();
      }
    };
    const finish = (endedBy: EndedBy) => (ending ??= end(endedBy));
    const finishQuietly = (endedBy: EndedBy) => void finish(endedBy).catch(() => undefined);
    const timer = setTimeout(() => finishQuietly('time'), maxMs);
    timer.unref();

    const status = (): RecordingStatus => ({
      state: 'recording',
      startedAt: new Date(startedAt).toISOString(),
      endsAt: new Date(startedAt + maxMs).toISOString(),
      calls,
      apis: result.apis ?? patterns().length,
      added: 0,
      alreadyKnown: 0,
      notKept: 0,
      unused: [...unused.values()],
      otherHosts: [...otherHosts].map(([host, count]) => ({ host, calls: count })),
      askAboutLogin: login !== undefined && result.state === 'finished',
      ...result,
    });

    const endWithLastPage = (opened: typeof page) =>
      opened.on('close', () => {
        if (context.pages().length === 0) finishQuietly('window');
      });
    endWithLastPage(page);
    context.on('page', endWithLastPage);
    browser.on('disconnected', () => finishQuietly('crash'));
    context.on('requestfinished', watch);
    await context
      .route('**/*', async (route) => {
        const url = route.request().url();
        const isAllowed = /^(data|blob|about):/i.test(url) || (/^https?:/i.test(url) && (await isSafe(url)));
        await (isAllowed ? route.continue() : route.abort('blockedbyclient')).catch(() => undefined);
      })
      .then(() =>
        context.routeWebSocket(/^/, async (socket) => {
          if (await isSafe(socket.url().replace(/^ws/i, 'http'))) socket.connectToServer();
          else await sleep(1000, undefined, { ref: false }).then(() => socket.close());
        }),
      )
      .catch(() => finishQuietly('crash'));
    if (context.pages().length === 0) finishQuietly('window');
    void page
      .goto(site.url)
      .catch(() => undefined)
      .then(() => context.cookies())
      .then((cookies) => (firstCookies = new Set(cookies.map(({ name }) => name))))
      .catch(() => undefined);

    const takeLogin = () => {
      const taken = login;
      login = undefined;
      return taken;
    };
    return { slug: site.slug, siteId: site.id, status, finish, takeLogin };
  }

  async function open(slug: string, hosts: string[]): Promise<RecordingStatus> {
    const site = await store.getSite(slug);
    if (!site) throw new GrowthError(404, `Site "${slug}" not found.`);
    const problem = openBrowser === openVisibleBrowser ? windowProblem() : undefined;
    if (problem) throw new GrowthError(409, problem);
    const settings = await store.getSettings();
    const allowLocalhost = site.allowLocalhost ?? options.allowLocalhost ?? settings.allowLocalhost;
    const target = await resolveSafeUrl(site.url, { allowLocalhost });
    const { storageState } = await resolveSessionContext(sessionVault, site);
    let window: VisibleBrowser;
    const proxy = await proxyForPage({ ...target, hasLogin: true }).catch((err: unknown) => {
      throw err instanceof NoProxyError ? new GrowthError(409, err.message) : err;
    });
    try {
      window = await openBrowser({ storageState, proxy: proxy && windowProxy(proxy, target.isLoopback) });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new GrowthError(409, message.split('\n')[0].slice(0, LIMITS.message));
    }
    if (isClosed) {
      browserExit = window.close();
      throw new GrowthError(409, 'web2mcp is shutting down');
    }
    recording?.takeLogin();
    recording = await record(site, hosts, window, allowLocalhost, proxy);
    return recording.status();
  }

  const find = (slug: string) =>
    recording && [recording.slug, recording.siteId].includes(slug) ? recording : undefined;

  const require = (slug: string) => {
    const found = find(slug);
    if (!found) throw new GrowthError(404, `Nothing was recorded on "${slug}"`);
    return found;
  };

  return {
    async start(slug, hosts = []) {
      if (isClosed) throw new GrowthError(409, 'web2mcp is shutting down');
      const isBusy = recording?.status().state === 'recording';
      const busy = opening?.slug ?? (isBusy ? recording!.slug : undefined);
      if (busy) throw new GrowthError(409, `Already recording ${busy}. Stop that recording first.`);
      opening = { slug, work: open(slug, hosts) };
      try {
        return await opening.work;
      } finally {
        opening = undefined;
      }
    },
    status: (slug) => find(slug)?.status(),
    async stop(slug) {
      const found = require(slug);
      await found.finish('studio');
      return found.status();
    },
    async answerLogin(slug, shouldSave) {
      const found = require(slug);
      const login = found.status().askAboutLogin ? found.takeLogin() : undefined;
      if (!login) throw new GrowthError(409, 'There is no login to save. Record again to save one.');
      if (shouldSave) {
        await sessionVault!.saveSession(found.siteId, login);
        toolResponseCache.invalidateSite(found.siteId);
      }
      return found.status();
    },
    dismiss(slug) {
      const found = require(slug);
      if (found.status().state === 'recording') throw new GrowthError(409, 'Stop the recording first.');
      found.takeLogin();
      recording = undefined;
    },
    suggestions: suggestionsOf,
    removeSuggestion(slug, api) {
      suggestions = suggestions.map((kept) =>
        [kept.slug, kept.siteId].includes(slug) ? { ...kept, apis: kept.apis.filter((other) => other !== api) } : kept,
      );
    },
    async forget(slug) {
      await opening?.work.catch(() => undefined);
      const found = find(slug);
      await found?.finish('studio').catch(() => undefined);
      found?.takeLogin();
      if (recording === found) recording = undefined;
      suggestions = suggestions.filter((kept) => ![kept.slug, kept.siteId].includes(slug));
    },
    async close() {
      isClosed = true;
      await opening?.work.catch(() => undefined);
      await recording?.finish('shutdown').catch(() => undefined);
      recording?.takeLogin();
      await within(browserExit, BROWSER_MS);
    },
  };
}
