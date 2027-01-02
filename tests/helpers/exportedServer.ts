import querystring from 'node:querystring';
import * as cheerio from 'cheerio';
import { buildPortableExportBundle } from '../../src/server/export/portableExporter.js';
import type { SiteBlueprint } from '../../src/shared/types.js';

export function loadExport(site: SiteBlueprint, safeFetch?: (url: string, options?: { body?: string }) => Promise<unknown>) {
  const { files } = buildPortableExportBundle(site);
  const contentOf = (name: string) => files.find(({ path }) => path === name)!.content;
  const code = contentOf('server.mjs');
  const rules = code.slice(code.indexOf('const PRICE_RE'), code.indexOf('function logStderr('));
  const functions = code.slice(code.indexOf('function resolveJsonPath('), code.indexOf('function buildZodInputShape('));
  return new Function(
    'cheerio',
    'querystring',
    'blueprint',
    'safeFetch',
    `${rules}${functions} return { blueprint, executeTool, extractHtmlToolData, extractJsonToolData };`,
  )(cheerio, querystring, JSON.parse(contentOf('blueprint.json')), safeFetch);
}
