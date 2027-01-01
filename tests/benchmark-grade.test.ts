import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { grade, gradeBest, type Expectation, type Item, type LivePage } from '../scripts/benchmark-grade.js';

const blog: Expectation = {
  category: 'Company blogs',
  name: 'Example Blog',
  url: 'https://example.com/blog',
  needsBrowser: false,
  list: 'blog posts',
  minItems: 4,
  itemLinkPattern: '^https://example\\.com/blog/[a-z0-9-]+$',
  requiredFields: [
    { name: 'title', kind: 'text' },
    { name: 'url', kind: 'url' },
    { name: 'date', kind: 'date' },
    { name: 'author', kind: 'text' },
  ],
  decoys: [{ text: 'Careers', url: 'https://example.com/careers' }],
  fixedFacts: [],
};

const post = (n: number): Item => ({
  title: `Post number ${n}`,
  url: `https://example.com/blog/post-${n}`,
  date: `March ${n}, 2026`,
  author: `Writer ${n}`,
});
const careers: Item = { title: 'Careers', url: 'https://example.com/careers', date: 'March 1, 2026', author: 'Staff' };
const posts = (count: number): Item[] => Array.from({ length: count }, (_, i) => post(i + 1));
const pageOf = (items: Item[]): LivePage => ({
  text: items.map((item) => `${item.title}\n${item.author}`).join('\n'),
  links: items.map((item) => String(item.url)),
});
const without = (key: string, item: Item): Item => Object.fromEntries(Object.entries(item).filter(([k]) => k !== key));

describe('a time that has passed', () => {
  it.each(['33 minutes ago', '19 hours, 10 minutes ago', '5 seconds ago', '2 days ago'])('counts "%s" as a date', (date) => {
    expect(grade(blog, { items: posts(5).map((item) => ({ ...item, date })) }, pageOf(posts(5))).level).toBe(4);
  });
  it('does not count "33 minutes" as one', () => {
    expect(grade(blog, { items: posts(5).map((item) => ({ ...item, date: '33 minutes' })) }, pageOf(posts(5))).level).toBe(2);
  });
});

describe('a returned field that only repeats the title', () => {
  const repeated = posts(5).map((item) => ({ ...without('author', item), sku: item.title }));

  it('does not count as another required field', () => {
    expect(grade(blog, { items: repeated }, pageOf(posts(5)))).toMatchObject({ level: 2, reason: expect.stringContaining('author (text)') });
  });

  it('counts once it says something else for an item', () => {
    const items = repeated.map((item, at) => (at === 0 ? { ...item, sku: 'Writer 1' } : item));
    expect(grade(blog, { items }, pageOf(posts(5))).level).toBe(4);
  });
});

describe('benchmark grading across the list tools of a site', () => {
  const menu = [careers, careers, careers, careers, careers];

  it('takes the list tool that reaches the highest level and says which one it was', () => {
    expect(gradeBest(blog, [{ items: menu }, { items: [] }, { items: posts(5) }], pageOf(posts(5)))).toEqual({
      at: 2,
      level: 4,
      outOfDate: [],
    });
  });

  it('keeps the first list tool when a later one only ties with it', () => {
    const result = gradeBest(blog, [{ items: posts(5) }, { items: posts(6) }], pageOf(posts(6)));
    expect(result).toMatchObject({ at: 0, level: 4 });
  });

  it('reports the first tool and its reason when no list tool gets anywhere', () => {
    expect(gradeBest(blog, [{ items: [], error: 'HTTP 403' }, { items: [] }], undefined)).toEqual({
      at: 0,
      level: 0,
      reason: 'HTTP 403',
      outOfDate: [],
    });
  });
});

describe('benchmark grading', () => {
  it('gives level 4 when the list, the fields and the live values are right', () => {
    expect(grade(blog, { items: posts(5) }, pageOf(posts(5)))).toEqual({ level: 4, outOfDate: [] });
  });

  it('gives level 0 with the error when the tool failed', () => {
    expect(grade(blog, { items: [], error: 'HTTP 403' }, undefined)).toEqual({ level: 0, reason: 'HTTP 403', outOfDate: [] });
  });

  it('gives level 0 when the tool returned nothing', () => {
    expect(grade(blog, { items: [] }, undefined).level).toBe(0);
  });

  it('stops at level 1 when repeated items leave fewer distinct items than the minimum', () => {
    const items = [post(1), post(2), post(3), post(3), post(3)];
    const result = grade(blog, { items }, pageOf(items));
    expect(result.level).toBe(1);
    expect(result.reason).toContain('3 distinct');
    expect(result.reason).toContain('at least 4');
  });

  it('stops at level 1 when more than one item in ten is another kind of link', () => {
    const items = [...posts(5), careers];
    const result = grade(blog, { items }, pageOf(items));
    expect(result.level).toBe(1);
    expect(result.reason).toContain('1 of 6');
    expect(result.reason).toContain('careers');
  });

  it('tolerates one item in eleven of another kind', () => {
    const items = [...posts(10), careers];
    expect(grade(blog, { items }, pageOf(items)).level).toBe(4);
  });

  it('uses the decoys to spot wrong items on a site without a link pattern', () => {
    const people: Expectation = {
      ...blog,
      list: 'people',
      itemLinkPattern: null,
      requiredFields: [
        { name: 'title', kind: 'text' },
        { name: 'role', kind: 'text' },
      ],
    };
    const person = (n: number): Item => ({ name: `Person ${n}`, role: `Partner ${n}` });
    const page: LivePage = { text: 'Person 1 Person 2 Person 3 Person 4 Careers', links: [] };
    const right = [1, 2, 3, 4].map(person);
    expect(grade(people, { items: right }, page).level).toBe(4);
    expect(grade(people, { items: [...right, { name: 'Careers', role: 'Menu' }] }, page).level).toBe(1);
  });

  it('stops at level 2 when a required field is missing for more than one item in ten', () => {
    const items = [post(1), post(2), post(3), without('author', post(4)), without('author', post(5))];
    const result = grade(blog, { items }, pageOf(posts(5)));
    expect(result.level).toBe(2);
    expect(result.reason).toContain('author');
    expect(result.reason).not.toContain('date');
  });

  it('does not let one returned field stand in for two required fields', () => {
    const items = posts(5).map((item) => without('author', item));
    const result = grade(blog, { items }, pageOf(posts(5)));
    expect(result.level).toBe(2);
    expect(result.reason).toContain('author');
  });

  it('does not accept an address where text is required', () => {
    const items = posts(5).map((item) => ({ ...without('author', item), image: 'https://example.com/a.png' }));
    expect(grade(blog, { items }, pageOf(posts(5))).level).toBe(2);
  });

  it('takes a weekday or "tomorrow" for a date, but not a word that says nothing of when', () => {
    const dated = (date: string) => grade(blog, { items: posts(5).map((item) => ({ ...item, date })) }, pageOf(posts(5)));
    expect(dated('Tuesday • 6:00 PM').level).toBe(4);
    expect(dated('Tomorrow at 19:00').level).toBe(4);
    expect(dated('Free entry on the sundeck').level).toBe(2);
  });

  it('does not take a picture for the link of an item', () => {
    const people = { ...blog, itemLinkPattern: null, requiredFields: [{ name: 'title', kind: 'text' as const }] };
    const items = posts(5).map((item, at) => ({ title: item.title, image: `https://example.com/faces/${at}.jpg` }));
    expect(grade(people, { items, images: ['image'] }, pageOf(posts(5))).level).toBe(4);
    expect(grade(people, { items }, pageOf(posts(5))).level).toBe(3);
  });

  it('stops at level 3 when a returned title is not on the live page', () => {
    const result = grade(blog, { items: posts(5) }, { ...pageOf(posts(5)), text: pageOf(posts(4)).text });
    expect(result.level).toBe(3);
    expect(result.reason).toContain('Post number 5');
  });

  it('stops at level 3 when a returned link is not on the live page', () => {
    const result = grade(blog, { items: posts(5) }, { ...pageOf(posts(5)), links: pageOf(posts(4)).links });
    expect(result.level).toBe(3);
    expect(result.reason).toContain('https://example.com/blog/post-5');
  });

  it('stops at level 3 when the live page could not be loaded', () => {
    expect(grade(blog, { items: posts(5) }, undefined).level).toBe(3);
  });

  it('compares titles without regard to case and spacing, and links without a trailing slash', () => {
    const page: LivePage = {
      text: posts(5).map((item) => String(item.title).toUpperCase().replace(/ /g, '  \n')).join('\n'),
      links: posts(5).map((item) => `${item.url}/#top`),
    };
    expect(grade(blog, { items: posts(5) }, page).level).toBe(4);
  });

  it('compares titles without regard to whether a quote mark is straight or curly', () => {
    const items = posts(5).map((item) => ({ ...item, title: `${item.title} doesn't "stop"` }));
    const shown = pageOf(items);
    const curly = shown.text.replaceAll("'", '’').replaceAll(' "', ' “').replaceAll('"', '”');
    expect(curly).not.toBe(shown.text);
    expect(grade(blog, { items }, { ...shown, text: curly }).level).toBe(4);
  });

  describe('fixed facts', () => {
    const stable: Expectation = { ...blog, fixedFacts: [{ title: 'Post number 2', url: 'https://example.com/blog/post-2' }] };
    const others = [post(1), post(3), post(4), post(5)];

    it('pass when the fact is returned', () => {
      expect(grade(stable, { items: posts(5) }, pageOf(posts(5)))).toEqual({ level: 4, outOfDate: [] });
    });

    it('stop at level 3 when the fact is on the live page but was not returned', () => {
      const result = grade(stable, { items: others }, pageOf(posts(5)));
      expect(result.level).toBe(3);
      expect(result.reason).toContain('Post number 2');
      expect(result.outOfDate).toEqual([]);
    });

    it('are reported as out of date, not as a failure, when the live page no longer has them', () => {
      expect(grade(stable, { items: others }, pageOf(others))).toEqual({ level: 4, outOfDate: ['Post number 2'] });
    });

    it('are matched by title when the items have no link, using the first text field as the title', () => {
      const registry: Expectation = {
        ...blog,
        itemLinkPattern: null,
        requiredFields: [
          { name: 'title', kind: 'text' },
          { name: 'status', kind: 'text' },
        ],
        fixedFacts: [{ title: '.com' }],
      };
      const row = (tld: string): Item => ({ tld, status: 'Active' });
      const page: LivePage = { text: '.aaa .com .community .org .net Active', links: [] };
      expect(grade(registry, { items: ['.aaa', '.com', '.org', '.net'].map(row) }, page).level).toBe(4);
      expect(grade(registry, { items: ['.aaa', '.community', '.org', '.net'].map(row) }, page).level).toBe(3);
    });
  });
});

describe('approved benchmark expectations', () => {
  const { sites } = JSON.parse(fs.readFileSync(new URL('../scripts/benchmark-expectations.json', import.meta.url), 'utf8')) as {
    sites: Array<Expectation & { observedItems: number; examples: Array<{ url?: string }> }>;
  };

  it('ask for at least 80% of the items seen on every site', () => {
    expect(sites).toHaveLength(70);
    for (const site of sites) {
      expect(site.minItems, site.name).toBeGreaterThanOrEqual(site.observedItems * 0.8);
      expect(site.minItems, site.name).toBeLessThanOrEqual(site.observedItems);
    }
  });

  it('have link patterns that take their own examples and reject their own decoys', () => {
    let examples = 0;
    let decoys = 0;
    for (const site of sites.filter((s) => s.itemLinkPattern)) {
      const pattern = new RegExp(site.itemLinkPattern as string);
      for (const example of site.examples) {
        expect(pattern.test(example.url ?? ''), `${site.name} example ${example.url}`).toBe(true);
        examples++;
      }
      for (const decoy of site.decoys) {
        expect(pattern.test(decoy.url), `${site.name} decoy ${decoy.url}`).toBe(false);
        decoys++;
      }
    }
    expect(examples).toBeGreaterThan(150);
    expect(decoys).toBeGreaterThan(150);
  });
});
