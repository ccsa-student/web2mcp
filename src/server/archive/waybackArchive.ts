import { assertSafeUrl, fetchPage, UnsafeUrlError, type FetchResult } from '../discovery/fetcher.js';

export interface ArchiveOptions {
  baseUrl?: string;
}

export interface ArchivedCopy {
  date: string;
  address: string;
  pageUrl: string;
  html: string;
}

export function isCalendarDate(text: string): boolean {
  const day = new Date(`${text}T00:00:00Z`);
  return /^\d{4}-\d{2}-\d{2}$/.test(text) && !Number.isNaN(day.getTime()) && day.toISOString().startsWith(text);
}

async function askArchive(address: string, hosts: string[], isCustom: boolean): Promise<FetchResult> {
  const { host } = new URL(address);
  const unreachable = (why: string) => new Error(`The archive at ${host} could not be reached (${why}). Try again later.`);
  let answer: FetchResult;
  try {
    answer = await fetchPage(address, {
      allowLocalhost: isCustom,
      maxRetries: 0,
      timeoutMs: 30000,
      checkUrl: (next) => {
        if (!hosts.includes(new URL(next).host)) {
          throw new UnsafeUrlError('The archive tried to send this request to another site, so it was not followed.');
        }
      },
    });
  } catch (err) {
    if (err instanceof UnsafeUrlError) throw err;
    throw unreachable(err instanceof Error ? err.message : String(err));
  }
  if (!answer.ok && answer.statusCode < 400) throw unreachable(answer.error ?? 'no answer');
  if (answer.statusCode === 429) {
    throw new Error('The archive says there were too many requests. Wait a few minutes and try again.');
  }
  if (answer.statusCode >= 500) {
    throw new Error(`The archive at ${host} answered HTTP ${answer.statusCode}. Try again later.`);
  }
  return answer;
}

export async function readArchivedCopy(
  url: string,
  date: string,
  { baseUrl }: ArchiveOptions = {},
): Promise<ArchivedCopy> {
  const target = new URL(url);
  target.username = '';
  target.password = '';
  target.hash = '';
  try {
    assertSafeUrl(target.href);
  } catch {
    throw new UnsafeUrlError(`The archive holds only public web pages, so it cannot have a copy of ${target.href}.`);
  }
  const base = baseUrl?.replace(/\/+$/, '');
  const lookup = base ?? 'https://archive.org';
  const copies = base ?? 'https://web.archive.org';
  const hosts = [new URL(lookup).host, new URL(copies).host];
  const ask = (address: string) => askArchive(address, hosts, Boolean(base));

  const query = new URLSearchParams({ url: target.href, timestamp: date.replaceAll('-', '') });
  const found = await ask(`${lookup}/wayback/available?${query}`);
  if (!found.ok) throw new Error(`The archive answered HTTP ${found.statusCode} when asked for a copy.`);
  let closest: { available?: boolean; timestamp?: string } | undefined;
  try {
    closest = (JSON.parse(found.html) as { archived_snapshots?: { closest?: typeof closest } }).archived_snapshots?.closest;
  } catch {
    throw new Error("The archive's answer could not be read. Try again later.");
  }
  const stamp = String(closest?.timestamp ?? '');
  if (!closest?.available || !/^\d{14}$/.test(stamp)) {
    throw new Error(`The archive has no copy of ${target.href}.`);
  }

  const page = await ask(`${copies}/web/${stamp}id_/${target.href}`);
  const [, readStamp = stamp, readUrl = target.href] = /\/web\/(\d{14})[a-z_]*\/(https?:\/\/.+)$/.exec(page.url) ?? [];
  const copyDate = `${readStamp.slice(0, 4)}-${readStamp.slice(4, 6)}-${readStamp.slice(6, 8)}`;
  if (!page.ok) {
    throw new Error(`The archive has no readable copy of ${target.href}: the one of ${copyDate} answers HTTP ${page.statusCode}.`);
  }
  return { date: copyDate, address: page.url, pageUrl: readUrl, html: page.html };
}
