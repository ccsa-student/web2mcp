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
    expect(rec.date).toBe('2026-11-12');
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

  it('sorts JSON-LD entities by specificity and resolves @id author references', () => {
    const html = `
      <html>
        <head>
          <script type="application/ld+json">
            {
              "@context": "https://schema.org",
              "@graph": [
                { "@type": "Organization", "@id": "https://example.com/#org", "name": "Example Corp" },
                { "@type": "Person", "@id": "https://example.com/#author", "name": "Ada Lovelace" },
                {
                  "@type": "Article",
                  "headline": "Analytical Engine Notes",
                  "author": { "@id": "https://example.com/#author" },
                  "datePublished": "2026-12-01"
                }
              ]
            }
          </script>
        </head>
        <body><main><h1>Analytical Engine Notes</h1><p>Full article body paragraph describing the analytical engine architecture.</p></main></body>
      </html>
    `;
    const url = 'https://example.com/posts/analytical-engine';
    const $ = cheerio.load(html);
    const structured = extractStructuredData($, url);
    expect(structured.jsonLdBlocks[0]['@type']).toBe('Article');
    const detail = buildDetailTool($, url, 'get_post_detail', [], structured);
    const extraction = extractToolData(html, detail!, url, {}, $);
    const rec = extraction.data as Record<string, unknown>;
    expect(rec.title).toBe('Analytical Engine Notes');
    expect(rec.author).toBe('Ada Lovelace');
    expect(rec.date).toBe('2026-12-01');
  });

  it('prevents Organization JSON-LD from hijacking H1 titles on detail pages', () => {
    const html = `
      <html>
        <head>
          <script type="application/ld+json">
            { "@context": "https://schema.org", "@type": "Organization", "name": "Acme Inc", "url": "https://example.com/" }
          </script>
        </head>
        <body>
          <main>
            <h1>Grace Hopper</h1>
            <p>Grace Hopper pioneered compiler construction and modern programming languages across decades of engineering work.</p>
          </main>
        </body>
      </html>
    `;
    const url = 'https://example.com/leadership/grace-hopper';
    const $ = cheerio.load(html);
    const detail = buildDetailTool($, url, 'get_leader_detail', []);
    const extraction = extractToolData(html, detail!, url, {}, $);
    const rec = extraction.data as Record<string, unknown>;
    expect(rec.title).toBe('Grace Hopper');
  });

  it('groups Drupal views-row classes and custom element cards and skips mailto as url', () => {
    const html = `
      <html>
        <body>
          <main>
            <div class="view-content">
              <div class="views-row views-row-1 views-row-odd"><a href="mailto:a@example.com">a@example.com</a><a href="/staff/alice">Alice Smith</a></div>
              <div class="views-row views-row-2 views-row-even"><a href="mailto:b@example.com">b@example.com</a><a href="/staff/bob">Bob Jones</a></div>
              <div class="views-row views-row-3 views-row-odd"><a href="mailto:c@example.com">c@example.com</a><a href="/staff/carol">Carol Lee</a></div>
              <div class="views-row views-row-4 views-row-even"><a href="mailto:d@example.com">d@example.com</a><a href="/staff/dan">Dan Kim</a></div>
            </div>
          </main>
        </body>
      </html>
    `;
    const url = 'https://example.com/staff';
    const $ = cheerio.load(html);
    const tools = analyzeDomForTools($, url, extractStructuredData($, url));
    const listTool = tools.find((t) => t.kind === 'collection');
    expect(listTool).toBeDefined();
    expect(listTool?.baselineSampleCount).toBe(4);
    const urlField = listTool?.fields.find((f) => f.name === 'url');
    expect(urlField).toBeDefined();
    expect(urlField?.fingerprint.sampleValues.every((v) => !v.startsWith('mailto:'))).toBe(true);
  });

  it('discovers flat sibling linked headings as a repeating collection', () => {
    const html = `
      <html>
        <body>
          <main>
            <h2 class="news"><a href="/news/1">Release One</a></h2>
            <div class="newsdate">2026-12-01</div>
            <h2 class="news"><a href="/news/2">Release Two</a></h2>
            <div class="newsdate">2026-12-02</div>
            <h2 class="news"><a href="/news/3">Release Three</a></h2>
            <div class="newsdate">2026-12-03</div>
            <h2 class="news"><a href="/news/4">Release Four</a></h2>
            <div class="newsdate">2026-12-04</div>
          </main>
        </body>
      </html>
    `;
    const url = 'https://example.com/newsarchive/';
    const $ = cheerio.load(html);
    const collections = detectRepeatingCollections($, url);
    expect(collections.some((c) => c.containerSelector === 'h2.news' && c.elements.length === 4)).toBe(true);
    const tools = analyzeDomForTools($, url, extractStructuredData($, url));
    const listTool = tools.find((t) => t.kind === 'collection');
    const extraction = extractToolData(html, listTool!, url, {}, $);
    expect(extraction.items[0].date).toBe('2026-12-01');
  });

  it('extracts author and normalized ISO date from header inside article', () => {
    const html = `
      <html>
        <body>
          <main>
            <article>
              <header>
                <h1>Post Inside Article Header</h1>
                <time>Dec 21, 2026</time>
                <a rel="author" href="/author/ada">Ada Lovelace</a>
              </header>
              <p>Substantive body paragraph describing the architecture and validation improvements in detail.</p>
              <p>Second paragraph verifying multi-paragraph prose extraction remains completely intact.</p>
            </article>
          </main>
        </body>
      </html>
    `;
    const url = 'https://example.com/blog/header-article';
    const $ = cheerio.load(html);
    const detail = buildDetailTool($, url, 'get_post_detail', []);
    const extraction = extractToolData(html, detail!, url, {}, $);
    const rec = extraction.data as Record<string, unknown>;
    expect(rec.title).toBe('Post Inside Article Header');
    expect(rec.date).toBe('2026-12-21');
    expect(rec.author).toBe('Ada Lovelace');
  });

  it('allows BEM double-underscore single-post header metadata while skipping page header', () => {
    const html = `
      <html>
        <body>
          <header class="site-header"><a rel="author" href="/site">Site Brand</a></header>
          <main>
            <article class="ft-c-single-post">
              <div class="ft-c-single-post__header">
                <h1>BEM Header Article</h1>
                <a class="author url fn" rel="author" href="/author/linda">Linda Griffin</a>
              </div>
              <p>Substantive body paragraph describing policy and security recommendations in depth.</p>
            </article>
          </main>
        </body>
      </html>
    `;
    const url = 'https://example.com/blog/bem-header';
    const $ = cheerio.load(html);
    const detail = buildDetailTool($, url, 'get_post_detail', []);
    const extraction = extractToolData(html, detail!, url, {}, $);
    const rec = extraction.data as Record<string, unknown>;
    expect(rec.title).toBe('BEM Header Article');
    expect(rec.author).toBe('Linda Griffin');
  });

  it('captures article:* meta tags such as article:published_time and article:section', () => {
    const html = `
      <html>
        <head>
          <meta property="article:published_time" content="2026-12-21T00:00:00.000Z" />
          <meta property="article:section" content="Research" />
        </head>
        <body>
          <main>
            <h1>Meta Article Heading</h1>
            <p>Long substantive paragraph explaining the research findings and methodology clearly.</p>
          </main>
        </body>
      </html>
    `;
    const url = 'https://example.com/news/meta-article';
    const $ = cheerio.load(html);
    const structured = extractStructuredData($, url);
    expect(structured.metaTags['article:published_time']).toBe('2026-12-21T00:00:00.000Z');
    expect(structured.metaTags['article:section']).toBe('Research');
    const detail = buildDetailTool($, url, 'get_article_detail', [], structured);
    const extraction = extractToolData(html, detail!, url, {}, $);
    const rec = extraction.data as Record<string, unknown>;
    expect(rec.date).toBe('2026-12-21');
    expect(rec.category).toBe('Research');
  });

  it('falls back to DOM time selectors when opengraph article:published_time is absent on sibling pages', () => {
    const html = `
      <html>
        <head><meta property="article:published_time" content="2026-12-21T00:00:00.000Z" /></head>
        <body><main><h1>First Post</h1><p>First post body paragraph with substantive details for readers.</p></main></body>
      </html>
    `;
    const siblingHtml = `
      <html>
        <body><main><h1>Second Post</h1><time>Dec 25, 2026</time><p>Second post body paragraph with substantive details for readers.</p></main></body>
      </html>
    `;
    const url = 'https://example.com/news/first';
    const $ = cheerio.load(html);
    const detail = buildDetailTool($, url, 'get_article_detail', []);
    const $sib = cheerio.load(siblingHtml);
    const sibEx = extractToolData(siblingHtml, detail!, 'https://example.com/news/second', {}, $sib);
    expect((sibEx.data as Record<string, unknown>).date).toBe('2026-12-25');
  });

  it('falls back to DOM selectors when JSON-LD is missing on sibling detail pages', () => {
    const htmlWithLd = `
      <html>
        <head>
          <script type="application/ld+json">
            { "@context": "https://schema.org", "@type": "Article", "headline": "Article One", "datePublished": "2026-12-20", "author": { "@type": "Person", "name": "Alice" } }
          </script>
        </head>
        <body><main><h1>Article One</h1><p>First article body paragraph with plenty of detail for readers.</p></main></body>
      </html>
    `;
    const siblingWithoutLd = `
      <html>
        <body><main><h1>Article Two</h1><time datetime="2026-12-22">Dec 22, 2026</time><a rel="author" href="/bob">Bob</a><p>Second article body paragraph with plenty of detail for readers.</p></main></body>
      </html>
    `;
    const $ = cheerio.load(htmlWithLd);
    const detail = buildDetailTool($, 'https://example.com/news/one', 'get_article_detail', []);
    const $sib = cheerio.load(siblingWithoutLd);
    const sibEx = extractToolData(siblingWithoutLd, detail!, 'https://example.com/news/two', {}, $sib);
    const rec = sibEx.data as Record<string, unknown>;
    expect(rec.title).toBe('Article Two');
    expect(rec.date).toBe('2026-12-22');
    expect(rec.author).toBe('Bob');
  });

  it('extracts mailto email and compact summary on minimal profile detail pages', () => {
    const html = `
      <html>
        <body>
          <main>
            <h1>Jane Researcher</h1>
            <div>Research Affiliate</div>
            <div>Email <a href="mailto:jane@example.edu">jane@example.edu</a></div>
            <div>Last updated Jun 22</div>
          </main>
        </body>
      </html>
    `;
    const url = 'https://example.edu/person/jane-researcher';
    const $ = cheerio.load(html);
    const detail = buildDetailTool($, url, 'get_person_detail', []);
    const extraction = extractToolData(html, detail!, url, {}, $);
    const rec = extraction.data as Record<string, unknown>;
    expect(rec.title).toBe('Jane Researcher');
    expect(rec.email).toBe('jane@example.edu');
    expect(String(rec.description || '')).toContain('Research Affiliate');
  });

  it('ignores Tailwind v4 CSS-variable layout wrappers in favor of nested post lists', () => {
    const html = `
      <html>
        <body>
          <main>
            <div class="max-w-(--ds-page-width-with-margin)">
              <div class="py-12"><h1>Blog</h1><a class="focus-visible:outline-2 no-underline" href="/home">Home</a></div>
              <div class="py-12">
                <ul>
                  <li class="col-span-12"><a href="/blog/post-1"><h3>First engineering release post</h3><time>2026-12-01</time></a></li>
                  <li class="col-span-12"><a href="/blog/post-2"><h3>Second engineering release post</h3><time>2026-12-02</time></a></li>
                  <li class="col-span-12"><a href="/blog/post-3"><h3>Third engineering release post</h3><time>2026-12-03</time></a></li>
                  <li class="col-span-12"><a href="/blog/post-4"><h3>Fourth engineering release post</h3><time>2026-12-04</time></a></li>
                </ul>
              </div>
              <div class="py-12"><a href="/a">A</a></div>
              <div class="py-12"><a href="/b">B</a></div>
              <div class="py-12"><a href="/c">C</a></div>
            </div>
          </main>
        </body>
      </html>
    `;
    const url = 'https://example.com/blog';
    const $ = cheerio.load(html);
    const tools = analyzeDomForTools($, url, extractStructuredData($, url));
    const listTool = tools.find((t) => t.kind === 'collection');
    expect(listTool).toBeDefined();
    expect(listTool?.baselineSampleCount).toBe(4);
    const extraction = extractToolData(html, listTool!, url, {}, $);
    expect(String(extraction.items[0].url)).toContain('/blog/post-1');
  });

  it('prefers bookmark permalink over taxonomy category links and omits long aria-label selectors', () => {
    const html = `
      <html>
        <body>
          <main>
            <article class="post-card">
              <a class="category" rel="category tag" href="/category/security/">Security</a>
              <div class="entry-title">
                <a rel="bookmark" href="/2026/12/post-one/" aria-label="Read More about Post One Detailed Summary">Post One Detailed Summary</a>
              </div>
              <time datetime="2026-12-01">Dec 1, 2026</time>
            </article>
            <article class="post-card">
              <a class="category" rel="category tag" href="/category/web/">Web</a>
              <div class="entry-title">
                <a rel="bookmark" href="/2026/12/post-two/" aria-label="Read More about Post Two Detailed Summary">Post Two Detailed Summary</a>
              </div>
              <time datetime="2026-12-02">Dec 2, 2026</time>
            </article>
            <article class="post-card">
              <a class="category" rel="category tag" href="/category/ai/">AI</a>
              <div class="entry-title">
                <a rel="bookmark" href="/2026/12/post-three/" aria-label="Read More about Post Three Detailed Summary">Post Three Detailed Summary</a>
              </div>
              <time datetime="2026-12-03">Dec 3, 2026</time>
            </article>
          </main>
        </body>
      </html>
    `;
    const url = 'https://example.com/';
    const $ = cheerio.load(html);
    const tools = analyzeDomForTools($, url, extractStructuredData($, url));
    const listTool = tools.find((t) => t.kind === 'collection');
    expect(listTool).toBeDefined();
    const extraction = extractToolData(html, listTool!, url, {}, $);
    expect(extraction.items.map((i) => String(i.url))).toEqual([
      'https://example.com/2026/12/post-one/',
      'https://example.com/2026/12/post-two/',
      'https://example.com/2026/12/post-three/',
    ]);
    expect(listTool?.fields.every((f) => !f.selector.includes('aria-label='))).toBe(true);
  });

  it('keeps semantic headline class named title instead of description on long anchor tiles', () => {
    const html = `
      <html>
        <body>
          <main>
            <a class="tile" href="/news/1"><div class="tile__category">UPDATE</div><div class="tile__headline">A substantially longer newsroom headline announcing a major release</div><div class="tile__timestamp">December 15, 2026</div></a>
            <a class="tile" href="/news/2"><div class="tile__category">UPDATE</div><div class="tile__headline">Another substantially longer newsroom headline announcing platform news</div><div class="tile__timestamp">December 16, 2026</div></a>
            <a class="tile" href="/news/3"><div class="tile__category">PRESS</div><div class="tile__headline">Third substantially longer newsroom headline for testing extraction</div><div class="tile__timestamp">December 17, 2026</div></a>
            <a class="tile" href="/news/4"><div class="tile__category">PRESS</div><div class="tile__headline">Fourth substantially longer newsroom headline for testing extraction</div><div class="tile__timestamp">December 18, 2026</div></a>
          </main>
        </body>
      </html>
    `;
    const url = 'https://example.com/newsroom/';
    const $ = cheerio.load(html);
    const tools = analyzeDomForTools($, url, extractStructuredData($, url));
    const listTool = tools.find((t) => t.kind === 'collection');
    expect(listTool).toBeDefined();
    expect(listTool?.fields.some((f) => f.name === 'title')).toBe(true);
    expect(listTool?.fields.some((f) => f.name === 'category')).toBe(true);
  });

  it('does not penalize BEM card sections or extract wrapper anchors as mashed text', () => {
    const cards = Array.from({ length: 6 }, (_, i) => `
      <section class="mzp-c-card">
        <a class="mzp-c-card-block-link" href="/post-${i + 1}">
          <div class="mzp-c-card-media-wrapper"><img class="mzp-c-card-image" src="/img-${i + 1}.jpg" /></div>
          <div class="mzp-c-card-content">
            <h2 class="mzp-c-card-title">Article Number ${i + 1}</h2>
            <div class="ft-c-pill">${i % 2 === 0 ? 'Security' : 'Policy'}</div>
          </div>
        </a>
      </section>
    `).join('');
    const html = `<html><body><main><div class="grid">${cards}</div></main></body></html>`;
    const url = 'https://example.com/en/';
    const $ = cheerio.load(html);
    const cols = detectRepeatingCollections($, url);
    const mzp = cols.find((c) => c.containerSelector === '.mzp-c-card');
    expect(mzp).toBeDefined();
    expect(mzp!.score).toBeGreaterThan(80);
    const tools = analyzeDomForTools($, url, extractStructuredData($, url));
    const listTool = tools.find((t) => t.kind === 'collection');
    expect(listTool?.fields.some((f) => f.selector === 'a.mzp-c-card-block-link' && f.valueType === 'text')).toBe(false);
    expect(listTool?.fields.some((f) => f.name === 'category')).toBe(true);
  });

  it('extracts parent section headings as category via ancestor selector when cards lack internal metadata', () => {
    const html = `
      <html>
        <body>
          <main>
            <section>
              <h2>Core</h2>
              <div class="grid">
                <div class="person-card"><img src="/a.jpg" /><h3>Alice One</h3><a href="/people/alice"></a></div>
                <div class="person-card"><img src="/b.jpg" /><h3>Bob Roberts</h3><a href="/people/bob"></a></div>
                <div class="person-card"><img src="/e.jpg" /><h3>Eve Five</h3><a href="/people/eve"></a></div>
                <div class="person-card"><img src="/f.jpg" /><h3>Frank Six</h3><a href="/people/frank"></a></div>
              </div>
            </section>
            <section>
              <h2>Grove</h2>
              <div class="grid">
                <div class="person-card"><img src="/c.jpg" /><h3>Carol Three</h3><a href="/people/carol"></a></div>
                <div class="person-card"><img src="/d.jpg" /><h3>Dan Four</h3><a href="/people/dan"></a></div>
              </div>
            </section>
          </main>
        </body>
      </html>
    `;
    const url = 'https://example.com/team/';
    const $ = cheerio.load(html);
    const tools = analyzeDomForTools($, url, extractStructuredData($, url));
    const listTool = tools.find((t) => t.kind === 'collection');
    expect(listTool).toBeDefined();
    const extraction = extractToolData(html, listTool!, url, {}, $);
    expect(extraction.items.map((i) => i.category)).toEqual(['Core', 'Core', 'Core', 'Core', 'Grove', 'Grove']);
  });

  it('collects all matching articles across multiple sections on blog index pages', () => {
    const mk = (n: number, start: number) =>
      Array.from({ length: n }, (_, i) => `
        <article class="card-blog">
          <h3>Post ${start + i}</h3>
          <time>Dec ${((start + i) % 28) + 1}, 2026</time>
          <a href="/blog/post-${start + i}">Read</a>
        </article>
      `).join('');
    const html = `
      <html>
        <body>
          <main>
            <section class="featured"><div class="featured-wrap">${mk(12, 1)}</div></section>
            <section class="latest"><div class="latest-wrap">${mk(13, 13)}</div></section>
          </main>
        </body>
      </html>
    `;
    const url = 'https://example.com/blog/';
    const $ = cheerio.load(html);
    const tools = analyzeDomForTools($, url, extractStructuredData($, url));
    const listTool = tools.find((t) => t.kind === 'collection');
    expect(listTool).toBeDefined();
    expect(listTool?.baselineSampleCount).toBe(25);
  });

  it('extracts role and main-scoped email inside sidebar-push profile layout wrappers', () => {
    const html = `
      <html>
        <body>
          <header><a href="mailto:press@example.edu">press@example.edu</a></header>
          <main>
            <article>
              <div class="content-container-inner sidebar-push">
                <h1>Dr. Ada Lovelace</h1>
                <div class="field field--name-field-title field__item">Research Affiliate</div>
                <div class="email info"><a href="mailto:ada@example.edu">ada@example.edu</a></div>
              </div>
            </article>
          </main>
        </body>
      </html>
    `;
    const url = 'https://example.edu/person/ada-lovelace';
    const $ = cheerio.load(html);
    const detail = buildDetailTool($, url, 'get_person_detail', []);
    const extraction = extractToolData(html, detail!, url, {}, $);
    const rec = extraction.data as Record<string, unknown>;
    expect(rec.title).toBe('Dr. Ada Lovelace');
    expect(rec.role).toBe('Research Affiliate');
    expect(rec.email).toBe('ada@example.edu');
  });

  it('extracts prose paragraphs with inline links as description without promoting link text to field_1', () => {
    const html = `
      <html>
        <body>
          <main>
            ${Array.from({ length: 4 }, (_, i) => `
              <div class="flash-card">
                <h3>Security Update ${i + 1}</h3>
                <p>Detailed summary of the new security oversight controls deployed across production workflows. Read the <a href="/posts/security-${i + 1}">full post</a>.</p>
                <span class="card-date">Dec. ${10 + i}, 2026</span>
              </div>
            `).join('')}
          </main>
        </body>
      </html>
    `;
    const url = 'https://example.com/';
    const $ = cheerio.load(html);
    const tools = analyzeDomForTools($, url, extractStructuredData($, url));
    const listTool = tools.find((t) => t.kind === 'collection');
    expect(listTool).toBeDefined();
    expect(listTool?.fields.some((f) => f.name === 'description')).toBe(true);
    expect(listTool?.fields.some((f) => /^field_\d+$/.test(f.name))).toBe(false);
    const extraction = extractToolData(html, listTool!, url, {}, $);
    expect(String(extraction.items[0].url)).toContain('/posts/security-1');
  });

  it('prefers BEM card__title over typography scale classes and retries fallbacks when hero differs', () => {
    const html = `
      <html>
        <body>
          <main>
            <article class="card-blog">
              <h3 class="heading-4 card__title">Hero Featured Article</h3>
              <a class="button" href="/blog/hero">Learn more</a>
            </article>
            ${Array.from({ length: 4 }, (_, i) => `
              <article class="card-blog">
                <h3 class="heading-6 card__title">Standard Article ${i + 1}</h3>
                <a class="button" href="/blog/std-${i + 1}">Learn more</a>
              </article>
            `).join('')}
          </main>
        </body>
      </html>
    `;
    const url = 'https://example.com/blog/';
    const $ = cheerio.load(html);
    const tools = analyzeDomForTools($, url, extractStructuredData($, url));
    const listTool = tools.find((t) => t.kind === 'collection');
    expect(listTool).toBeDefined();
    const titleField = listTool?.fields.find((f) => f.name === 'title');
    expect(titleField?.selector).toBe('h3.card__title');
    const extraction = extractToolData(html, listTool!, url, {}, $);
    expect(extraction.items.map((i) => i.title)).toEqual([
      'Hero Featured Article',
      'Standard Article 1',
      'Standard Article 2',
      'Standard Article 3',
      'Standard Article 4',
    ]);
  });

  it('promotes repeating short secondary labels to category after post-loop title promotion', () => {
    const html = `
      <html>
        <body>
          <main>
            <div class="team-grid">
              <a class="member" href="/team/alice"><div><span>Alice One</span><span>Investing</span></div></a>
              <a class="member" href="/team/bob"><div><span>Bob Roberts</span><span>Operations</span></div></a>
              <a class="member" href="/team/carol"><div><span>Carol Lee</span><span>Investing</span></div></a>
              <a class="member" href="/team/dan"><div><span>Dan Kim</span><span>Operations</span></div></a>
            </div>
          </main>
        </body>
      </html>
    `;
    const url = 'https://example.com/team/';
    const $ = cheerio.load(html);
    const tools = analyzeDomForTools($, url, extractStructuredData($, url));
    const listTool = tools.find((t) => t.kind === 'collection');
    expect(listTool).toBeDefined();
    expect(listTool?.fields.some((f) => f.name === 'title')).toBe(true);
    expect(listTool?.fields.some((f) => f.name === 'category')).toBe(true);
    expect(listTool?.fields.some((f) => /^field_\d+$/.test(f.name))).toBe(false);
  });

  it('preserves explicit semantic category labels even when constant across all items', () => {
    const html = `
      <html>
        <body>
          <main>
            ${Array.from({ length: 6 }, (_, i) => `
              <a class="tile" href="/news/${i + 1}">
                <div class="tile__category">UPDATE</div>
                <div class="tile__headline">Newsroom release story number ${i + 1}</div>
                <div class="tile__timestamp">December ${10 + i}, 2026</div>
              </a>
            `).join('')}
          </main>
        </body>
      </html>
    `;
    const url = 'https://example.com/newsroom/';
    const $ = cheerio.load(html);
    const tools = analyzeDomForTools($, url, extractStructuredData($, url));
    const listTool = tools.find((t) => t.kind === 'collection');
    expect(listTool).toBeDefined();
    expect(listTool?.fields.some((f) => f.name === 'category')).toBe(true);
  });

  it('falls back to compact profile summary when only a short last-updated paragraph exists', () => {
    const html = `
      <html>
        <body>
          <main>
            <article>
              <div class="content-container-inner sidebar-push">
                <h1>Bob Researcher</h1>
                <div class="field field--name-field-title field__item">Research Affiliate</div>
                <div class="email info"><a href="mailto:bob@example.edu">bob@example.edu</a></div>
                <p class="last-updated">Last updated Jun 22 '22</p>
              </div>
            </article>
          </main>
        </body>
      </html>
    `;
    const url = 'https://example.edu/person/bob-researcher';
    const $ = cheerio.load(html);
    const detail = buildDetailTool($, url, 'get_person_detail', []);
    const extraction = extractToolData(html, detail!, url, {}, $);
    const rec = extraction.data as Record<string, unknown>;
    expect(rec.role).toBe('Research Affiliate');
    expect(rec.email).toBe('bob@example.edu');
    expect(String(rec.description || '').length).toBeGreaterThanOrEqual(40);
  });

  it('refines group selector with :has(a[href]) to exclude linkless section heading siblings', () => {
    const html = `
      <html>
        <body>
          <main>
            <div data-framer-name="Core">
              <div data-framer-name="Title"><h2>Core</h2></div>
              <div><img src="/a.jpg" /><a href="/people/alice"><h3>Alice One</h3></a></div>
              <div><img src="/b.jpg" /><a href="/people/bob"><h3>Bob Roberts</h3></a></div>
              <div><img src="/c.jpg" /><a href="/people/carol"><h3>Carol Lee</h3></a></div>
              <div><img src="/d.jpg" /><a href="/people/dan"><h3>Dan Miller</h3></a></div>
            </div>
          </main>
        </body>
      </html>
    `;
    const url = 'https://example.com/team/';
    const $ = cheerio.load(html);
    const tools = analyzeDomForTools($, url, extractStructuredData($, url));
    const listTool = tools.find((t) => t.kind === 'collection');
    expect(listTool).toBeDefined();
    expect(listTool?.containerSelector).toContain(':has(a[href])');
    expect(listTool?.baselineSampleCount).toBe(4);
    const extraction = extractToolData(html, listTool!, url, {}, $);
    expect(extraction.items.every((i) => typeof i.title === 'string' && String(i.title).length > 0)).toBe(true);
  });

  it('inherits single-child wrapper semantic class tokens so CMS staff names claim title before profile role', () => {
    const html = `
      <html>
        <body>
          <main>
            ${Array.from({ length: 4 }, (_, i) => `
              <div class="views-row">
                <div class="views-field views-field-title"><a href="/about/staff/person-${i + 1}">Person Name ${i + 1}</a></div>
                <div class="views-field views-field-field-profile-title">Senior Systems Administrator</div>
                <div class="views-field views-field-body"><p>Detailed biography paragraph describing engineering leadership and advocacy work.</p></div>
              </div>
            `).join('')}
          </main>
        </body>
      </html>
    `;
    const url = 'https://example.org/about/staff';
    const $ = cheerio.load(html);
    const tools = analyzeDomForTools($, url, extractStructuredData($, url));
    const listTool = tools.find((t) => t.kind === 'collection');
    expect(listTool).toBeDefined();
    const extraction = extractToolData(html, listTool!, url, {}, $);
    expect(extraction.items[0].title).toBe('Person Name 1');
    expect(listTool?.fields.some((f) => /^field_\d+$/.test(f.name))).toBe(false);
  });

  it('drops ghost rows whose only populated field comes from an ancestor heading selector', () => {
    const html = `
      <html>
        <body>
          <main>
            <div data-framer-name="Core">
              <div><h2>Core</h2></div>
              <div><a href="/people/alice"><h3>Alice One</h3></a></div>
              <div><a href="/people/bob"><h3>Bob Roberts</h3></a></div>
            </div>
          </main>
        </body>
      </html>
    `;
    const url = 'https://example.com/team/';
    const $ = cheerio.load(html);
    const tool = {
      id: 't1',
      name: 'list_team',
      description: 'Team list',
      kind: 'collection' as const,
      method: 'GET' as const,
      urlTemplate: url,
      containerSelector: 'div[data-framer-name="Core"] > div',
      params: [],
      fields: [
        {
          name: 'title',
          description: 'Name',
          strategy: 'css' as const,
          selector: 'h3',
          fallbackSelectors: [],
          valueType: 'text' as const,
          required: true,
          fingerprint: {
            valueType: 'text' as const,
            lengthMin: 3,
            lengthMax: 60,
            lengthAvg: 12,
            semanticTokens: ['title'],
            preferredTags: ['h3'],
            attributeHints: [],
            structuralDepth: 2,
            sampleValues: ['Alice One'],
          },
        },
        {
          name: 'url',
          description: 'URL',
          strategy: 'attribute' as const,
          selector: 'a',
          attribute: 'href',
          fallbackSelectors: [],
          valueType: 'url' as const,
          required: true,
          transform: 'url' as const,
          fingerprint: {
            valueType: 'url' as const,
            lengthMin: 5,
            lengthMax: 80,
            lengthAvg: 20,
            semanticTokens: ['url'],
            preferredTags: ['a'],
            attributeHints: ['href'],
            structuralDepth: 2,
            sampleValues: ['/people/alice'],
          },
        },
        {
          name: 'category',
          description: 'Category',
          strategy: 'css' as const,
          selector: '^ h2',
          fallbackSelectors: [],
          valueType: 'text' as const,
          required: false,
          fingerprint: {
            valueType: 'text' as const,
            lengthMin: 2,
            lengthMax: 30,
            lengthAvg: 4,
            semanticTokens: ['category'],
            preferredTags: ['h2'],
            attributeHints: [],
            structuralDepth: 1,
            sampleValues: ['Core'],
          },
        },
      ],
    };
    const extraction = extractToolData(html, tool, url, {}, $);
    expect(extraction.rawItemCount).toBe(2);
    expect(extraction.items.map((i) => i.title)).toEqual(['Alice One', 'Bob Roberts']);
    expect(extraction.items.every((i) => i.category === 'Core')).toBe(true);
  });
});
