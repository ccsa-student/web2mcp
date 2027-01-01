import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeLivePages, loadLivePage, oncePerUrl } from '../scripts/benchmark-page.js';

const rows = (from: number, to: number): string =>
  Array.from({ length: to - from }, (_, at) => `<p style="height:300px"><a href="/row/${from + at}">Row number ${from + at} of the list</a></p>`).join('');

const PAGE = `<!doctype html><html><body><main id="list">${rows(0, 12)}</main><script>
addEventListener('scroll', () => {
  if (document.getElementById('late')) return;
  document.getElementById('list').insertAdjacentHTML('beforeend', '<p id="late"><a href="/row/late">Only drawn once the reader scrolls</a></p>');
});
</script></body></html>`;

describe('the page the list tools of one site read', () => {
  const loadsOf = (fails = 0) => {
    const asked: string[] = [];
    const pages = oncePerUrl(async (url) => {
      asked.push(url);
      if (asked.length <= fails) throw new Error('no answer');
      return { html: `<p>load ${asked.length} of ${url}</p>`, finalUrl: url, statusCode: 200 };
    });
    return { asked, read: (url: string) => pages.fetchHtml(url, { timeoutMs: 1000 }) };
  };

  it('is loaded once for an address and once more for another address', async () => {
    const { asked, read } = loadsOf();
    const [first, again, other] = await Promise.all([read('https://a.example/'), read('https://a.example/'), read('https://b.example/')]);

    expect(asked).toEqual(['https://a.example/', 'https://b.example/']);
    expect(again.html).toBe(first.html);
    expect(other.html).toBe('<p>load 2 of https://b.example/</p>');
  });

  it('is loaded again after a load that failed', async () => {
    const { asked, read } = loadsOf(1);

    await expect(read('https://a.example/')).rejects.toThrow('no answer');
    expect((await read('https://a.example/')).html).toBe('<p>load 2 of https://a.example/</p>');
    expect(asked).toHaveLength(2);
  });
});

describe('the page a benchmark answer is checked against', () => {
  let server: http.Server;
  let url = '';

  beforeAll(async () => {
    server = http.createServer((_, res) => res.setHeader('content-type', 'text/html').end(PAGE));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
  });

  afterAll(async () => {
    await closeLivePages();
    await new Promise((resolve) => server.close(resolve));
  });

  it('holds what the page only draws after the reader scrolls down', async () => {
    const page = await loadLivePage(url);
    expect(page?.text).toContain('Row number 0 of the list');
    expect(page?.text).toContain('Only drawn once the reader scrolls');
    expect(page?.links).toContain(`${url}row/late`);
  }, 60000);
});
