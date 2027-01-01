import type { Cheerio, CheerioAPI } from 'cheerio';
import type { AnyNode, Element } from 'domhandler';
import type { FieldRecipe, ValueType } from '../../shared/types.js';
import {
  getElementClasses,
  getElementTag,
  stripHashedSuffix,
} from '../healing/selectorUtils.js';

export const SKIP_ANCESTOR_TAGS = new Set([
  'nav',
  'header',
  'footer',
  'aside',
  'script',
  'style',
  'noscript',
]);
export const STRUCTURAL_CONTAINER_TAGS = new Set(['article', 'li', 'div', 'section', 'tr']);
export const SKIP_CHROME_TOKEN_RE =
  /(?:^|[-_\s])(?:paging|pagination|pager|breadcrumbs?|sidebar|sidenav|navbar|topbar|dropdown|menu|toolbar|footer|header|consent|cmplz|onetrust|gdpr|cookie[-_]?(?:banner|notice|bar|law|policy|settings))(?:$|[-_\s])/i;
export const CONTENT_CHROME_EXCEPTION_RE =
  /(?:^|[-_\s])(?:card|item|article|post|product|panel|modal|entry|story|job|repo)-(?:header|footer)(?:$|[-_\s])/i;
export const LAYOUT_WRAPPER_CHROME_RE =
  /(?:^|[-_\s])(?:wrap(?:per)?|layout|shell)-(?:footer|header)|(?:footer|header)-(?:wrap(?:per)?|layout|shell)(?:$|[-_\s])/i;
export const RICH_CARD_TOKEN_RE =
  /(?:^|[-_\s])(?:thumbnail|card|product|article|post|entry|listing|job|book|quote|repo|story|result|paper)(?:$|[-_\s])/i;
export const PRICE_TEXT_RE = /[$€£¥]\s?\d/;
export const DOMAIN_STATUS_TOKENS = new Set([
  'in stock',
  'out of stock',
  'retired',
  'active',
  'delegated',
  'open',
  'closed',
  'remote',
  'full-time',
  'part-time',
  'free',
  'paid',
]);
export const RANK_VALUE_RE = /^\s*#?\d+[.)]?\s*$/;
export const TITLE_SYNONYM_TOKENS = new Set([
  'title',
  'name',
  'heading',
  'headline',
  'product',
  'item',
  'model',
  'role',
  'position',
]);

export const KNOWN_FIELD_PATTERNS: Array<{ name: string; tokens: string[] }> = [
  { name: 'title', tokens: ['title', 'name', 'heading', 'headline', 'product', 'item', 'model', 'role', 'position'] },
  { name: 'salary', tokens: ['salary', 'compensation', 'pay', 'stipend'] },
  { name: 'price', tokens: ['price', 'cost', 'amount', 'fee', 'rate', 'usd', 'eur', 'gbp'] },
  { name: 'company', tokens: ['company', 'employer', 'organization', 'org'] },
  { name: 'description', tokens: ['description', 'desc', 'summary', 'excerpt', 'blurb', 'bio', 'body', 'snippet'] },
  { name: 'category', tokens: ['category', 'tag', 'tags', 'type', 'department', 'topic', 'section', 'genre'] },
  { name: 'rating', tokens: ['rating', 'score', 'stars', 'review', 'rank'] },
  { name: 'stock', tokens: ['stock', 'availability', 'status', 'inventory', 'badge'] },
  { name: 'sku', tokens: ['sku', 'code', 'id', 'isbn', 'ref'] },
  { name: 'date', tokens: ['date', 'time', 'published', 'updated', 'posted', 'created'] },
  { name: 'author', tokens: ['author', 'byline', 'seller', 'brand', 'vendor', 'publisher'] },
  { name: 'location', tokens: ['location', 'city', 'country', 'address', 'region', 'remote'] },
];

const GENERIC_FIELD_STOPWORDS = new Set([
  'div',
  'span',
  'card',
  'item',
  'row',
  'col',
  'cell',
  'text',
  'value',
  'info',
  'meta',
  'data',
  'field',
  'wrap',
  'wrapper',
  'inner',
  'outer',
  'content',
  'body',
  'header',
  'footer',
  'product',
  'listing',
  'color',
  'tmp',
  'none',
  'view',
  'strong',
  'btn',
  'button',
  'link',
  'icon',
  'svg',
  'flex',
  'grid',
  'box',
  'block',
  'inline',
  'hidden',
  'clearfix',
  'float',
  'position',
  'align',
  'muted',
  'active',
  'selected',
  'primary',
  'secondary',
  'default',
  'small',
  'large',
  'bold',
  'normal',
  'light',
  'dark',
  'left',
  'right',
  'center',
  'top',
  'bottom',
  'width',
  'height',
  'margin',
  'padding',
  'border',
  'rounded',
  'shadow',
  'overflow',
  'truncate',
  'cursor',
  'pointer',
  'select',
  'hover',
  'focus',
  'octicons',
  'octicon',
  'f1',
  'f2',
  'f3',
  'f4',
  'f5',
  'f6',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'px',
  'py',
  'mx',
  'my',
  'mt',
  'mb',
  'ml',
  'mr',
  'pt',
  'pb',
  'pl',
  'pr',
]);

export function isRankValueSeries(values: string[]): boolean {
  if (values.length === 0) return false;
  const matches = values.filter((v) => RANK_VALUE_RE.test(v)).length;
  return matches / values.length > 0.5;
}

export function toSnakeCase(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/_+/g, '_');
}

export function toSingularEntity(entity: string): string {
  if (entity.endsWith('ies') && entity.length > 4) {
    return `${entity.slice(0, -3)}y`;
  }
  if (entity.endsWith('ses') && entity.length > 4) {
    return entity.slice(0, -2);
  }
  if (entity.endsWith('s') && entity.length > 2) {
    return entity.slice(0, -1);
  }
  return entity || 'item';
}

export function pluralizeEntity(token: string): string {
  const lower = token.toLowerCase();
  if (lower === 'bias') return 'biases';
  if (lower.endsWith('s')) return lower;
  if (lower.length >= 2 && lower.endsWith('y') && !/[aeiou]y$/.test(lower)) {
    return `${lower.slice(0, -1)}ies`;
  }
  return `${lower}s`;
}

export function isSkippedChromeElement(el: Element): boolean {
  const role = (el.attribs?.role ?? '').toLowerCase();
  if (
    role === 'navigation' ||
    role === 'banner' ||
    role === 'contentinfo' ||
    role === 'menu' ||
    role === 'menubar' ||
    role === 'toolbar'
  ) {
    return true;
  }
  const cls = (el.attribs?.class ?? '')
    .split(/\s+/)
    .filter((name) => !/[([:]/.test(name))
    .join(' ');
  const id = el.attribs?.id ?? '';
  const matchesChrome = (val: string) =>
    val.length > 0 &&
    SKIP_CHROME_TOKEN_RE.test(val) &&
    !CONTENT_CHROME_EXCEPTION_RE.test(val) &&
    !LAYOUT_WRAPPER_CHROME_RE.test(val);
  return matchesChrome(cls) || matchesChrome(id);
}

const pageTextLengths = new WeakMap<AnyNode, number>();
const pageWrappers = new WeakMap<Element, boolean>();

function visibleTextLength($: CheerioAPI, $el: Cheerio<AnyNode>): number {
  const hidden = $el.find('script, style, noscript, template').toArray();
  return $el.text().length - hidden.reduce((sum, node) => sum + $(node).text().length, 0);
}

export function holdsMuchOfPage($: CheerioAPI, el: Element): boolean {
  const known = pageWrappers.get(el);
  if (known !== undefined) return known;
  const root = $.root()[0];
  const total = pageTextLengths.get(root) ?? visibleTextLength($, $('body'));
  pageTextLengths.set(root, total);
  const holds = visibleTextLength($, $(el)) * 3 >= total;
  pageWrappers.set(el, holds);
  return holds;
}

const mainHolders = new WeakMap<Element, boolean>();

function wrapsThePage($: CheerioAPI, el: Element): boolean {
  let known = mainHolders.get(el);
  if (known === undefined) {
    known = getElementTag(el) === 'main' || $(el).find('main').length > 0 || holdsMuchOfPage($, el);
    mainHolders.set(el, known);
  }
  return known;
}

export function isInsideSkippedLandmark($: CheerioAPI, el: Element): boolean {
  let curr: AnyNode | null = el;
  let crossedMain = false;
  while (curr) {
    if (curr.type === 'tag') {
      const elem = curr as Element;
      const tag = getElementTag(elem);
      if (SKIP_ANCESTOR_TAGS.has(tag)) return true;
      if (!crossedMain && isSkippedChromeElement(elem)) {
        if (wrapsThePage($, elem)) {
          crossedMain = true;
        } else {
          return true;
        }
      }
      if (tag === 'main') {
        crossedMain = true;
      }
    }
    curr = curr.parent;
  }
  return false;
}

export function withoutLabel(text: string, label: string): string {
  const [whole, lead] = [text, label].map((part) => part.replace(/\s+/g, ' ').trim());
  const rest = whole.slice(lead.length).trim();
  return lead.length <= 40 && lead.endsWith(':') && whole.startsWith(lead) && rest ? rest : whole;
}

const BLOCK_TAGS = new Set(
  'address article aside blockquote br dd div dl dt figcaption figure footer form h1 h2 h3 h4 h5 h6 header hr li main nav ol p pre section table tbody td tfoot th thead tr ul'.split(
    ' ',
  ),
);

export function spacedText(node: AnyNode): string {
  if (node.type === 'text') return node.data;
  if (node.type !== 'tag') return '';
  const inner = node.children.map(spacedText).join('');
  return BLOCK_TAGS.has(node.name) ? ` ${inner} ` : inner;
}

export function extractReadableText($: CheerioAPI, $el: Cheerio<AnyNode>): string {
  if ($el.length === 0) return '';
  if ($el.find('switch').length === 0) {
    return withoutLabel($el.toArray().map(spacedText).join(''), $el.children().first().text());
  }
  const $clone = $el.clone();
  $clone.find('switch').each((_, sw) => {
    const children = $(sw)
      .children()
      .toArray()
      .filter((c): c is Element => c.type === 'tag');
    if (children.length <= 1) return;
    let chosen: Element | undefined = children.find((c) => {
      const lang = (c.attribs?.systemLanguage ?? c.attribs?.systemlanguage ?? '').trim().toLowerCase();
      return lang === 'en' || lang.startsWith('en-');
    });
    if (!chosen) {
      chosen = children.find((c) => {
        const lang = (c.attribs?.systemLanguage ?? c.attribs?.systemlanguage ?? '').trim();
        return lang.length === 0;
      });
    }
    if (!chosen) {
      chosen = children[children.length - 1];
    }
    for (const child of children) {
      if (child !== chosen) {
        $(child).remove();
      }
    }
  });
  return $clone.toArray().map(spacedText).join('').replace(/\s+/g, ' ').trim();
}

export function isBrittleSelector(selector: string): boolean {
  return selector.includes(':nth-of-type(') || selector.startsWith('html > body');
}

export function isConstantFillerSeries(
  values: string[],
  valueType: ValueType,
  totalItems: number,
): boolean {
  if (totalItems < 4 || values.length === 0) return false;
  if (valueType === 'url' || valueType === 'image' || valueType === 'price') {
    return false;
  }
  const counts = new Map<string, number>();
  for (const val of values) {
    counts.set(val, (counts.get(val) ?? 0) + 1);
  }
  let topVal = '';
  let topCount = 0;
  for (const [val, count] of counts.entries()) {
    if (count > topCount) {
      topCount = count;
      topVal = val;
    }
  }
  if (topVal.length === 0 || topVal.length > 24) return false;
  if (topCount / totalItems < 0.9) return false;
  return !DOMAIN_STATUS_TOKENS.has(topVal.toLowerCase());
}

export function pruneConstantFillerFields(
  $: CheerioAPI,
  fields: FieldRecipe[],
  elements: Element[],
): FieldRecipe[] {
  if (elements.length < 4 || fields.length <= 1) return fields;
  const kept = fields.filter((field) => {
    if (field.valueType === 'url' || field.valueType === 'image' || field.valueType === 'price') {
      return true;
    }
    const values: string[] = [];
    for (const el of elements) {
      try {
        const $m = $(el).find(field.selector).first();
        if ($m.length === 0) continue;
        const raw = field.attribute ? ($m.attr(field.attribute) ?? '') : $m.text();
        const val = raw.replace(/\s+/g, ' ').trim();
        if (val) values.push(val);
      } catch {
        void 0;
      }
    }
    return !isConstantFillerSeries(values, field.valueType, elements.length);
  });
  return kept.length > 0 ? kept : fields;
}

export function dropUnshown($: CheerioAPI): void {
  $('template:not([shadowrootmode]), [hidden]').remove();
}

const INLINE_TAGS = new Set('strong em b i small mark abbr br bdi bdo sup sub u s code wbr del ins'.split(' '));

export function isLeafOrTextElement($: CheerioAPI, el: Element): boolean {
  const tag = getElementTag(el);
  if (['img', 'time', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'a'].includes(tag)) {
    return true;
  }
  const childBlockTags = $(el)
    .children()
    .toArray()
    .filter((c): c is Element => {
      if (c.type !== 'tag') return false;
      const t = getElementTag(c);
      return !INLINE_TAGS.has(t) && $(c).text().trim() !== '';
    });
  if (childBlockTags.length === 0) {
    return true;
  }
  const directText = $(el)
    .contents()
    .toArray()
    .filter((n) => n.type === 'text')
    .map((n) => (n as unknown as { data?: string }).data ?? '')
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (directText.length >= 2) {
    const onlyDescriptors = childBlockTags.every((c) => {
      const t = getElementTag(c);
      if (t !== 'span') return false;
      const cls = (c.attribs?.class ?? '').toLowerCase();
      const txt = $(c).text().replace(/\s+/g, ' ').trim();
      return (
        txt.length <= 24 &&
        (cls.includes('descriptor') || cls.includes('label') || txt.endsWith(':'))
      );
    });
    if (onlyDescriptors) {
      return true;
    }
    return childBlockTags.every((c) => ['span', 'a'].includes(getElementTag(c)) && $(c).children().length === 0);
  }
  return false;
}

export function chooseFieldName(
  tokens: string[],
  valueType: ValueType,
  tag: string,
  usedNames: Set<string>,
  explicitHint?: string,
): string {
  const tryName = (candidate: string): string | undefined => {
    const clean = toSnakeCase(candidate);
    if (!clean || clean.length < 2) return undefined;
    if (!usedNames.has(clean)) {
      usedNames.add(clean);
      return clean;
    }
    return undefined;
  };

  if (explicitHint) {
    const res = tryName(explicitHint);
    if (res) return res;
  }

  const fitting = KNOWN_FIELD_PATTERNS.filter((pattern) => tokens.some((tok) => pattern.tokens.includes(tok)));
  const isHeading = /^h[1-5]$/.test(tag);
  const telling = fitting.filter((pattern) => pattern.name !== 'title');
  const byWeight = isHeading || telling.length === 0 ? fitting : telling;
  for (const pattern of byWeight) {
    const res = tryName(pattern.name);
    if (res) return res;
  }

  if (['h1', 'h2', 'h3', 'h4'].includes(tag)) {
    const res = tryName('title');
    if (res) return res;
  }
  if (valueType === 'price') {
    const res = tryName('price');
    if (res) return res;
  }
  if (valueType === 'image') {
    const res = tryName('image');
    if (res) return res;
  }
  if (valueType === 'url') {
    const res = tryName('url');
    if (res) return res;
  }
  if (valueType === 'date') {
    const res = tryName('date');
    if (res) return res;
  }
  if (valueType === 'email') {
    const res = tryName('email');
    if (res) return res;
  }

  for (const tok of tokens) {
    if (!GENERIC_FIELD_STOPWORDS.has(tok) && tok.length >= 3) {
      const res = tryName(tok);
      if (res) return res;
    }
  }

  let idx = 1;
  while (usedNames.has(`field_${idx}`)) idx++;
  const fallback = `field_${idx}`;
  usedNames.add(fallback);
  return fallback;
}

const KNOWN_ENTITY_NAMES = [
  'product',
  'products',
  'book',
  'books',
  'article',
  'articles',
  'post',
  'posts',
  'job',
  'jobs',
  'course',
  'courses',
  'event',
  'events',
  'movie',
  'movies',
  'repo',
  'repos',
  'listing',
  'listings',
  'package',
  'packages',
  'story',
  'stories',
  'category',
  'categories',
  'company',
  'companies',
  'country',
  'countries',
  'paper',
  'papers',
  'quote',
  'quotes',
  'tool',
  'tools',
  'catalog',
  'bias',
  'biases',
  'term',
  'terms',
  'concept',
  'concepts',
  'topic',
  'topics',
];

export function inferEntityName(elements: Element[], url: string): string {
  const tokenCounts = new Map<string, number>();
  for (const el of elements.slice(0, 5)) {
    for (const cls of getElementClasses(el)) {
      const stripped = stripHashedSuffix(cls);
      if (!stripped) continue;
      for (const tok of stripped.toLowerCase().split(/[-_]+/)) {
        if (tok.length < 3) continue;
        if (
          ['card', 'item', 'row', 'box', 'wrap', 'grid', 'list', 'container', 'entry'].includes(tok)
        ) {
          continue;
        }
        tokenCounts.set(tok, (tokenCounts.get(tok) ?? 0) + 1);
      }
    }
  }

  const ranked = Array.from(tokenCounts.entries()).sort((a, b) => b[1] - a[1]);
  for (const [tok] of ranked) {
    if (KNOWN_ENTITY_NAMES.includes(tok)) {
      return pluralizeEntity(tok);
    }
  }

  try {
    const pathname = new URL(url).pathname.toLowerCase();
    for (const entity of KNOWN_ENTITY_NAMES) {
      if (pathname.includes(entity)) {
        return pluralizeEntity(entity);
      }
    }
  } catch {
    void 0;
  }

  return 'items';
}
