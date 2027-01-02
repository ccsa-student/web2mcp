import type { CheerioAPI } from 'cheerio';
import type { AnyNode, Element } from 'domhandler';

export const UTILITY_CLASS_PATTERNS = [
  /^(p|px|py|pt|pb|pl|pr|m|mx|my|mt|mb|ml|mr)(?:-|$)/,
  /^(w|h|min-w|max-w|min-h|max-h)-/,
  /^(f[1-6]|h[1-6]|d)$/,
  /^(flex|grid|block|inline|inline-block|inline-flex|hidden|relative|absolute|fixed|sticky|clearfix|float|position|align|truncate|cursor|pointer|select|hover|focus|tmp|none|octicons?|svg|icon|btn|button|muted|active|selected|primary|secondary|default|small|large|bold|normal|light|dark|left|right|center|top|bottom|width|height|margin|padding|border|rounded|shadow|overflow|box|wrap|wrapper|inner|outer|row|col|view|strong|even|odd|first|last)$/,
  /^(items|justify|content|self|gap|space|color|float|position|align|d|tmp)-/,
  /^col-(?:xs|sm|md|lg|xl|xxl|\d+|auto|span|start|end)(?:-|$)/,
  /^row-(?:cols|gap|reverse|span|start|end|\d+)(?:-|$)/,
  /^(text|font|leading|tracking|bg|border|rounded|shadow|opacity|z|overflow|cursor|select|flex|grid|outline|ring)-/,
  /^(?:sm|md|lg|xl|2xl|hover|focus|focus-visible|focus-within|active|dark|disabled|checked|first|last|odd|even|group-hover|peer-hover)(?:\/[a-zA-Z0-9_-]+)?:/,
  /^@/,
  /!$/,
  /^!/,
  /\[.*\]/,
  /\(.*--.*\)/,
  /^(?:no-underline|underline|line-through|overline|sr-only|not-sr-only|transition)$/,
  /^(?:transition|duration|ease|delay|animate|scale|rotate|translate|skew|origin|aspect|object|inset|top|right|bottom|left|col-span|row-span|line-clamp)-/,
];

export const HASHED_CLASS_PATTERNS = [
  /^sc-[a-zA-Z0-9]{5,}$/,
  /^css-[a-z0-9]{5,}$/,
  /^jsx-[0-9]{5,}$/,
  /^_[a-zA-Z0-9]{6,}$/,
  /^[a-zA-Z]{1,3}[0-9a-f]{5,}$/,
  /^mw[A-Za-z0-9_-]{2,8}$/,
];

export const CSS_MODULE_INFIX_HASH_RE =
  /^([a-zA-Z][a-zA-Z0-9_-]{1,50})__([a-zA-Z0-9]{4,14})__([a-zA-Z][a-zA-Z0-9_-]{1,40})$/;
export const VITE_CSS_MODULE_RE = /^(_[a-zA-Z][a-zA-Z0-9]{2,40})_([a-z0-9]{5,10})(?:_(\d+))?$/;
export const DOUBLE_UNDERSCORE_HASH_RE = /^([a-zA-Z][a-zA-Z0-9_-]{1,50})__([a-zA-Z0-9]{4,14})$/;
export const HASHED_SUFFIX_RE = /^([a-zA-Z][a-zA-Z0-9-]{1,40})_([a-zA-Z0-9]{4,14})$/;

export function extractCssModuleParts(
  cls: string,
): { prefix: string; suffix: string } | null {
  const trimmed = cls.trim();
  const match = CSS_MODULE_INFIX_HASH_RE.exec(trimmed);
  if (match && looksLikeRandomHash(match[2])) {
    return {
      prefix: `${match[1]}__`,
      suffix: `__${match[3]}`,
    };
  }
  return null;
}

function looksLikeRandomHash(token: string): boolean {
  if (token.length < 4) return false;
  const hasDigit = /\d/.test(token);
  const hasLetter = /[a-zA-Z]/.test(token);
  const isHex = /^[0-9a-fA-F]{5,}$/.test(token);
  const hasMixedCase = /[a-z]/.test(token) && /[A-Z]/.test(token);
  if (!hasDigit && !hasMixedCase) return false;
  return isHex || (hasDigit && hasLetter) || (hasMixedCase && token.length >= 6);
}

export function isHashedClass(cls: string): boolean {
  const trimmed = cls.trim();
  if (!trimmed) return false;
  if (HASHED_CLASS_PATTERNS.some((re) => re.test(trimmed))) {
    return true;
  }
  if (extractCssModuleParts(trimmed)) {
    return true;
  }
  const viteMatch = VITE_CSS_MODULE_RE.exec(trimmed);
  if (viteMatch && (looksLikeRandomHash(viteMatch[2]) || Boolean(viteMatch[3]))) {
    return true;
  }
  const dblMatch = DOUBLE_UNDERSCORE_HASH_RE.exec(trimmed);
  if (dblMatch && looksLikeRandomHash(dblMatch[2])) {
    return true;
  }
  const suffixMatch = HASHED_SUFFIX_RE.exec(trimmed);
  if (suffixMatch && looksLikeRandomHash(suffixMatch[2])) {
    return true;
  }
  const dashMatch = /^([a-zA-Z][a-zA-Z0-9-]{2,40})-([a-zA-Z0-9]{5,12})$/.exec(trimmed);
  if (dashMatch && looksLikeRandomHash(dashMatch[2])) {
    return true;
  }
  return false;
}

export function isUtilityClass(cls: string): boolean {
  return UTILITY_CLASS_PATTERNS.some((re) => re.test(cls.trim()));
}

export function stripHashedSuffix(cls: string): string | null {
  const trimmed = cls.trim();
  if (!trimmed) return null;
  if (HASHED_CLASS_PATTERNS.some((re) => re.test(trimmed))) {
    return null;
  }
  const moduleParts = extractCssModuleParts(trimmed);
  if (moduleParts) {
    return `${moduleParts.prefix.replace(/__$/, '')}__${moduleParts.suffix.replace(/^__/, '')}`;
  }
  const viteMatch = VITE_CSS_MODULE_RE.exec(trimmed);
  if (viteMatch && (looksLikeRandomHash(viteMatch[2]) || Boolean(viteMatch[3]))) {
    return `${viteMatch[1]}_`;
  }
  const dblMatch = DOUBLE_UNDERSCORE_HASH_RE.exec(trimmed);
  if (dblMatch && looksLikeRandomHash(dblMatch[2])) {
    return dblMatch[1];
  }
  const suffixMatch = HASHED_SUFFIX_RE.exec(trimmed);
  if (suffixMatch && looksLikeRandomHash(suffixMatch[2])) {
    return suffixMatch[1];
  }
  const dashMatch = /^([a-zA-Z][a-zA-Z0-9-]{2,40})-([a-zA-Z0-9]{5,12})$/.exec(trimmed);
  if (dashMatch && looksLikeRandomHash(dashMatch[2])) {
    return dashMatch[1];
  }
  return trimmed;
}

export function cssEscapeIdent(value: string): string {
  return value.replace(/([^a-zA-Z0-9_-])/g, '\\$1');
}

export function splitIdentifierTokens(raw: string): string[] {
  if (!raw) return [];
  const cleaned = raw
    .replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2')
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .toLowerCase()
    .trim();
  if (!cleaned) return [];
  return cleaned
    .split(/\s+/)
    .filter((tok) => tok.length >= 2 && !looksLikeRandomHash(tok) && !/^\d+$/.test(tok));
}

export function getElementTag(el: Element): string {
  return (el.tagName || el.name || '').toLowerCase();
}

export function getElementClasses(el: Element): string[] {
  const raw = el.attribs?.class;
  if (!raw) return [];
  return raw
    .split(/\s+/)
    .map((c) => c.trim())
    .filter(Boolean);
}

export function extractElementTokens($: CheerioAPI, el: Element, withSayings = true): string[] {
  const tokenSet = new Set<string>();
  const addTokens = (val?: string) => {
    if (!val) return;
    for (const tok of splitIdentifierTokens(val)) {
      tokenSet.add(tok);
    }
  };

  const tag = getElementTag(el);
  if (tag && !['div', 'span', 'p'].includes(tag)) {
    tokenSet.add(tag);
  }

  for (const cls of getElementClasses(el)) {
    if (isUtilityClass(cls)) continue;
    const stripped = stripHashedSuffix(cls);
    if (stripped) {
      addTokens(stripped);
    }
  }

  const hasOwnSemanticClass = getElementClasses(el).some(
    (c) => !isUtilityClass(c) && !isHashedClass(c),
  );
  if (!hasOwnSemanticClass && el.parent?.type === 'tag') {
    const parentEl = el.parent as Element;
    const parentTag = getElementTag(parentEl);
    if (['div', 'span', 'p', 'dd', 'li'].includes(parentTag) && $(parentEl).children().length === 1) {
      for (const cls of getElementClasses(parentEl)) {
        if (isUtilityClass(cls)) continue;
        const stripped = stripHashedSuffix(cls);
        if (stripped) {
          addTokens(stripped);
        }
      }
    }
  }

  const attrs = el.attribs ?? {};
  addTokens(attrs.id);
  addTokens(attrs.itemprop);
  addTokens(attrs.role);
  if (withSayings || (attrs['aria-label'] ?? '').length <= 24) addTokens(attrs['aria-label']);
  addTokens(attrs.name);
  if (withSayings) addTokens(attrs.title);
  addTokens(attrs.alt);
  addTokens(attrs.placeholder);

  for (const [key, val] of Object.entries(attrs)) {
    if (key.startsWith('data-')) {
      addTokens(key.slice(5));
      if (val && val.length <= 60 && (withSayings || /^[\w\s-]+$/.test(val))) {
        addTokens(val);
      }
    }
  }

  if (tag === 'td') {
    const $el = $(el);
    const colIdx = $el.index();
    const $table = $el.closest('table');
    if ($table.length > 0 && colIdx >= 0) {
      const $th = $table.children('thead').find('th').eq(colIdx);
      const $fallbackTh =
        $th.length > 0 ? $th : $table.children('tbody').children('tr').first().children('th').eq(colIdx);
      const $header = $th.length > 0 ? $th : $fallbackTh;
      if ($header.length > 0) {
        addTokens($header.text());
        addTokens($header.attr('data-field'));
        addTokens($header.attr('data-col'));
      }
    }
  }

  if (tag === 'dd') {
    const $dt = $(el).prev('dt');
    if ($dt.length > 0) {
      addTokens($dt.text());
    }
  }

  const $prev = $(el).prev();
  if ($prev.length > 0) {
    const prevClasses = ($prev.attr('class') ?? '').toLowerCase();
    const prevTag = $prev.prop('tagName')?.toLowerCase() ?? '';
    if (prevTag === 'label' || prevTag === 'dt' || prevClasses.includes('label')) {
      const prevText = $prev.text().trim();
      if (prevText.length > 0 && prevText.length <= 32) {
        addTokens(prevText);
      }
    }
  }

  return Array.from(tokenSet);
}

export function getRelativeDepth(el: Element, rootEl?: Element): number {
  let depth = 0;
  let curr: AnyNode | null = el.parent;
  while (curr && depth < 32) {
    if (rootEl && curr === rootEl) {
      return depth + 1;
    }
    if (curr.type === 'tag') {
      depth++;
    }
    curr = curr.parent;
  }
  return depth;
}

export function getDomSignature(el: Element, rootEl?: Element): string {
  const parts: string[] = [];
  let curr: AnyNode | null = el;
  let guard = 0;
  while (curr && guard < 12) {
    if (rootEl && curr === rootEl) break;
    if (curr.type === 'tag') {
      parts.unshift(getElementTag(curr as Element));
    }
    curr = curr.parent;
    guard++;
  }
  return parts.join('>');
}

function getPreferredSemanticClass(el: Element): string | undefined {
  const classes = getElementClasses(el);
  const cleanSemantic = classes.filter((c) => !isHashedClass(c) && !isUtilityClass(c));
  if (cleanSemantic.length === 0) return undefined;
  const preferred = cleanSemantic.find(
    (c) =>
      !/^(?:heading|display|text|title|body|caption|label)-\d+$/i.test(c) &&
      (c.includes('__') ||
        /(?:title|headline|name|date|time|author|category|summary|desc|excerpt|price|meta|role|byline)/i.test(
          c,
        )),
  );
  return preferred ?? cleanSemantic[0];
}

export function buildStableClassSelector(el: Element): string | null {
  const classes = getElementClasses(el);
  for (const cls of classes) {
    if (isUtilityClass(cls)) continue;
    const moduleParts = extractCssModuleParts(cls);
    if (moduleParts) {
      return `[class*="${moduleParts.prefix}"][class*="${moduleParts.suffix}"]`;
    }
  }
  const prefix = getStableClassPrefix(el);
  if (prefix) {
    return `[class*="${prefix}"]`;
  }
  return null;
}

function getStableClassPrefix(el: Element): string | undefined {
  const classes = getElementClasses(el);
  for (const cls of classes) {
    if (isUtilityClass(cls)) continue;
    const stripped = stripHashedSuffix(cls);
    if (stripped && stripped.length >= 3 && stripped !== cls) {
      return stripped;
    }
  }
  return undefined;
}

export const MAX_TOLD_APART = 4;

function testSelectorMatchesWithin(
  $: CheerioAPI,
  selector: string,
  targetEl: Element,
  rootEl?: Element,
): { matchesTarget: boolean; count: number } {
  try {
    const $matches = rootEl ? $(rootEl).find(selector) : $(selector);
    const nodes = $matches.toArray();
    const matchesTarget = nodes.includes(targetEl);
    return { matchesTarget, count: nodes.length };
  } catch {
    return { matchesTarget: false, count: 0 };
  }
}

export function buildCleanSelector(
  $: CheerioAPI,
  el: Element,
  rootEl?: Element,
): string {
  const tag = getElementTag(el) || '*';
  const attrs = el.attribs ?? {};
  const candidates: string[] = [];

  if (attrs['data-testid']) {
    candidates.push(`[data-testid="${attrs['data-testid']}"]`);
  }
  if (attrs.itemprop) {
    candidates.push(`[itemprop="${attrs.itemprop}"]`);
  }
  if (attrs['data-field']) {
    candidates.push(`[data-field="${attrs['data-field']}"]`);
  }
  if (attrs.id && !isHashedClass(attrs.id) && !rootEl) {
    candidates.push(`#${cssEscapeIdent(attrs.id)}`);
  }

  const semanticClass = getPreferredSemanticClass(el);
  if (semanticClass) {
    candidates.push(`${tag}.${cssEscapeIdent(semanticClass)}`);
    candidates.push(`.${cssEscapeIdent(semanticClass)}`);
  }

  const stableMatcher = buildStableClassSelector(el);
  if (stableMatcher) {
    candidates.push(`${tag}${stableMatcher}`);
    candidates.push(stableMatcher);
  }

  if (attrs.role) {
    candidates.push(`${tag}[role="${attrs.role}"]`);
  }
  if (!rootEl && attrs['aria-label'] && attrs['aria-label'].length <= 24) {
    candidates.push(`${tag}[aria-label="${attrs['aria-label']}"]`);
  }

  if (tag === 'td') {
    const colIdx = $(el).index() + 1;
    if (colIdx > 0) {
      candidates.push(`td:nth-child(${colIdx})`);
    }
  }

  if (['h1', 'h2', 'h3', 'h4', 'time', 'img', 'a', 'p', 'strong', 'em'].includes(tag)) {
    candidates.push(tag);
  }

  for (const cand of candidates) {
    const res = testSelectorMatchesWithin($, cand, el, rootEl);
    if (res.matchesTarget && res.count === 1) {
      return cand;
    }
  }

  if (el.parent && el.parent.type === 'tag' && el.parent !== rootEl) {
    const parentEl = el.parent as Element;
    const parentTag = getElementTag(parentEl);
    const parentClass = getPreferredSemanticClass(parentEl);
    const parentPrefix = getStableClassPrefix(parentEl);
    const parentPart = parentClass
      ? `${parentTag}.${cssEscapeIdent(parentClass)}`
      : parentPrefix
        ? `${parentTag}[class*="${parentPrefix}"]`
        : parentTag;

    for (const cand of candidates.slice(0, 5)) {
      const combined = `${parentPart} > ${cand}`;
      const res = testSelectorMatchesWithin($, combined, el, rootEl);
      if (res.matchesTarget && res.count === 1) {
        return combined;
      }
    }
  }

  for (const cand of candidates) {
    const res = testSelectorMatchesWithin($, cand, el, rootEl);
    const isTellable =
      rootEl && $(rootEl).find(cand)[0] !== el && (res.count <= MAX_TOLD_APART || leadsItsRun(el));
    if (res.matchesTarget && !isTellable) {
      return cand;
    }
  }

  const unclassed = `${tag}:not([class])`;
  if (rootEl && tag === 'p' && !attrs.class && testSelectorMatchesWithin($, unclassed, el, rootEl).count === 1) {
    return unclassed;
  }

  const pathParts: string[] = [];
  let curr: AnyNode | null = el;
  let guard = 0;
  while (curr && curr.type === 'tag' && curr !== rootEl && guard < 6) {
    const currEl = curr as Element;
    const currTag = getElementTag(currEl);
    const siblings = currEl.parent
      ? $(currEl.parent)
          .children(currTag)
          .toArray()
      : [];
    if (siblings.length > 1) {
      const idx = siblings.indexOf(currEl) + 1;
      pathParts.unshift(`${currTag}:nth-of-type(${idx})`);
    } else {
      pathParts.unshift(currTag);
    }
    curr = currEl.parent;
    guard++;
  }

  const path = pathParts.join(' > ') || tag;
  return rootEl && curr === rootEl ? `> ${path}` : path;

  function leadsItsRun(node: Element): boolean {
    for (let at: AnyNode | null = node; at && at !== rootEl; at = at.parent) {
      if (!at.parent || $(at.parent).children(getElementTag(at as Element))[0] !== at) return false;
    }
    return true;
  }
}

export function buildFallbackSelectors(
  $: CheerioAPI,
  el: Element,
  primarySelector: string,
  rootEl?: Element,
): string[] {
  const tag = getElementTag(el) || '*';
  const attrs = el.attribs ?? {};
  const set = new Set<string>();

  const addIfValid = (sel: string) => {
    if (!sel || sel === primarySelector) return;
    const res = testSelectorMatchesWithin($, sel, el, rootEl);
    if (res.matchesTarget) {
      set.add(sel);
    }
  };

  if (attrs['data-testid']) addIfValid(`[data-testid="${attrs['data-testid']}"]`);
  if (attrs.itemprop) addIfValid(`[itemprop="${attrs.itemprop}"]`);
  if (attrs['data-field']) addIfValid(`[data-field="${attrs['data-field']}"]`);

  const classes = getElementClasses(el);
  for (const cls of classes) {
    if (isUtilityClass(cls)) continue;
    if (!isHashedClass(cls)) {
      addIfValid(`.${cssEscapeIdent(cls)}`);
      addIfValid(`${tag}.${cssEscapeIdent(cls)}`);
    } else {
      const moduleParts = extractCssModuleParts(cls);
      if (moduleParts) {
        const matcher = `[class*="${moduleParts.prefix}"][class*="${moduleParts.suffix}"]`;
        addIfValid(`${tag}${matcher}`);
        addIfValid(matcher);
      } else {
        const prefix = stripHashedSuffix(cls);
        if (prefix && prefix.length >= 3) {
          addIfValid(`[class*="${prefix}"]`);
          addIfValid(`${tag}[class*="${prefix}"]`);
        }
      }
    }
  }

  if (tag === 'td') {
    const colIdx = $(el).index() + 1;
    if (colIdx > 0) addIfValid(`td:nth-child(${colIdx})`);
  }

  if (['h1', 'h2', 'h3', 'h4', 'time', 'img', 'a'].includes(tag)) {
    addIfValid(tag);
  }

  return Array.from(set).slice(0, 5);
}

export function buildDomSkeleton($: CheerioAPI, maxChars = 6000): string {
  const ALLOWED_ATTRS = new Set([
    'id',
    'class',
    'role',
    'itemprop',
    'itemtype',
    'aria-label',
    'data-testid',
    'data-field',
    'data-name',
    'data-type',
    'data-price',
    'data-id',
    'href',
    'src',
    'datetime',
    'name',
    'type',
    'placeholder',
  ]);
  const SKIP_TAGS = new Set([
    'script',
    'style',
    'noscript',
    'svg',
    'path',
    'iframe',
    'link',
    'meta',
    'head',
  ]);

  const root = $('main').first().length > 0 ? $('main').first()[0] : $('body')[0] ?? $.root()[0];
  if (!root) return '';

  const chunks: string[] = [];
  let currentLength = 0;

  function append(str: string): boolean {
    if (currentLength + str.length > maxChars) {
      return false;
    }
    chunks.push(str);
    currentLength += str.length;
    return true;
  }

  function walk(node: AnyNode, depth: number): boolean {
    if (depth > 14) return true;
    if (node.type === 'script' || node.type === 'style' || node.type === 'comment') {
      return true;
    }
    if (node.type === 'text') {
      const text = (node as unknown as { data?: string }).data?.replace(/\s+/g, ' ').trim() ?? '';
      if (!text) return true;
      const clipped = text.length > 70 ? `${text.slice(0, 67)}...` : text;
      return append(clipped);
    }
    if (node.type !== 'tag') {
      if ('children' in node && Array.isArray(node.children)) {
        for (const child of node.children) {
          if (!walk(child, depth)) return false;
        }
      }
      return true;
    }

    const el = node as Element;
    const tag = getElementTag(el);
    if (SKIP_TAGS.has(tag)) return true;

    const attrParts: string[] = [];
    for (const [k, v] of Object.entries(el.attribs ?? {})) {
      if (!ALLOWED_ATTRS.has(k) && !k.startsWith('data-')) continue;
      if (!v) continue;
      const clippedVal = v.length > 60 ? `${v.slice(0, 57)}...` : v;
      attrParts.push(`${k}="${clippedVal.replace(/"/g, '&quot;')}"`);
    }

    const openTag = attrParts.length > 0 ? `<${tag} ${attrParts.join(' ')}>` : `<${tag}>`;
    if (!append(openTag)) return false;

    const children = el.children ?? [];
    const maxChildren = 12;
    for (let i = 0; i < Math.min(children.length, maxChildren); i++) {
      if (!walk(children[i], depth + 1)) return false;
    }

    if (!['img', 'input', 'br', 'hr'].includes(tag)) {
      if (!append(`</${tag}>`)) return false;
    }
    return true;
  }

  walk(root, 0);
  return chunks.join('');
}
