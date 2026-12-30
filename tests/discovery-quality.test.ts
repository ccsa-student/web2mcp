import * as cheerio from 'cheerio';
import { describe, expect, it } from 'vitest';
import { analyzeDomForTools, buildDetailTool } from '../src/server/discovery/domAnalyzer.js';
import { detectRepeatingCollections } from '../src/server/discovery/domCollectionDetector.js';
import { extractTableFields } from '../src/server/discovery/domFieldExtractor.js';
import { extractReadableText, isSkippedChromeElement } from '../src/server/discovery/domTextUtils.js';
import { extractStructuredData } from '../src/server/discovery/structuredExtractor.js';
import { extractToolData, validateExtraction } from '../src/server/healing/contractValidator.js';
import { isHashedClass, isUtilityClass, stripHashedSuffix } from '../src/server/healing/selectorUtils.js';

describe('discovery quality regressions', () => {
  it('does not discard body content when body has no-sidebar class', () => {
    const html = `
      <html>
        <body class="home page-template-default no-sidebar">
          <div class="content">
            <article class="post-card">
              <h2><a href="/posts/one">First Real Article</a></h2>
              <p>Summary of the first real article for readers.</p>
            </article>
            <article class="post-card">
              <h2><a href="/posts/two">Second Real Article</a></h2>
              <p>Summary of the second real article for readers.</p>
            </article>
            <article class="post-card">
              <h2><a href="/posts/three">Third Real Article</a></h2>
              <p>Summary of the third real article for readers.</p>
            </article>
          </div>
        </body>
      </html>
    `;
    const $ = cheerio.load(html);
    const bodyEl = $('body')[0];
    expect(isSkippedChromeElement(bodyEl)).toBe(false);
    const collections = detectRepeatingCollections($, 'https://example.com/blog/');
    expect(collections.length).toBeGreaterThan(0);
    expect(collections[0].elements.length).toBe(3);
  });

  it('inserts spaces at block boundaries while preserving SVG switch filtering', () => {
    const html = `
      <div class="card">
        <h3>Airbnb</h3>
        <p>Book accommodations around the world.</p>
        <div>Founded in August of 2008.</div>
      </div>
      <svg>
        <switch>
          <text systemLanguage="fr">Bonjour le monde</text>
          <text systemLanguage="en">Hello world</text>
        </switch>
      </svg>
    `;
    const $ = cheerio.load(html);
    expect(extractReadableText($, $('.card'))).toBe(
      'Airbnb Book accommodations around the world. Founded in August of 2008.',
    );
    expect(extractReadableText($, $('svg'))).toBe('Hello world');
  });

  it('ignores off-path header search forms when building search tools', () => {
    const html = `
      <html>
        <body>
          <header>
            <form action="/us/search">
              <input type="search" name="q" placeholder="Search site" />
            </form>
          </header>
          <main>
            <article class="news-item">
              <h2><a href="/newsroom/alpha">Alpha Announcement</a></h2>
              <p>First company news item description text here.</p>
            </article>
            <article class="news-item">
              <h2><a href="/newsroom/beta">Beta Announcement</a></h2>
              <p>Second company news item description text here.</p>
            </article>
            <article class="news-item">
              <h2><a href="/newsroom/gamma">Gamma Announcement</a></h2>
              <p>Third company news item description text here.</p>
            </article>
          </main>
        </body>
      </html>
    `;
    const $ = cheerio.load(html);
    const url = 'https://example.com/newsroom/';
    const tools = analyzeDomForTools($, url, extractStructuredData($, url));
    const searchTool = tools.find((t) => t.kind === 'search');
    expect(searchTool).toBeDefined();
    expect(searchTool?.urlTemplate).toBe(url);
    expect(searchTool?.params.find((p) => p.name === 'query')?.in).toBe('filter');
  });

  it('builds hybrid JSON-LD and multi-paragraph DOM detail tools without boilerplate titles', () => {
    const html = `
      <html>
        <head>
          <script type="application/ld+json">
            {
              "@context": "https://schema.org",
              "@type": "BlogPosting",
              "headline": "Deep Dive Into Reliable Extraction",
              "datePublished": "2026-11-12T10:00:00Z",
              "author": { "@type": "Person", "name": "Jane Doe" },
              "articleSection": "Engineering"
            }
          </script>
        </head>
        <body>
          <main>
            <article>
              <h2>Footer</h2>
              <p>First substantive paragraph explaining how structured metadata and DOM prose combine cleanly.</p>
              <p>Second substantive paragraph ensuring multi-paragraph articles are not truncated to a tiny eyebrow line.</p>
            </article>
          </main>
        </body>
      </html>
    `;
    const url = 'https://example.com/blog/reliable-extraction';
    const $ = cheerio.load(html);
    const detail = buildDetailTool($, url, 'get_post_detail', []);
    expect(detail).toBeDefined();
    const extraction = extractToolData(html, detail!, url, {}, $);
    const validation = validateExtraction(detail!, extraction, html);
    expect(validation.valid).toBe(true);
    const rec = extraction.data as Record<string, unknown>;
    expect(rec.title).toBe('Deep Dive Into Reliable Extraction');
    expect(rec.date).toBe('2026-11-12T10:00:00Z');
    expect(rec.author).toBe('Jane Doe');
    expect(rec.category).toBe('Engineering');
    expect(String(rec.description)).toContain('First substantive paragraph');
    expect(String(rec.description)).toContain('Second substantive paragraph');
  });

  it('skips table divider rows when extracting table fields', () => {
    const html = `
      <table class="post-list">
        <tbody>
          <tr>
            <td></td>
            <td><h3>Posts in 2026</h3></td>
          </tr>
          <tr>
            <td>Dec. 24</td>
            <td><a href="/2026/12/24/release/">Release 1.0</a></td>
          </tr>
          <tr>
            <td>Dec. 10</td>
            <td><a href="/2026/12/10/update/">December Update</a></td>
          </tr>
        </tbody>
      </table>
    `;
    const $ = cheerio.load(html);
    const fields = extractTableFields($, $('table.post-list > tbody > tr').toArray());
    expect(fields.some((f) => f.name === 'url' && f.attribute === 'href')).toBe(true);
    expect(fields.some((f) => f.name === 'title')).toBe(true);
  });

  it('classifies Tailwind important classes and Vite CSS modules properly', () => {
    expect(isUtilityClass('!py-4')).toBe(true);
    expect(isUtilityClass('w-[240px]')).toBe(true);
    expect(isHashedClass('_coName_spux2_485')).toBe(true);
    expect(stripHashedSuffix('_coName_spux2_485')).toBe('_coName_');
  });
});
