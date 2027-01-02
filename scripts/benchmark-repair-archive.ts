import fsp from 'node:fs/promises';
import { isCalendarDate, readArchivedCopy, type ArchiveOptions } from '../src/server/archive/waybackArchive.js';
import type { Item } from './benchmark-grade.js';
import type { PagePair } from './benchmark-repair-grade.js';

interface ArchivedPair {
  page: string;
  url: string;
  before: string;
  after: string;
  truthBefore: Item[];
  truthAfter: Item[];
}

const isComplete = (entry: Partial<ArchivedPair>): boolean =>
  [entry.page, entry.url].every((text) => typeof text === 'string' && text !== '') &&
  [entry.before, entry.after].every((date) => typeof date === 'string' && isCalendarDate(date)) &&
  [entry.truthBefore, entry.truthAfter].every((rows) => Array.isArray(rows) && rows.length > 0);

export async function archivedPairs(
  file: string,
  options: ArchiveOptions = {},
  wanted: (label: string) => boolean = () => true,
): Promise<PagePair[]> {
  const entries = JSON.parse(await fsp.readFile(file, 'utf8')) as ArchivedPair[];
  if (!Array.isArray(entries)) throw new Error(`${file} must hold a list of page pairs`);
  const pairs: PagePair[] = [];
  for (const [at, entry] of entries.entries()) {
    if (!isComplete(entry)) {
      throw new Error(`${file}: entry ${at + 1} needs page, url, before and after (dates like 2025-03-01), truthBefore and truthAfter`);
    }
    if (!wanted(`${entry.page} archived copy of ${entry.before} to ${entry.after}`)) continue;
    const url = new URL(entry.url).href;
    const before = await readArchivedCopy(url, entry.before, options);
    const after = await readArchivedCopy(url, entry.after, options);
    if (before.address === after.address) {
      throw new Error(`${file}: entry ${at + 1}: both dates give the same copy, of ${before.date}`);
    }
    pairs.push({
      page: entry.page,
      change: `archived copy of ${before.date} to ${after.date}`,
      url,
      before: before.html,
      after: after.html,
      truthBefore: entry.truthBefore,
      truthAfter: entry.truthAfter,
    });
  }
  return pairs;
}
