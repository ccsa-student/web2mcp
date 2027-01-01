import { chromium, type Browser } from 'playwright-core';
import { getHeadlessEnvironmentStatus, type HeadlessAdapter } from '../src/server/discovery/fetcher.js';
import type { LivePage } from './benchmark-grade.js';

interface Shot extends LivePage {
  status: number;
}

export function oncePerUrl(load: HeadlessAdapter['fetchHtml']): HeadlessAdapter {
  const loaded = new Map<string, ReturnType<HeadlessAdapter['fetchHtml']>>();
  return {
    fetchHtml(url, options) {
      const known = loaded.get(url) ?? load(url, options);
      loaded.set(url, known);
      known.catch(() => loaded.delete(url));
      return known;
    },
  };
}

let launching: Promise<Browser> | undefined;

const launch = (): Promise<Browser> =>
  (launching ??= chromium.launch({
    headless: true,
    executablePath: getHeadlessEnvironmentStatus().browserPath,
    args: ['--disable-gpu'],
  }));

const collect = (): LivePage => {
  const roots: Array<Document | ShadowRoot> = [document];
  for (let i = 0; i < roots.length; i++) {
    for (const el of roots[i].querySelectorAll('*')) if (el.shadowRoot) roots.push(el.shadowRoot);
  }
  const shadowText = roots.slice(1).flatMap((root) => [...root.children].map((child) => (child as HTMLElement).innerText ?? ''));
  return {
    text: [document.body?.innerText ?? '', ...shadowText].join('\n'),
    links: roots.flatMap((root) => [...root.querySelectorAll('a[href]')]).map((a) => a.getAttribute('href') ?? ''),
  };
};

const absolute = (links: string[], base: string): string[] =>
  links.flatMap((link) => {
    try {
      const href = new URL(link, base).href;
      return /^https?:/.test(href) ? [href] : [];
    } catch {
      return [];
    }
  });

const MAX_SCREENS = 12;

const scrollOn = (): boolean => {
  const from = window.scrollY;
  window.scrollBy(0, window.innerHeight);
  return window.scrollY > from;
};

const usable = (shot: Shot | undefined): boolean =>
  shot !== undefined && shot.status < 400 && shot.text.length >= 1500 && shot.links.length >= 10;

async function rendered(url: string): Promise<Shot> {
  const context = await (await launch()).newContext({ viewport: { width: 1366, height: 900 }, locale: 'en-US' });
  try {
    const page = await context.newPage();
    const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
    await page.waitForTimeout(1500);
    await page.addStyleTag({ content: '*{content-visibility:visible!important}' }).catch(() => {});
    await page.waitForTimeout(400);
    let shot = await page.evaluate(collect);
    for (let waited = 0; waited < 5 && shot.text.length < 1500; waited++) {
      await page.waitForTimeout(2000);
      shot = await page.evaluate(collect);
    }
    for (let screen = 1; screen < MAX_SCREENS && (await page.evaluate(scrollOn)); screen++) {
      await page.waitForTimeout(400);
      const next = await page.evaluate(collect);
      shot = { text: `${shot.text}\n${next.text}`, links: [...shot.links, ...next.links] };
    }
    return { status: response?.status() ?? 0, text: shot.text, links: absolute(shot.links, page.url()) };
  } finally {
    await context.close();
  }
}

async function served(url: string): Promise<Shot> {
  const response = await fetch(url, {
    headers: { 'user-agent': 'Mozilla/5.0 (compatible; reachability-check/1.0)', accept: 'text/html,*/*;q=0.8', 'accept-language': 'en' },
    signal: AbortSignal.timeout(30000),
  });
  const html = await response.text();
  const context = await (await launch()).newContext({ javaScriptEnabled: false, viewport: { width: 1366, height: 900 } });
  try {
    const page = await context.newPage();
    await page.route('**/*', (route) => route.abort());
    await page.setContent(html, { waitUntil: 'domcontentloaded', timeout: 30000 });
    const shot = await page.evaluate(collect);
    return { status: response.status, text: shot.text, links: absolute(shot.links, response.url) };
  } finally {
    await context.close();
  }
}

export async function loadLivePage(url: string): Promise<LivePage | undefined> {
  const shown = await rendered(url).catch(() => undefined);
  if (usable(shown)) return shown;
  const plain = await served(url).catch(() => undefined);
  if (usable(plain)) return plain;
  return shown && shown.status < 400 ? shown : undefined;
}

export async function closeLivePages(): Promise<void> {
  if (launching) await (await launching).close();
}
