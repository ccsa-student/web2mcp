import type { Cheerio, CheerioAPI } from 'cheerio';
import type { AnyNode, Element } from 'domhandler';
import type { FieldRecipe, ValueType } from '../../shared/types.js';
import {
  getElementClasses,
  getElementTag,
  stripHashedSuffix,
} from '../healing/selectorUtils.js';
import { findPart } from '../healing/tableGrid.js';
import { asciiName } from './textScripts.js';
import { pluralizeEntity } from './wordForms.js';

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
  /(?:^|[-_\s])(?:paging|pagination|pager|breadcrumbs?|sidebar|sidenav|navbar|topbar|dropdown|mobile[-_]?nav|mobile[-_]?menu|menu|toolbar|footer|header|consent|cmplz|onetrust|gdpr|cookie[-_]?(?:banner|notice|bar|law|policy|settings))(?:$|[-_\s])/i;
export const NEGATED_CHROME_TOKEN_RE =
  /(?:^|[-_\s])(?:no|without|non|hide|hidden|disable|disabled|has|with)[-_](?:sidebar|sidenav|navbar|menu|toolbar|footer|header)(?:$|[-_\s])/i;
export const LAYOUT_COLUMN_CHROME_EXCEPTION_RE =
  /(?:^|[-_\s])(?:main[-_]?col(?:umn)?|col(?:umn)?s?|content|grid|layout|container|wrapper|wrap|page|shell|push|pull|offset|shift)(?:$|[-_\s])/i;
export const BOILERPLATE_HEADING_RE =
  /^(?:footer|header|navigation|menu|main\s+menu|search|subscribe|newsletter|cookie|cookies|cookie\s+settings|skip\s+to\b.*|privacy|terms|more\s+from\b.*|related(?:\s+(?:posts|articles|stories))?|share|table\s+of\s+contents|apple\s+footer|power\s+user\s+menu|follow\s+us|sign\s+in|log\s+in|sign\s+up)$/i;
export const CONTENT_CHROME_EXCEPTION_RE =
  /(?:^|[-_\s])(?:card|item|article|post|single-post|product|panel|modal|entry|story|job|repo)[-_]+(?:header|footer)(?:$|[-_\s])/i;
export const LAYOUT_WRAPPER_CHROME_RE =
  /(?:^|[-_\s])(?:wrap(?:per)?|layout|shell)-(?:footer|header)|(?:footer|header)-(?:wrap(?:per)?|layout|shell)(?:$|[-_\s])/i;
export const RICH_CARD_TOKEN_RE =
  /(?:^|[-_\s])(?:thumbnail|card|product|article|post|entry|listing|job|book|quote|repo|story|result|paper)(?:$|[-_\s])/i;
export const PRICE_SIGN_RE = /[$€£¥]\s?\d/;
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
  { name: 'author', tokens: ['author', 'by', 'byline', 'seller', 'brand', 'vendor', 'publisher', 'writer'] },
  { name: 'role', tokens: ['role', 'position', 'jobtitle', 'designation'] },
  { name: 'location', tokens: ['location', 'city', 'country', 'address', 'region', 'remote'] },
];

export const GENERIC_FIELD_STOPWORDS = new Set([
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
  'woocommerce',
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
  'transition',
  'transform',
  'animate',
  'animation',
  'duration',
  'ease',
  'opacity',
  'fade',
  'slide',
  'zoom',
  'scale',
  'badge',
  'pill',
  'label',
  'meta',
  'sub',
  'wrapper',
  'container',
  'panel',
  'tile',
  'element',
  'component',
  'module',
  'section',
  'block',
  'entry',
  'all',
  'auto',
  'full',
  'fit',
  'min',
  'max',
  'screen',
  'inherit',
  'current',
  'transparent',
  'white',
  'black',
  'gray',
  'slate',
  'zinc',
  'neutral',
  'stone',
  'prose',
  'group',
  'peer',
  'sr',
  'sep',
  'visible',
  'invisible',
  'first',
  'last',
  'odd',
  'even',
  'blog',
  'news',
  ...[
    'shrink grow tabular nums antialiased leading tracking loose tight snug relaxed medium semibold extrabold thin italic uppercase lowercase capitalize',
    'wide narrow basis gap ring outline static fixed absolute relative sticky nowrap ellipsis clamp mono sans serif font util utility utils testid cid',
    'red green blue yellow orange purple pink indigo teal cyan sky amber lime emerald fuchsia violet grey',
    'whitespace justify between underline break foreground pretty decoration backdrop blur inset divide hyphens colors aspect rose txt ltr rtl',
    'svelte vue react angular astro css jsx style styles styled emotion chakra mui antd tailwind bootstrap vuetify webflow framer elementor',
  ].flatMap((line) => line.split(' ')),
]);

export function isRankValueSeries(values: string[]): boolean {
  if (values.length === 0) return false;
  const matches = values.filter((v) => RANK_VALUE_RE.test(v)).length;
  return matches / values.length > 0.5;
}

export function toSnakeCase(raw: string): string {
  return asciiName(raw, '_');
}

export function isBoilerplateHeadingText(raw: string): boolean {
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (!cleaned) return true;
  return BOILERPLATE_HEADING_RE.test(cleaned);
}

export function isSkippedChromeElement(el: Element): boolean {
  const tag = getElementTag(el);
  if (tag === 'body' || tag === 'html' || tag === 'main') {
    return false;
  }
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
  const matchesChrome = (val: string) => {
    if (val.length === 0) return false;
    const tokens = val.split(/\s+/).filter(Boolean);
    return tokens.some(
      (tok) =>
        SKIP_CHROME_TOKEN_RE.test(tok) &&
        !NEGATED_CHROME_TOKEN_RE.test(tok) &&
        !CONTENT_CHROME_EXCEPTION_RE.test(tok) &&
        !LAYOUT_WRAPPER_CHROME_RE.test(tok) &&
        !LAYOUT_COLUMN_CHROME_EXCEPTION_RE.test(tok),
    );
  };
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
      if (tag === 'header') {
        const insideContent =
          $(elem).closest('article, main').length > 0 &&
          !/(?:navigation|menubar)/i.test(elem.attribs?.role ?? '');
        if (!insideContent) return true;
      } else if (SKIP_ANCESTOR_TAGS.has(tag)) {
        return true;
      }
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

const BLOCK_TEXT_BREAK_TAGS = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'br',
  'dd',
  'div',
  'dl',
  'dt',
  'figcaption',
  'figure',
  'footer',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hr',
  'li',
  'main',
  'nav',
  'ol',
  'p',
  'pre',
  'section',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'tr',
  'ul',
]);

const SKIP_TEXT_CONTENT_TAGS = new Set(['script', 'style', 'noscript', 'template']);
export const CROSSED_OUT = 'del, s, strike';
const LONGEST_PRICE = 60;
const COPY_HELPER_RE = /(?:^|\s)(?:tooltip-?(?:text|content|inner)|(?:\S*-)?cop(?:y|ied)-(?:feedback|button|btn|message|tooltip))(?:\s|$)/i;
export const SPOKEN_ONLY_RE = /(?:^|\s)(?:sr-only|visually-?hidden|screen-reader(?:-text|-only)?)(?:\s|$)/i;
const CALL_TO_ACT_RE =
  /^[^\p{L}\p{N}]*(?:add|collapse|copied|copy|download|edit|expand|hide|learn|load|more|read|save|see|share|show|view)(?:\s+(?:all|cart|clipboard|code|copied|copy|details|here|info|it|less|link|more|now|page|post|share|the|this|to))*[^\p{L}\p{N}]*$/iu;

export function isCopyHelper({ name, attribs }: Element): boolean {
  return name === 'clipboard-copy' || attribs.role === 'tooltip' || COPY_HELPER_RE.test(attribs.class ?? '');
}

function wordsIn(node: AnyNode): string {
  if (node.type === 'text') return node.data;
  return 'children' in node ? node.children.map(wordsIn).join(' ') : '';
}

function isActionButton(el: Element): boolean {
  const { name, attribs, prev, next } = el;
  if (name !== 'button') return false;
  const words = wordsIn(el);
  const isInSentence =
    prev?.type === 'text' && next?.type === 'text' && /\p{L}\s*$/u.test(prev.data) && /^\s*[\p{L}.,;:!?)]/u.test(next.data);
  return !isInSentence && CALL_TO_ACT_RE.test(/[\p{L}\p{N}]/u.test(words) ? words : attribs['aria-label'] ?? attribs.title ?? '');
}

const isControl = (el: Element) => isActionButton(el) || isCopyHelper(el);
const isAside = (el: Element) => isControl(el) || SPOKEN_ONLY_RE.test(el.attribs.class ?? '');

function collectNodeTextWithBreaks(node: AnyNode, parts: string[], isLeftOut?: (el: Element) => boolean): void {
  if (node.type === 'text') {
    const data = (node as unknown as { data?: string }).data ?? '';
    if (data) parts.push(data);
    return;
  }
  if (node.type !== 'tag') return;
  const el = node as Element;
  const tag = getElementTag(el);
  if (SKIP_TEXT_CONTENT_TAGS.has(tag)) return;
  const isBlock = BLOCK_TEXT_BREAK_TAGS.has(tag);
  if (isBlock) parts.push(' ');
  const children = el.children ?? [];
  for (const child of children) {
    if (child.type !== 'tag' || !isLeftOut?.(child)) collectNodeTextWithBreaks(child, parts, isLeftOut);
    else parts.push(' ');
  }
  if (isBlock) parts.push(' ');
}

export const unitOf = (text: string): string => text.toLowerCase().replace(/[\d\s.,:]+/g, '');

export function isAlikePrice(price: string, old: string): boolean {
  const unit = unitOf(old);
  const sign = /\p{Sc}/u.exec(old)?.[0];
  const isAlike = sign ? price.includes(sign) : unitOf(price) === unit || (/^\p{L}{2,4}$/u.test(unit) && price.toLowerCase().split(/[\d\s.,:]+/).includes(unit));
  return /\d/.test(price) && isAlike;
}

const isCrossedOut = (node: AnyNode): boolean => 'name' in node && /^(?:del|s|strike)$/.test(node.name);
const textBeside = (node: AnyNode): string =>
  isCrossedOut(node) ? '' : 'children' in node ? node.children.map(textBeside).join('') : node.type === 'text' ? node.data : '';
const textOfAll = (node: AnyNode): string => ('children' in node ? node.children.map(textOfAll).join('') : node.type === 'text' ? node.data : '');
const firstCrossedIn = (node: AnyNode): Element | undefined => {
  for (const child of 'children' in node ? node.children : []) {
    const found = isCrossedOut(child) ? (child as Element) : firstCrossedIn(child);
    if (found) return found;
  }
  return undefined;
};

export function oldPriceHolder(crossed: Element): Element {
  const old = textOfAll(crossed);
  for (let node = crossed; /\d/.test(old) && node.parent?.type === 'tag'; node = node.parent as Element) {
    if ((node.parent as Element).children.some((each) => each !== node && isAlikePrice(textBeside(each), old))) return node;
    if (/\d/.test(textBeside(node.parent as Element))) break;
  }
  return crossed;
}

const isOldPriceLabel = (el: Element): boolean => {
  const crossed = firstCrossedIn(el);
  return crossed !== undefined && oldPriceHolder(crossed) === el;
};

export function currentPrice($: CheerioAPI, $el: Cheerio<AnyNode>): string | undefined {
  const $old = $el.find(CROSSED_OUT).first();
  const old = $old.text();
  const lead = $old[0]?.prev;
  const unit = unitOf(old);
  const before = lead?.type === 'text' ? lead.data.trim().toLowerCase() : '';
  const followsOwnCurrency = before.endsWith(unit) && /\d\s*$/.test(before.slice(0, before.length - unit.length));
  const held = $old[0] && oldPriceHolder($old[0] as Element);
  const isLabelled = held !== $old[0] && $el.find('*').toArray().includes(held);
  if (!/\d/.test(old) || (!isLabelled && /[\p{L}(]$/u.test(before) && !(unit && followsOwnCurrency))) return undefined;
  const parts: string[] = [];
  for (const node of $el.toArray()) collectNodeTextWithBreaks(node, parts, (el) => isAside(el) || isCrossedOut(el) || isOldPriceLabel(el));
  const label = lead?.type === 'text' && lead.data.trim() ? lead.data : $el.children().first().text();
  const text = withoutLabel(parts.join(''), label);
  return isAlikePrice(text, old) && text.length <= LONGEST_PRICE ? text : undefined;
}

export function extractReadableText($: CheerioAPI, $el: Cheerio<AnyNode>): string {
  if ($el.length === 0) return '';
  let $target = $el;
  if ($el.find('switch').length > 0) {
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
    $target = $clone;
  }
  const price = currentPrice($, $target);
  if (price) return price;
  const read = (isLeftOut?: (el: Element) => boolean) => {
    const parts: string[] = [];
    for (let i = 0; i < $target.length; i++) {
      collectNodeTextWithBreaks($target[i], parts, isLeftOut);
      parts.push(' ');
    }
    return parts.join('');
  };
  const shown = read(isAside);
  const spokenFigures = /\d/.test($target.find('[class]').filter((_, el) => SPOKEN_ONLY_RE.test(el.attribs.class ?? '')).text());
  const needsSpoken = $target.find('[aria-hidden="true"]').text().trim() !== '' || (spokenFigures && !/\d/.test(shown));
  const hasWords = (text: string) => /\p{L}/u.test(text);
  const quiet = hasWords(shown) && !needsSpoken ? shown : read(isControl);
  const text = hasWords(quiet) ? quiet : read();
  return withoutLabel(text, $target.children().first().text());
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
        const $m = findPart($, el, field.selector).first();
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

const INLINE_TAGS = new Set('strong em b i small mark abbr br bdi bdo sup sub u s strike code wbr del ins'.split(' '));

export function isLeafOrTextElement($: CheerioAPI, el: Element): boolean {
  const tag = getElementTag(el);
  if (tag === 'a') {
    if (
      $(el).find('h1, h2, h3, h4, h5, h6, p, article, section').length > 0 ||
      $(el).children('div').length >= 2
    ) {
      return false;
    }
    return true;
  }
  if (tag === 'p') {
    return $(el).find('h1, h2, h3, h4, h5, h6, div, ul, ol, table').length === 0;
  }
  if (['img', 'time', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'].includes(tag)) {
    return true;
  }
  const childBlockTags = $(el)
    .children()
    .toArray()
    .filter((c): c is Element => {
      if (c.type !== 'tag') return false;
      const t = getElementTag(c);
      const isNote = SPOKEN_ONLY_RE.test(c.attribs.class ?? '') && $(c).siblings(CROSSED_OUT).length > 0;
      return !INLINE_TAGS.has(t) && !isNote && !isOldPriceLabel(c) && $(c).text().trim() !== '';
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

export function freeName(name: string, taken: Set<string>): string {
  let free = name;
  for (let n = 2; taken.has(free); n++) free = `${name}_${n}`;
  return free;
}

const OLD_PRICE_TOKENS = new Set(['before', 'compare', 'crossed', 'old', 'original', 'previous', 'strike', 'strikethrough', 'was']);

export function chooseFieldName(
  tokens: string[],
  valueType: ValueType,
  tag: string,
  usedNames: Set<string>,
  explicitHint?: string,
  lastHint?: string,
): string {
  const isOld = tokens.some((token) => OLD_PRICE_TOKENS.has(token));
  const notOld = (name: string) => (isOld && name === 'price' ? 'old_price' : name);
  const tryName = (candidate: string): string | undefined => {
    const clean = notOld(toSnakeCase(candidate));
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

  const isByline = tokens.includes('by') && valueType !== 'date';
  const fitting = KNOWN_FIELD_PATTERNS.filter(
    (pattern) => !(isByline && pattern.name === 'date') && tokens.some((tok) => pattern.tokens.includes(tok)),
  );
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
    if (tok !== tag && !GENERIC_FIELD_STOPWORDS.has(tok) && !tok.includes('-') && (/[aeiouy]/.test(tok) || tok.length <= 4) && tok.length >= 3) {
      const res = tryName(tok);
      if (res) return res;
    }
  }

  const known = notOld(toSnakeCase(explicitHint ?? '') || lastHint || (valueType === 'date' || valueType === 'price' ? valueType : ''));
  let idx = 1;
  while (usedNames.has(`field_${idx}`)) idx++;
  const fallback = known ? freeName(known, usedNames) : `field_${idx}`;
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
  'person',
  'people',
  'member',
  'members',
  'speaker',
  'speakers',
  'leader',
  'leaders',
  'staff',
  'profile',
  'profiles',
  'news',
  'announcement',
  'announcements',
  'press',
  'release',
  'releases',
  'update',
  'updates',
  'guide',
  'guides',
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
