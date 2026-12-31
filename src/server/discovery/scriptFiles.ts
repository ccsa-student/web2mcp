import { setImmediate as nextTurn } from 'node:timers/promises';
import { fetchPage, UnsafeUrlError, type FetchOptions } from './fetcher.js';
import { isRecordedHost } from './recordedCall.js';
import { readScript, type ScriptFindings } from './scriptApis.js';

const LIMITS = {
  tagsPerPage: 500,
  tagLength: 1_000,
  files: 40,
  fileMs: 10_000,
  fileBytes: 5_000_000,
  totalBytes: 20_000_000,
  otherHosts: 10,
};
const JAVASCRIPT = /^$|^module$|javascript|ecmascript/i;

export interface ScriptPage {
  url: string;
  html: string;
}

export interface ScriptFilesFound {
  findings: ScriptFindings[];
  files: number;
  skippedFiles: number;
  otherHosts: { host: string; files: number }[];
}

type ReadOptions = Pick<FetchOptions, 'allowLocalhost' | 'fetchImpl' | 'lookupImpl'> & {
  siteUrl: string;
  hosts: string[];
  signedIn: boolean;
  deadline: number;
};

function attributeOf(tag: string, name: string): string {
  const [, value = ''] = new RegExp(`\\s${name}\\s*=\\s*("[^"]*"|'[^']*'|[^\\s"'>]+)`, 'i').exec(tag) ?? [];
  return value.replace(/^["']|["']$/g, '').replaceAll('&amp;', '&');
}

function scriptsOf({ url, html }: ScriptPage): { files: string[]; inline: string[] } {
  const files: string[] = [];
  const inline: string[] = [];
  const opening = /<!--|<(script|link|base)(?=[\s/>])/gi;
  const closing = /<\/script/gi;
  let base = url;
  for (let count = 0; count < LIMITS.tagsPerPage; count++) {
    const found = opening.exec(html);
    const end = found && html.indexOf(found[1] ? '>' : '-->', opening.lastIndex);
    if (!found || !end || end < 0) break;
    opening.lastIndex = end + 1;
    if (!found[1]) continue;
    const name = found[1].toLowerCase();
    const tag = html.slice(found.index, Math.min(end, found.index + LIMITS.tagLength));
    const address = attributeOf(tag, name === 'script' ? 'src' : 'href');
    if (name === 'base') {
      if (URL.canParse(address, url)) base = new URL(address, url).href;
      continue;
    }
    if (name === 'link') {
      const rel = attributeOf(tag, 'rel');
      const isScript = /\bmodulepreload\b/i.test(rel) || (/\bpreload\b/i.test(rel) && /^script$/i.test(attributeOf(tag, 'as')));
      if (isScript && address) files.push(address);
      continue;
    }
    closing.lastIndex = end;
    const stop = closing.exec(html)?.index ?? html.length;
    opening.lastIndex = stop;
    if (!JAVASCRIPT.test(attributeOf(tag, 'type'))) continue;
    if (address) files.push(address);
    else if (stop - end - 1 <= LIMITS.fileBytes) inline.push(html.slice(end + 1, stop));
  }
  return { files: files.flatMap((file) => addressOf(file, base) ?? []), inline };
}

function addressOf(file: string, base: string): string | undefined {
  if (!URL.canParse(file, base)) return undefined;
  const url = new URL(file, base);
  url.hash = '';
  return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url.href : undefined;
}

export async function readSiteScripts(
  pages: ScriptPage[],
  { siteUrl, hosts, signedIn, deadline, ...options }: ReadOptions,
): Promise<ScriptFilesFound> {
  const findings: ScriptFindings[] = [];
  const scripts = pages.map(scriptsOf);
  const named = new Set(scripts.flatMap(({ files }) => files));
  const namedHosts = new Set([...named].map((url) => new URL(url).host));
  const approved = hosts.filter((host) => namedHosts.has(host));
  const isAllowed = (url: string) => isRecordedHost(url, siteUrl, approved);
  const checkUrl = (url: string) => {
    if (!isAllowed(url)) throw new UnsafeUrlError(`"${url}" is on a host that was not approved`);
  };
  const otherHosts = new Map<string, number>();
  for (const url of named) {
    if (!isAllowed(url)) otherHosts.set(new URL(url).host, (otherHosts.get(new URL(url).host) ?? 0) + 1);
  }

  let bytes = 0;
  const read = async (source: string): Promise<ScriptFindings> => {
    bytes += source.length;
    const found = readScript(source);
    findings.push(found);
    await nextTurn();
    return found;
  };
  const download = async (url: string): Promise<string | undefined> => {
    try {
      const { ok, contentType, html } = await fetchPage(url, {
        ...options,
        maxRetries: 0,
        maxResponseBytes: Math.min(LIMITS.fileBytes, LIMITS.totalBytes - bytes),
        timeoutMs: Math.min(LIMITS.fileMs, deadline - Date.now()),
        checkUrl,
      });
      return ok && !/html/i.test(contentType) && !/^\s*</.test(html) ? html : undefined;
    } catch {
      return undefined;
    }
  };
  const isOver = () => bytes >= LIMITS.totalBytes || Date.now() >= deadline;

  for (const source of new Set(scripts.flatMap(({ inline }) => inline))) {
    if (isOver()) break;
    const found = await read(source);
    if (signedIn) found.calls = found.calls.filter(({ bare }) => !bare);
  }
  const files = new Set([...named].filter(isAllowed));
  let requested = 0;
  let readFiles = 0;
  for (const url of files) {
    if (requested >= LIMITS.files || isOver()) break;
    requested += 1;
    const source = await download(url);
    if (source === undefined) continue;
    readFiles += 1;
    const { imports } = await read(source);
    for (const file of imports) {
      const address = addressOf(file, url);
      if (address && isAllowed(address)) files.add(address);
    }
  }
  return {
    findings,
    files: readFiles,
    skippedFiles: files.size - readFiles,
    otherHosts: [...otherHosts]
      .map(([host, count]) => ({ host, files: count }))
      .sort((a, b) => b.files - a.files)
      .slice(0, LIMITS.otherHosts),
  };
}
