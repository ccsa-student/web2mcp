import fsp from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterAll, describe, expect, it } from 'vitest';
import { fetchPage } from '../src/server/discovery/fetcher.js';
import { closeHeadlessBrowser, fetchWithHeadlessBrowser } from '../src/server/discovery/headlessBrowser.js';
import { buildPortableExportBundle, writePortableExportToDir } from '../src/server/export/portableExporter.js';
import type { SiteBlueprint } from '../src/shared/types.js';

const bytes = (...parts: Array<string | number[]>) =>
  Buffer.concat(parts.map((part) => (typeof part === 'string' ? Buffer.from(part, 'latin1') : Buffer.from(part))));
const utf8 = (text: string) => Buffer.from(text, 'utf8');
const CAFE = [0x43, 0x61, 0x66, 0xe9, 0x20, 0x80];
const NIHON = [0x93, 0xfa, 0x96, 0x7b];
const HANGUL = [0xc7, 0xd1, 0xb1, 0xdb];
const ZHONGWEN = [0xd6, 0xd0, 0xce, 0xc4];
const HTTP_EQUIV = '<meta content="text/html; charset=GB18030" http-equiv="Content-Type">';
const XML = '<?xml version="1.0" encoding="windows-1252"?>';
const XML_UTF8 = '<?xml version="1.0" encoding="UTF-8"?>';
const CYRILLIC = [0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2];
const NOT_STATED = '<!-- <meta charset="shift_jis"> --><meta name="d" content="charset=shift_jis"><meta charset="windows-1252">';

const CASES: Array<[string, string, Buffer, string]> = [
  ['the header', 'text/html; charset=ISO-8859-1', bytes(CAFE), 'Café €'],
  ['a quoted header', 'text/html; charset="Shift_JIS"', bytes(NIHON), '日本'],
  ['a meta charset', 'text/html', bytes('<meta charset="euc-kr">', HANGUL), '<meta charset="euc-kr">한글'],
  ['a meta http-equiv', 'text/html', bytes(HTTP_EQUIV, ZHONGWEN), `${HTTP_EQUIV}中文`],
  ['an XML declaration', 'application/rss+xml', bytes(XML, CAFE), `${XML}Café €`],
  ['a UTF-8 mark over the header', 'text/html; charset=windows-1252', Buffer.concat([bytes([0xef, 0xbb, 0xbf]), utf8('Café')]), 'Café'],
  ['a UTF-16 mark', 'text/html', Buffer.concat([bytes([0xff, 0xfe]), Buffer.from('Café', 'utf16le')]), 'Café'],
  ['the header over the meta tag', 'text/html; charset=windows-1252', bytes('<meta charset="shift_jis">', CAFE), '<meta charset="shift_jis">Café €'],
  ['the meta tag after an unknown header', 'text/html; charset=bogus', bytes('<meta charset=windows-1252>', CAFE), '<meta charset=windows-1252>Café €'],
  ['only real meta declarations', 'text/html', bytes(NOT_STATED, CAFE), `${NOT_STATED}Café €`],
  ['no known name anywhere', 'text/html; charset=bogus', utf8('<meta charset="nope">Café'), '<meta charset="nope">Café'],
  ['a meta tag claiming UTF-16', 'text/html', utf8('<meta charset="utf-16">Café'), '<meta charset="utf-16">Café'],
  ['JSON', 'application/json', utf8('{"a":"<meta charset=windows-1252> Café"}'), '{"a":"<meta charset=windows-1252> Café"}'],
  ['JSON with a header', 'application/json; charset=iso-8859-1', bytes('"', CAFE, '"'), '"Café €"'],
  ['a script', 'text/javascript', utf8('"<meta charset=windows-1252> Café"'), '"<meta charset=windows-1252> Café"'],
  ['a meta tag over the XML declaration in HTML', 'text/html', bytes(`${XML_UTF8}<meta charset="windows-1252">`, CAFE), `${XML_UTF8}<meta charset="windows-1252">Café €`],
  ['a comma after a doubled header', 'text/html; charset=windows-1252, text/html', bytes(CAFE), 'Café €'],
  ['a meta tag inside an inline script', 'text/html', utf8('<script>var s = "<meta charset=windows-1252>";</script><meta charset="utf-8">Café'), '<script>var s = "<meta charset=windows-1252>";</script><meta charset="utf-8">Café'],
  ['a meta tag after a long script', 'text/html', bytes(`<script>${'a'.repeat(3000)}</script><meta charset="windows-1251">`, CYRILLIC), `<script>${'a'.repeat(3000)}</script><meta charset="windows-1251">Привет`],
];

const read = async (type: string, body: BodyInit) =>
  (
    await fetchPage('https://site.example/', {
      lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: async () => new Response(body, { headers: { 'content-type': type } }),
    })
  ).html;

describe('Pages are read in the encoding they state', () => {
  it.each(CASES)('by %s', async (_, type, body, expected) => {
    expect(await read(type, new Uint8Array(body))).toBe(expected);
  });

  it('when the bytes arrive one at a time', async () => {
    const body = bytes('<meta charset="shift_jis">', NIHON);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of body) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    });

    expect(await read('text/html', stream)).toBe('<meta charset="shift_jis">日本');
  });

  it('when the page is longer than the part searched for a meta tag', async () => {
    const start = `<meta charset="shift_jis">${'a'.repeat(3000)}`;

    expect(await read('text/html', new Uint8Array(bytes(start, NIHON)))).toBe(`${start}日本`);
  });
});

const site = (origin: string): SiteBlueprint => {
  const now = '2026-12-31T12:00:00.000Z';
  return {
    id: 'site',
    slug: 'cafe',
    name: 'Cafe',
    url: `${origin}/`,
    origin,
    description: 'cafe',
    status: 'healthy',
    version: 1,
    allowLocalhost: true,
    tools: [
      {
        id: 'tool',
        name: 'read',
        description: 'read',
        kind: 'detail',
        method: 'GET',
        urlTemplate: `${origin}/`,
        params: [],
        minItems: 1,
        fields: [
          {
            name: 'value',
            description: '',
            strategy: 'css',
            selector: 'h1',
            fallbackSelectors: [],
            valueType: 'text',
            required: true,
            fingerprint: {
              valueType: 'text',
              lengthMin: 0,
              lengthMax: 20,
              lengthAvg: 6,
              semanticTokens: [],
              preferredTags: ['h1'],
              attributeHints: [],
              structuralDepth: 1,
              sampleValues: [],
            },
          },
        ],
      },
    ],
    createdAt: now,
    updatedAt: now,
  };
};

describe('An exported server reads pages in the same encoding', () => {
  it.each(CASES)('by %s', (_, type, body, expected) => {
    const code = buildPortableExportBundle(site('https://site.example')).files.find((file) => file.path === 'server.mjs')!.content;
    const decodeBody = new Function(
      `${code.slice(code.indexOf('const PRESCAN_BYTES'), code.indexOf('async function safeFetch('))} return decodeBody;`,
    )();

    expect(decodeBody(new Uint8Array(body), type)).toBe(expected);
  });

  it('when it calls a tool', async () => {
    const page = bytes('<meta charset="windows-1252"><h1>', CAFE, '</h1>');
    const server = http.createServer((_, res) => res.setHeader('content-type', 'text/html').end(page));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    await fsp.mkdir('dist', { recursive: true });
    const outDir = await fsp.mkdtemp(path.resolve('dist', 'export-test-'));
    const client = new Client({ name: 'test', version: '1.0.0' });

    try {
      await writePortableExportToDir(site(`http://127.0.0.1:${(server.address() as { port: number }).port}`), outDir);
      await client.connect(
        new StdioClientTransport({ command: process.execPath, args: [path.join(outDir, 'server.mjs')], env: getDefaultEnvironment() }),
      );
      const result = await client.callTool({ name: 'read', arguments: {} });

      expect(JSON.parse((result.content as { text: string }[])[0].text).data).toEqual({ value: 'Café €' });
    } finally {
      await client.close();
      await new Promise((resolve) => server.close(resolve));
      await fsp.rm(outDir, { recursive: true, force: true });
    }
  }, 60000);
});

describe('Headless fragments are read in the encoding they state', () => {
  afterAll(async () => {
    await closeHeadlessBrowser();
  });

  it('when a rendered page loads a windows-1252 fragment', async () => {
    const fragment = bytes(`<html><body><p>${'x'.repeat(200)}</p><p>`, CAFE, '</p></body></html>');
    const server = http.createServer((req, res) => {
      if (req.url === '/fragment') {
        res.writeHead(200, { 'content-type': 'text/html; charset=windows-1252' }).end(fragment);
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end('<html><body><h1>Home</h1><script>fetch("/fragment")</script></body></html>');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

    try {
      const result = await fetchWithHeadlessBrowser(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, {
        allowLocalhost: true,
        timeoutMs: 20000,
      });

      expect(result.capturedHtmlFragments?.[0]?.html).toContain('Café €');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }, 60000);
});
