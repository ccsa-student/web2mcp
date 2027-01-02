import * as cheerio from 'cheerio';
import type { Element } from 'domhandler';
import type {
  PickerSelectorPreviewResponse,
  PickerSnapshotResponse,
} from '../../shared/types.js';
import type { SessionVault } from '../store/sessionVault.js';
import {
  fetchPage,
  getSameOriginHeaders,
  type FetchOptions,
} from './fetcher.js';
import { findPart } from '../healing/tableGrid.js';
import { PRICE_TEXT_RE } from '../../shared/prices.js';
import { inferValueType } from './fingerprint.js';

export interface CapturePickerSnapshotOptions {
  url: string;
  siteOrigin?: string;
  useHeadless?: boolean;
  allowLocalhost?: boolean;
  headers?: Record<string, string>;
  timeoutMs?: number;
  sessionVault?: SessionVault;
  siteId?: string;
  fetchOptions?: Partial<FetchOptions>;
}

export interface PreviewPickerSelectorOptions {
  url: string;
  siteOrigin?: string;
  html?: string;
  containerSelector?: string;
  fieldSelector: string;
  attribute?: string;
  useHeadless?: boolean;
  allowLocalhost?: boolean;
  headers?: Record<string, string>;
  timeoutMs?: number;
  sessionVault?: SessionVault;
  siteId?: string;
  fetchOptions?: Partial<FetchOptions>;
}

interface CachedSnapshotEntry {
  html: string;
  finalUrl: string;
  title: string;
  renderedWithHeadless: boolean;
  cachedAt: number;
}

const MAX_CACHE_ENTRIES = 10;
const CACHE_TTL_MS = 10 * 60 * 1000;
const snapshotCache = new Map<string, CachedSnapshotEntry>();

const STRIP_ELEMENTS_SELECTOR =
  'script, noscript, iframe, frame, frameset, object, embed, applet, base';
const URL_ATTRS = ['href', 'src', 'action', 'formaction', 'xlink:href', 'poster'];
const DANGEROUS_PROTOCOL_RE = /^(?:(?:javascript|vbscript):|data:\s*text\/html)/i;
const DANGEROUS_STYLE_RE = /(?:javascript\s*:|vbscript\s*:|expression\s*\()/i;

function buildCacheKey(siteId: string | undefined, url: string): string {
  return `${siteId ?? ''}::${url}`;
}

function evictExpiredCache(now: number): void {
  for (const [key, entry] of snapshotCache.entries()) {
    if (now - entry.cachedAt > CACHE_TTL_MS) {
      snapshotCache.delete(key);
    }
  }
}

function getCachedSnapshot(
  siteId: string | undefined,
  url: string,
  useHeadless?: boolean,
): CachedSnapshotEntry | undefined {
  const now = Date.now();
  evictExpiredCache(now);
  const key = buildCacheKey(siteId, url);
  const entry = snapshotCache.get(key);
  if (!entry) return undefined;
  if (useHeadless !== undefined && entry.renderedWithHeadless !== useHeadless) {
    return undefined;
  }
  snapshotCache.delete(key);
  snapshotCache.set(key, entry);
  return entry;
}

function setCachedSnapshot(
  siteId: string | undefined,
  url: string,
  entry: CachedSnapshotEntry,
): void {
  const now = Date.now();
  evictExpiredCache(now);
  const key = buildCacheKey(siteId, url);
  if (snapshotCache.has(key)) {
    snapshotCache.delete(key);
  }
  while (snapshotCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = snapshotCache.keys().next().value;
    if (oldestKey === undefined) break;
    snapshotCache.delete(oldestKey);
  }
  snapshotCache.set(key, entry);
}

export function clearPickerSnapshotCache(): void {
  snapshotCache.clear();
}

function normalizeProtocolCheck(raw: string): string {
  return raw.replace(/[\u0000-\u0020]+/g, '').trim();
}

function isDangerousUrl(raw: string): boolean {
  const normalized = normalizeProtocolCheck(raw);
  return DANGEROUS_PROTOCOL_RE.test(normalized);
}

function resolveAgainstBase(raw: string, baseUrl: string, allowDataImage = false): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (isDangerousUrl(trimmed)) return null;
  if (trimmed.startsWith('#')) return trimmed;
  if (allowDataImage && /^data:image\//i.test(trimmed)) return trimmed;
  if (/^mailto:/i.test(trimmed)) return trimmed;
  try {
    const resolved = new URL(trimmed, baseUrl);
    if (resolved.protocol === 'http:' || resolved.protocol === 'https:') {
      return resolved.toString();
    }
    return null;
  } catch {
    return null;
  }
}

function resolveSrcset(srcset: string, baseUrl: string): string {
  return srcset
    .split(',')
    .map((part) => {
      const trimmed = part.trim();
      if (!trimmed) return '';
      const pieces = trimmed.split(/\s+/);
      const resolved = resolveAgainstBase(pieces[0], baseUrl, true);
      if (!resolved) return '';
      return pieces.length > 1 ? `${resolved} ${pieces.slice(1).join(' ')}` : resolved;
    })
    .filter(Boolean)
    .join(', ');
}

function buildOverlayStyleTag(): string {
  return `<style data-web2mcp-picker="style">
.w2m-picker-hover { outline: 2px solid #10b981 !important; outline-offset: 2px !important; background-color: rgba(16, 185, 129, 0.14) !important; cursor: crosshair !important; }
.w2m-picker-container { outline: 2px dashed #38bdf8 !important; outline-offset: 2px !important; background-color: rgba(56, 189, 248, 0.08) !important; }
.w2m-picker-selected { outline: 2px solid #f59e0b !important; outline-offset: 2px !important; background-color: rgba(245, 158, 11, 0.12) !important; }
#w2m-picker-tooltip { position: fixed; z-index: 2147483647; pointer-events: none; display: none; max-width: 360px; padding: 4px 8px; border-radius: 6px; background: rgba(9, 9, 11, 0.94); border: 1px solid #10b981; color: #ecfdf5; font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-size: 11px; line-height: 1.35; box-shadow: 0 4px 16px rgba(0, 0, 0, 0.45); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
</style>`;
}

function buildOverlayScriptTag(): string {
  return `<script data-web2mcp-picker="script">
(function () {
  var state = { mode: 'field', containerSelector: '', highlightSelectors: [] };
  var hoveredEl = null;
  var lastPickedEl = null;
  var pickHistory = [];
  var MAX_PICK_HISTORY = 25;
  var tooltip = document.createElement('div');
  tooltip.id = 'w2m-picker-tooltip';
  if (document.body) {
    document.body.appendChild(tooltip);
  }

  var UTILITY_RE = /^(?:p|px|py|pt|pb|pl|pr|m|mx|my|mt|mb|ml|mr|w|h|min-w|max-w|min-h|max-h|items|justify|content|self|gap|space|text|font|leading|tracking|bg|border|rounded|shadow|opacity|z|overflow|cursor|select|flex|grid|outline|ring)-|^(?:flex|grid|block|inline|inline-block|inline-flex|hidden|relative|absolute|fixed|sticky|clearfix|truncate|pointer|btn|button|active|selected|small|large|bold|normal|light|dark|wrap|wrapper|inner|outer|row|col)$|^(?:sm|md|lg|xl|2xl|hover|focus|active|dark):/;
  var HASH_PREFIX_RE = /^(?:sc-[a-zA-Z0-9]{5,}|css-[a-z0-9]{5,}|jsx-[0-9]{5,}|_[a-zA-Z0-9]{6,}|[a-zA-Z]{1,3}[0-9a-f]{5,})$/;
  var DBL_HASH_RE = /^([a-zA-Z][a-zA-Z0-9_-]{1,50})__([a-zA-Z0-9]{4,14})$/;
  var SUF_HASH_RE = /^([a-zA-Z][a-zA-Z0-9-]{1,40})_([a-zA-Z0-9]{4,14})$/;
  var DASH_HASH_RE = /^([a-zA-Z][a-zA-Z0-9-]{2,40})-([a-zA-Z0-9]{5,12})$/;
  var PRICE_RE = /(?:[£$€¥₹]\\s*\\d{1,3}(?:,\\d{3})*(?:\\.\\d{1,2})?|\\d{1,3}(?:,\\d{3})*(?:\\.\\d{1,2})?\\s*(?:USD|EUR|GBP|CAD|AUD|JPY|CHF|£|\\$|€))/i;
  var EMAIL_RE = /^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/;
  var DATE_RE = /^(?:\\d{4}-\\d{2}-\\d{2}|\\d{1,2}[/-]\\d{1,2}[/-]\\d{2,4}|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\\.?\\s+\\d{1,2},?\\s+\\d{2,4})/i;
  var NUMBER_RE = /^[+-]?\\d{1,3}(?:,\\d{3})*(?:\\.\\d+)?%?$/;
  var BOOLEAN_RE = /^(?:true|false|yes|no)$/i;
  var IMAGE_RE = /\\.(?:png|jpe?g|gif|webp|avif|svg)(?:\\?.*)?$/i;

  function looksRandomHash(tok) {
    if (!tok || tok.length < 4) return false;
    var hasDigit = /\\d/.test(tok);
    var hasLetter = /[a-zA-Z]/.test(tok);
    var isHex = /^[0-9a-fA-F]{5,}$/.test(tok);
    var hasMixed = /[a-z]/.test(tok) && /[A-Z]/.test(tok);
    if (!hasDigit && !hasMixed) return false;
    return isHex || (hasDigit && hasLetter) || (hasMixed && tok.length >= 6);
  }

  function isHashedClass(cls) {
    if (!cls) return false;
    if (HASH_PREFIX_RE.test(cls)) return true;
    var m1 = DBL_HASH_RE.exec(cls);
    if (m1 && looksRandomHash(m1[2])) return true;
    var m2 = SUF_HASH_RE.exec(cls);
    if (m2 && looksRandomHash(m2[2])) return true;
    var m3 = DASH_HASH_RE.exec(cls);
    if (m3 && looksRandomHash(m3[2])) return true;
    return false;
  }

  function stripHashedSuffix(cls) {
    if (!cls || HASH_PREFIX_RE.test(cls)) return null;
    var m1 = DBL_HASH_RE.exec(cls);
    if (m1 && looksRandomHash(m1[2])) return m1[1];
    var m2 = SUF_HASH_RE.exec(cls);
    if (m2 && looksRandomHash(m2[2])) return m2[1];
    var m3 = DASH_HASH_RE.exec(cls);
    if (m3 && looksRandomHash(m3[2])) return m3[1];
    return cls;
  }

  function escapeIdent(val) {
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
      return CSS.escape(val);
    }
    return String(val).replace(/([^a-zA-Z0-9_-])/g, '\\\\$1');
  }

  function escapeAttr(val) {
    return String(val).replace(/\\\\/g, '\\\\\\\\').replace(/"/g, '\\\\"');
  }

  function getCleanClasses(el) {
    if (!el || !el.classList) return [];
    var out = [];
    for (var i = 0; i < el.classList.length; i++) {
      var c = el.classList[i];
      if (!c || c.indexOf('w2m-picker-') === 0) continue;
      out.push(c);
    }
    return out;
  }

  function querySafe(root, sel) {
    if (!sel) return [];
    try {
      return Array.prototype.slice.call((root || document).querySelectorAll(sel));
    } catch (e) {
      return [];
    }
  }

  function buildElementCandidates(el, allowId) {
    var tag = el.tagName ? el.tagName.toLowerCase() : '*';
    var cands = [];
    var testId = el.getAttribute('data-testid');
    if (testId) cands.push('[data-testid="' + escapeAttr(testId) + '"]');
    var itemprop = el.getAttribute('itemprop');
    if (itemprop) cands.push('[itemprop="' + escapeAttr(itemprop) + '"]');
    var dataField = el.getAttribute('data-field');
    if (dataField) cands.push('[data-field="' + escapeAttr(dataField) + '"]');
    var id = el.getAttribute('id');
    if (allowId && id && !isHashedClass(id) && id.indexOf('w2m-picker-') !== 0) {
      cands.push('#' + escapeIdent(id));
    }
    var classes = getCleanClasses(el);
    for (var i = 0; i < classes.length; i++) {
      var cls = classes[i];
      if (UTILITY_RE.test(cls)) continue;
      if (!isHashedClass(cls)) {
        cands.push(tag + '.' + escapeIdent(cls));
        cands.push('.' + escapeIdent(cls));
      } else {
        var prefix = stripHashedSuffix(cls);
        if (prefix && prefix.length >= 3) {
          cands.push(tag + '[class*="' + escapeAttr(prefix) + '"]');
          cands.push('[class*="' + escapeAttr(prefix) + '"]');
        }
      }
    }
    var ariaLabel = el.getAttribute('aria-label');
    if (ariaLabel) cands.push(tag + '[aria-label="' + escapeAttr(ariaLabel) + '"]');
    if (tag === 'td' && el.parentElement) {
      var tds = Array.prototype.slice.call(el.parentElement.children);
      var tdIdx = tds.indexOf(el) + 1;
      if (tdIdx > 0) cands.push('td:nth-child(' + tdIdx + ')');
    }
    if (['h1', 'h2', 'h3', 'h4', 'time', 'img', 'a', 'p', 'strong', 'em'].indexOf(tag) >= 0) {
      cands.push(tag);
    }
    return cands;
  }

  function computeSelector(el, rootEl, preferMultiple) {
    if (!el || el === rootEl) return ':scope';
    var tag = el.tagName ? el.tagName.toLowerCase() : '*';
    var cands = buildElementCandidates(el, !rootEl && !preferMultiple);
    var scope = rootEl || document;

    if (preferMultiple && !rootEl) {
      for (var m = 0; m < cands.length; m++) {
        var multiNodes = querySafe(scope, cands[m]);
        if (multiNodes.indexOf(el) >= 0 && multiNodes.length >= 2) {
          return cands[m];
        }
      }
    }

    for (var i = 0; i < cands.length; i++) {
      var nodes = querySafe(scope, cands[i]);
      if (nodes.indexOf(el) >= 0 && nodes.length === 1) {
        return cands[i];
      }
    }

    var parent = el.parentElement;
    if (parent && parent !== rootEl && parent !== document.body && parent !== document.documentElement) {
      var pCands = buildElementCandidates(parent, false);
      var pPart = pCands[0] || parent.tagName.toLowerCase();
      for (var j = 0; j < Math.min(cands.length, 4); j++) {
        var combo = pPart + ' > ' + cands[j];
        var comboNodes = querySafe(scope, combo);
        if (comboNodes.indexOf(el) >= 0 && (preferMultiple ? comboNodes.length >= 1 : comboNodes.length === 1)) {
          return combo;
        }
      }
    }

    for (var k = 0; k < cands.length; k++) {
      var anyNodes = querySafe(scope, cands[k]);
      if (anyNodes.indexOf(el) >= 0 && anyNodes.length > 0) {
        return cands[k];
      }
    }

    var parts = [];
    var curr = el;
    var guard = 0;
    while (curr && curr.nodeType === 1 && curr !== rootEl && curr !== document.body && curr !== document.documentElement && guard < 6) {
      var cTag = curr.tagName.toLowerCase();
      var siblings = curr.parentElement ? Array.prototype.filter.call(curr.parentElement.children, function (n) { return n.tagName && n.tagName.toLowerCase() === cTag; }) : [];
      if (siblings.length > 1) {
        parts.unshift(cTag + ':nth-of-type(' + (siblings.indexOf(curr) + 1) + ')');
      } else {
        parts.unshift(cTag);
      }
      curr = curr.parentElement;
      guard++;
    }
    return parts.join(' > ') || tag;
  }

  function inferType(text, tag, href, src) {
    if (tag === 'img' || (src && IMAGE_RE.test(src))) return 'image';
    if (tag === 'time') return 'date';
    var cleaned = (text || '').trim();
    if (!cleaned && href) return 'url';
    if (EMAIL_RE.test(cleaned)) return 'email';
    if (PRICE_RE.test(cleaned) || ${PRICE_TEXT_RE}.test(cleaned)) return 'price';
    if (DATE_RE.test(cleaned)) return 'date';
    if (BOOLEAN_RE.test(cleaned)) return 'boolean';
    if (NUMBER_RE.test(cleaned)) return 'number';
    if (/^https?:\\/\\//i.test(cleaned)) return 'url';
    return 'text';
  }

  function findEnclosingContainer(el) {
    if (!state.containerSelector) return null;
    var containers = querySafe(document, state.containerSelector);
    if (containers.length === 0) return null;
    var curr = el;
    while (curr && curr.nodeType === 1) {
      if (containers.indexOf(curr) >= 0) return curr;
      curr = curr.parentElement;
    }
    return null;
  }

  function applyHighlights() {
    var oldContainers = document.querySelectorAll('.w2m-picker-container');
    for (var i = 0; i < oldContainers.length; i++) oldContainers[i].classList.remove('w2m-picker-container');
    var oldSelected = document.querySelectorAll('.w2m-picker-selected');
    for (var j = 0; j < oldSelected.length; j++) oldSelected[j].classList.remove('w2m-picker-selected');

    var containers = state.containerSelector ? querySafe(document, state.containerSelector) : [];
    for (var c = 0; c < containers.length; c++) {
      containers[c].classList.add('w2m-picker-container');
    }

    var highlights = Array.isArray(state.highlightSelectors) ? state.highlightSelectors : [];
    for (var h = 0; h < highlights.length; h++) {
      var sel = highlights[h];
      if (!sel) continue;
      if (containers.length > 0) {
        for (var ci = 0; ci < containers.length; ci++) {
          var matches = sel === ':scope' ? [containers[ci]] : querySafe(containers[ci], sel);
          for (var mi = 0; mi < matches.length; mi++) matches[mi].classList.add('w2m-picker-selected');
        }
      } else {
        var globalMatches = querySafe(document, sel);
        for (var gi = 0; gi < globalMatches.length; gi++) globalMatches[gi].classList.add('w2m-picker-selected');
      }
    }
  }

  function clearHover() {
    if (hoveredEl) {
      hoveredEl.classList.remove('w2m-picker-hover');
      hoveredEl = null;
    }
    tooltip.style.display = 'none';
  }

  document.addEventListener('mousemove', function (e) {
    var target = e.target;
    if (!target || target.nodeType !== 1 || target === tooltip || target === document.body || target === document.documentElement) {
      clearHover();
      return;
    }
    if (hoveredEl !== target) {
      if (hoveredEl) hoveredEl.classList.remove('w2m-picker-hover');
      hoveredEl = target;
      hoveredEl.classList.add('w2m-picker-hover');
    }
    var isContainerMode = state.mode === 'container';
    var containerEl = isContainerMode ? null : findEnclosingContainer(target);
    var previewSel = containerEl
      ? computeSelector(target, containerEl, false)
      : computeSelector(target, null, isContainerMode);
    var count = containerEl
      ? querySafe(document, state.containerSelector).filter(function (c) {
          return previewSel === ':scope' || querySafe(c, previewSel).length > 0;
        }).length
      : querySafe(document, previewSel).length;
    tooltip.textContent = (isContainerMode ? '[container] ' : '[field] ') + previewSel + ' (' + count + ')';
    tooltip.style.display = 'block';
    var x = Math.min(window.innerWidth - 20, Math.max(8, e.clientX + 12));
    var y = Math.min(window.innerHeight - 36, Math.max(8, e.clientY + 14));
    tooltip.style.left = x + 'px';
    tooltip.style.top = y + 'px';
  }, true);

  document.addEventListener('mouseleave', clearHover, true);

  document.addEventListener('submit', function (e) {
    e.preventDefault();
    e.stopPropagation();
  }, true);

  function isOverlayNode(el) {
    if (!el || el.nodeType !== 1) return true;
    if (el === tooltip || el.id === 'w2m-picker-tooltip') return true;
    if (typeof el.getAttribute === 'function' && el.getAttribute('data-web2mcp-picker') !== null) return true;
    return false;
  }

  function getValidParent(el) {
    if (!el) return null;
    var parent = el.parentElement;
    if (!parent || parent === document.body || parent === document.documentElement || isOverlayNode(parent)) {
      return null;
    }
    return parent;
  }

  function getFirstValidChild(el) {
    if (!el || !el.children) return null;
    for (var i = 0; i < el.children.length; i++) {
      var child = el.children[i];
      if (!child || child.nodeType !== 1 || isOverlayNode(child)) continue;
      var cTag = child.tagName ? child.tagName.toLowerCase() : '';
      if (cTag === 'style' || cTag === 'script' || cTag === 'meta' || cTag === 'link') continue;
      return child;
    }
    return null;
  }

  function highlightPickedElement(target, isContainerMode, selector, relativeSelector) {
    applyHighlights();
    if (!target || target.nodeType !== 1) return;
    if (isContainerMode) {
      var prevContainers = document.querySelectorAll('.w2m-picker-container');
      for (var i = 0; i < prevContainers.length; i++) prevContainers[i].classList.remove('w2m-picker-container');
      var matchedContainers = querySafe(document, selector);
      for (var j = 0; j < matchedContainers.length; j++) matchedContainers[j].classList.add('w2m-picker-container');
      target.classList.add('w2m-picker-container');
    } else {
      target.classList.add('w2m-picker-selected');
      var containers = state.containerSelector ? querySafe(document, state.containerSelector) : [];
      if (containers.length > 0 && relativeSelector) {
        for (var ci = 0; ci < containers.length; ci++) {
          var matches = relativeSelector === ':scope' ? [containers[ci]] : querySafe(containers[ci], relativeSelector);
          for (var mi = 0; mi < matches.length; mi++) matches[mi].classList.add('w2m-picker-selected');
        }
      }
    }
  }

  function emitSelection(target) {
    if (!target || target.nodeType !== 1 || isOverlayNode(target)) return;

    var isContainerMode = state.mode === 'container';
    var selector = computeSelector(target, null, isContainerMode);
    var containers = state.containerSelector ? querySafe(document, state.containerSelector) : [];
    var containerMatchCount = isContainerMode ? querySafe(document, selector).length : containers.length;
    var enclosing = isContainerMode ? null : findEnclosingContainer(target);
    var relativeSelector = enclosing ? computeSelector(target, enclosing, false) : selector;
    var matchCount = isContainerMode
      ? containerMatchCount
      : enclosing && containers.length > 0
        ? containers.filter(function (c) { return relativeSelector === ':scope' || querySafe(c, relativeSelector).length > 0; }).length
        : querySafe(document, selector).length;

    highlightPickedElement(target, isContainerMode, selector, relativeSelector);

    var tag = target.tagName ? target.tagName.toLowerCase() : '';
    var text = (target.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 300);
    var anchor = tag === 'a' ? target : (typeof target.closest === 'function' ? target.closest('a[href]') : null);
    var href = anchor ? (anchor.getAttribute('href') || '') : '';
    var src = target.getAttribute('src') || '';
    var inferredValueType = inferType(text, tag, href, src);
    var canExpandParent = Boolean(getValidParent(target));
    var canNarrowChild = Boolean(getFirstValidChild(target));
    var historyDepth = pickHistory.length;

    if (window.parent && window.parent !== window) {
      window.parent.postMessage({
        type: 'web2mcp:picker-select',
        mode: state.mode,
        selector: selector,
        relativeSelector: relativeSelector,
        tag: tag,
        text: text,
        href: href,
        src: src,
        matchCount: matchCount,
        containerMatchCount: containerMatchCount,
        inferredValueType: inferredValueType,
        canExpandParent: canExpandParent,
        canNarrowChild: canNarrowChild,
        historyDepth: historyDepth
      }, '*');
    }
  }

  document.addEventListener('click', function (e) {
    e.preventDefault();
    e.stopPropagation();
    if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
    var target = e.target;
    if (!target || target.nodeType !== 1 || isOverlayNode(target)) return;

    if (lastPickedEl && lastPickedEl !== target) {
      if (pickHistory.length >= MAX_PICK_HISTORY) pickHistory.shift();
      pickHistory.push(lastPickedEl);
    }
    lastPickedEl = target;
    emitSelection(target);
  }, true);

  window.addEventListener('message', function (event) {
    var data = event && event.data;
    if (!data) return;

    if (data.type === 'web2mcp:picker-nudge') {
      var direction = data.direction;
      if (direction === 'parent') {
        var nextParent = getValidParent(lastPickedEl);
        if (!nextParent) return;
        if (lastPickedEl) {
          if (pickHistory.length >= MAX_PICK_HISTORY) pickHistory.shift();
          pickHistory.push(lastPickedEl);
        }
        lastPickedEl = nextParent;
        emitSelection(nextParent);
      } else if (direction === 'child') {
        var nextChild = getFirstValidChild(lastPickedEl);
        if (!nextChild) return;
        if (lastPickedEl) {
          if (pickHistory.length >= MAX_PICK_HISTORY) pickHistory.shift();
          pickHistory.push(lastPickedEl);
        }
        lastPickedEl = nextChild;
        emitSelection(nextChild);
      } else if (direction === 'undo') {
        while (pickHistory.length > 0) {
          var prev = pickHistory.pop();
          if (prev && prev.isConnected !== false && !isOverlayNode(prev)) {
            lastPickedEl = prev;
            emitSelection(prev);
            break;
          }
        }
      }
      return;
    }

    if (data.type !== 'web2mcp:picker-config') return;
    if (data.mode === 'container' || data.mode === 'field') {
      state.mode = data.mode;
    }
    if (typeof data.containerSelector === 'string') {
      state.containerSelector = data.containerSelector.trim();
    } else if (data.containerSelector === undefined || data.containerSelector === null) {
      state.containerSelector = '';
    }
    if (Array.isArray(data.highlightSelectors)) {
      state.highlightSelectors = data.highlightSelectors.filter(function (s) { return typeof s === 'string' && s.trim().length > 0; });
    }
    applyHighlights();
  });
})();
</script>`;
}

export function sanitizePickerHtml(
  rawHtml: string,
  finalUrl: string,
): { sanitizedHtml: string; title: string } {
  const $ = cheerio.load(rawHtml);

  let fallbackTitle = finalUrl;
  try {
    fallbackTitle = new URL(finalUrl).hostname;
  } catch {
    void 0;
  }
  const title = $('title').first().text().replace(/\s+/g, ' ').trim() || fallbackTitle;

  $(STRIP_ELEMENTS_SELECTOR).remove();

  $('meta[http-equiv]').each((_, el) => {
    const equiv = ($(el).attr('http-equiv') ?? '').trim().toLowerCase();
    if (
      equiv === 'content-security-policy' ||
      equiv === 'content-security-policy-report-only' ||
      equiv === 'refresh'
    ) {
      $(el).remove();
    }
  });

  $('*').each((_, node) => {
    const el = node as Element;
    const attribs = el.attribs;
    if (!attribs) return;
    const $el = $(el);

    for (const [attrName, attrValue] of Object.entries(attribs)) {
      const lower = attrName.toLowerCase();
      if (lower.startsWith('on') || lower === 'srcdoc') {
        $el.removeAttr(attrName);
        continue;
      }
      if (URL_ATTRS.includes(lower) && isDangerousUrl(attrValue)) {
        $el.removeAttr(attrName);
        continue;
      }
      if (lower === 'style' && DANGEROUS_STYLE_RE.test(attrValue)) {
        $el.removeAttr(attrName);
      }
    }
  });

  $('link[href]').each((_, el) => {
    const $el = $(el);
    const href = $el.attr('href');
    if (!href) return;
    const resolved = resolveAgainstBase(href, finalUrl, false);
    if (resolved) {
      $el.attr('href', resolved);
    } else {
      $el.removeAttr('href');
    }
  });

  $('img[src]').each((_, el) => {
    const $el = $(el);
    const src = $el.attr('src');
    if (!src) return;
    const resolved = resolveAgainstBase(src, finalUrl, true);
    if (resolved) {
      $el.attr('src', resolved);
    } else {
      $el.removeAttr('src');
    }
  });

  $('img[srcset], source[srcset]').each((_, el) => {
    const $el = $(el);
    const srcset = $el.attr('srcset');
    if (!srcset) return;
    const resolved = resolveSrcset(srcset, finalUrl);
    if (resolved) {
      $el.attr('srcset', resolved);
    } else {
      $el.removeAttr('srcset');
    }
  });

  $('a[href]').each((_, el) => {
    const $el = $(el);
    const href = $el.attr('href');
    if (!href) return;
    const resolved = resolveAgainstBase(href, finalUrl, false);
    if (resolved) {
      $el.attr('href', resolved);
    } else {
      $el.removeAttr('href');
    }
  });

  const overlayTags = `${buildOverlayStyleTag()}\n${buildOverlayScriptTag()}`;
  if ($('body').length > 0) {
    $('body').append(overlayTags);
  } else {
    $.root().append(overlayTags);
  }

  return {
    sanitizedHtml: $.html(),
    title,
  };
}

async function fetchRawHtmlForPicker(options: {
  url: string;
  siteOrigin?: string;
  useHeadless?: boolean;
  allowLocalhost?: boolean;
  headers?: Record<string, string>;
  timeoutMs?: number;
  sessionVault?: SessionVault;
  siteId?: string;
  fetchOptions?: Partial<FetchOptions>;
}): Promise<CachedSnapshotEntry> {
  let allowedOrigin = options.siteOrigin ?? '';
  if (!allowedOrigin) {
    try {
      allowedOrigin = new URL(options.url).origin;
    } catch {
      void 0;
    }
  }

  const scopedHeaders =
    allowedOrigin && options.headers
      ? getSameOriginHeaders(options.url, allowedOrigin, options.headers)
      : undefined;

  const mergedHeaders: Record<string, string> = {
    ...(scopedHeaders ?? {}),
    ...(options.fetchOptions?.headers ?? {}),
  };

  let storageState = options.fetchOptions?.storageState;
  const isOwnPage = URL.canParse(options.url) && new URL(options.url).origin === allowedOrigin;
  if (options.sessionVault && options.siteId && isOwnPage) {
    const hasCookieHeader = Object.keys(mergedHeaders).some(
      (k) => k.toLowerCase() === 'cookie',
    );
    if (!hasCookieHeader) {
      const cookieHeader = await options.sessionVault.buildCookieHeaderForUrl(
        options.siteId,
        options.url,
      );
      if (cookieHeader) {
        mergedHeaders.cookie = cookieHeader;
      }
    }
    if (options.useHeadless && !storageState) {
      storageState = await options.sessionVault.loadSession(options.siteId);
    }
  }

  const fetched = await fetchPage(options.url, {
    ...options.fetchOptions,
    useHeadless: options.useHeadless,
    allowLocalhost: options.allowLocalhost,
    timeoutMs: options.timeoutMs ?? options.fetchOptions?.timeoutMs ?? 15000,
    headers: Object.keys(mergedHeaders).length > 0 ? mergedHeaders : undefined,
    ...(storageState ? { storageState } : {}),
  });

  if (!fetched.ok) {
    throw new Error(
      fetched.error ?? `Failed to capture picker snapshot (HTTP ${fetched.statusCode})`,
    );
  }

  const $ = cheerio.load(fetched.html);
  const title = $('title').first().text().replace(/\s+/g, ' ').trim() || fetched.url;
  const entry: CachedSnapshotEntry = {
    html: fetched.html,
    finalUrl: fetched.url,
    title,
    renderedWithHeadless: Boolean(fetched.renderedWithHeadless),
    cachedAt: Date.now(),
  };
  setCachedSnapshot(options.siteId, options.url, entry);
  return entry;
}

export async function capturePickerSnapshot(
  options: CapturePickerSnapshotOptions,
): Promise<PickerSnapshotResponse> {
  const entry = await fetchRawHtmlForPicker(options);
  const { sanitizedHtml, title } = sanitizePickerHtml(entry.html, entry.finalUrl);

  return {
    url: options.url,
    finalUrl: entry.finalUrl,
    title,
    renderedWithHeadless: entry.renderedWithHeadless,
    sanitizedHtml,
    capturedAt: new Date(entry.cachedAt).toISOString(),
  };
}

export async function previewPickerSelector(
  options: PreviewPickerSelectorOptions,
): Promise<PickerSelectorPreviewResponse> {
  const containerSelector = options.containerSelector?.trim() || undefined;
  const fieldSelector = options.fieldSelector.trim();
  const rawAttribute = options.attribute?.trim();
  const attribute =
    rawAttribute && rawAttribute.toLowerCase() !== 'text' ? rawAttribute : undefined;

  let rawHtml = options.html;
  if (rawHtml === undefined) {
    const cached = getCachedSnapshot(options.siteId, options.url, options.useHeadless);
    if (cached) {
      rawHtml = cached.html;
    } else {
      const fetched = await fetchRawHtmlForPicker(options);
      rawHtml = fetched.html;
    }
  }

  const $ = cheerio.load(rawHtml);
  let containerCount = 0;
  let matchCount = 0;
  const allValues: string[] = [];
  let firstTagName: string | undefined;

  try {
    if (containerSelector) {
      const $containers = $(containerSelector);
      containerCount = $containers.length;
      $containers.each((_, containerEl) => {
        const $container = $(containerEl);
        let $matched;
        if (fieldSelector === ':scope' || fieldSelector === '.') {
          $matched = $container;
        } else {
          $matched = findPart($, containerEl, fieldSelector);
          if ($matched.length === 0 && !fieldSelector.startsWith(':column(') && $container.is(fieldSelector)) {
            $matched = $container;
          }
        }
        if ($matched.length === 0) return;
        matchCount++;
        const $first = $matched.first();
        if (!firstTagName) {
          const node = $first[0] as Element | undefined;
          firstTagName = (node?.tagName || node?.name || '').toLowerCase() || undefined;
        }
        const raw = attribute ? ($first.attr(attribute) ?? '') : $first.text();
        const cleaned = raw.replace(/\s+/g, ' ').trim();
        if (cleaned) {
          allValues.push(cleaned);
        }
      });
    } else {
      const $matches = $(fieldSelector);
      matchCount = $matches.length;
      $matches.each((_, el) => {
        const $el = $(el);
        if (!firstTagName) {
          const node = el as Element | undefined;
          firstTagName = (node?.tagName || node?.name || '').toLowerCase() || undefined;
        }
        const raw = attribute ? ($el.attr(attribute) ?? '') : $el.text();
        const cleaned = raw.replace(/\s+/g, ' ').trim();
        if (cleaned) {
          allValues.push(cleaned);
        }
      });
    }
  } catch {
    return {
      ...(containerSelector ? { containerSelector } : {}),
      fieldSelector,
      ...(attribute ? { attribute } : {}),
      matchCount: 0,
      containerCount: 0,
      samples: [],
      inferredValueType: 'text',
    };
  }

  const samples = allValues.slice(0, 8);
  const inferredValueType = inferValueType(allValues, {
    attribute,
    tagName: firstTagName,
  });

  return {
    ...(containerSelector ? { containerSelector } : {}),
    fieldSelector,
    ...(attribute ? { attribute } : {}),
    matchCount,
    containerCount,
    samples,
    inferredValueType,
  };
}
