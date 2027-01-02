# P8A: The field called price is the price to pay
## Intent
In a list with a sale, `price` is what the customer pays for every item, and the crossed-out price is called `old_price`. Quiet changes finds a price or rating that moved to a class with the word `regular`, unless the page shows that this is the old price.
## What is wrong today (reproduced)
- WooCommerce: with the newer markup the crossed-out price is `price` and the current one `amount`. With only some items on sale, sale items give the old price as `price`, or the others give none. Price ranges give "Price range: ..." as `price`.
- `<s>$39.00</s> $35.50` and `<del>..</del> <ins>..</ins>` in one element: `price` is `"$39.00 $35.50"`. With `strike` there is often no price at all. In Dawn the old price is called `price_2`.
- Quiet changes: `price-item--regular` and `font-regular` are skipped, because `FORMER` holds `regular`.
## Approach
1. **Reading.** An element that holds a crossed-out amount (`del`, `s`, `strike`) and beside it a short text with an amount in the same currency is read without the crossed-out part: `<s>$20</s> From $10 incl. VAT` is `From $10 incl. VAT`. The rule is in `extractReadableText`, so discovery, runs and quiet changes agree; exported servers get it in their copy.
2. **Finding fields.** The crossed-out element itself becomes the field `old_price` (never required, as a sale ends). Parts that only repeat what the price box says are left out. A selector for a current price that could hit a crossed-out one gets `:not(del *, s *, strike *)`. WooCommerce marks every amount with the class `woocommerce-Price-amount`. There the box, its spoken notes and the dash of a range are left out, and `price` is the first amount that is not crossed out. The upper end of a range is an amount that follows another one in the same box.
3. **Quiet changes.** `regular` alone no longer means "old". It does only where some item of the page shows beside it a lower amount of the same unit under a class for a sale or current price (`sale`, `special`, `current`, `now`, `discount`, `reduced`). A fee, deposit or instalment says nothing about the price beside it.

Why not otherwise: renaming fields afterwards fails where only some items are on sale, since one selector then reads both prices. CSS alone cannot select the bare text in `<s>$39</s> $35`. A rule at run time that depends on the field's name breaks when a user renames it.

All code below was tried in a copy of this commit: the full suite and the repair benchmark were as good as before.
## Step 1: tests first
### New file `tests/sale-prices.test.ts`
```ts
import * as cheerio from 'cheerio';
import type { Element } from 'domhandler';
import { describe, expect, it } from 'vitest';
import { extractListFields } from '../src/server/discovery/domFieldExtractor.js';
import { extractToolData } from '../src/server/healing/contractValidator.js';
import type { ToolSpec } from '../src/shared/types.js';

const PAGE = 'https://shop.example/things';
const ALL = Array.from({ length: 12 }, (_, n) => n);
type Markup = (now: string, old?: string, n?: number) => string;
const usd = (amount: number) => `$${amount.toFixed(2)}`;
const nowOf = (n: number) => 15.5 + n * 10;
const oldOf = (n: number) => 19 + n * 10;

const wooAmount = (price: string) =>
  `<span class="woocommerce-Price-amount amount"><bdi><span class="woocommerce-Price-currencySymbol">${price[0]}</span>${price.slice(1)}</bdi></span>`;
const spoken = (text: string) => `<span class="screen-reader-text">${text}</span>`;
const hidden = (text: string) => `<span class="visually-hidden visually-hidden--inline">${text}</span>`;
const bare = (tag: string): Markup => (now, old) => `<div class="price">${old ? `<${tag}>${old}</${tag}> ` : ''}${now}</div>`;

const wooOld: Markup = (now, old) =>
  `<span class="price">${old ? `<del>${wooAmount(old)}</del> <ins>${wooAmount(now)}</ins>` : wooAmount(now)}</span>`;
const wooNew: Markup = (now, old) =>
  old
    ? `<span class="price"><del aria-hidden="true">${wooAmount(old)}</del> ${spoken(`Original price was: ${old}.`)}<ins aria-hidden="true">${wooAmount(now)}</ins>${spoken(`Current price is: ${now}.`)}</span>`
    : wooOld(now);
const withSuffix = (markup: Markup, suffix: string): Markup => (now, old) => markup(now, old).replace(/<\/span>$/, ` ${suffix}</span>`);
const TAX = '<small class="woocommerce-price-suffix">incl. VAT</small>';
const dawn: Markup = (now, old = '') =>
  `<div class="price"><div class="price__container"><div class="price__regular">${hidden('Regular price')}<span class="price-item price-item--regular">${now}</span></div><div class="price__sale">${hidden('Regular price')}<span><s class="price-item price-item--regular">${old}</s></span>${hidden('Sale price')}<span class="price-item price-item--sale price-item--last">${now}</span></div></div></div>`;

const MARKUPS: [string, Markup][] = [
  ['WooCommerce without notes for screen readers', wooOld],
  ['WooCommerce with notes for screen readers', wooNew],
  ['the product grid of WooCommerce', (now, old) => `<div class="wc-block-grid__product-price">${wooNew(now, old).replaceAll('span class="price"', 'div class="price"').replace(/span>$/, 'div>')}</div>`],
  ['WooCommerce with a tax note', withSuffix(wooOld, TAX)],
  ['WooCommerce with notes for screen readers and a tax note', withSuffix(wooNew, TAX)],
  ['WooCommerce subscriptions', withSuffix(wooNew, '<span class="subscription-details"> / month</span>')],
  ['Dawn of Shopify', dawn],
  ['del and ins', (now, old) => `<p class="price">${old ? `<del>${old}</del> <ins>${now}</ins>` : now}</p>`],
  ['del and ins, each with a note for screen readers', (now, old) => `<div class="price">${old ? `${hidden('Old price')}<del>${old}</del> ${hidden('New price')}<ins>${now}</ins>` : now}</div>`],
  ['s before a bare price', bare('s')],
  ['strike before a bare price', bare('strike')],
  ['strike and strong', (now, old) => `<div class="price">${old ? `<strike><span>${old}</span></strike> ` : ''}<strong>${now}</strong></div>`],
];

const pageOf = (markup: Markup, isOnSale: (n: number) => boolean) =>
  `<!doctype html><html><head><title>Things</title></head><body><main><ul>${ALL.map(
    (n) => `<li><h3><a href="/p/${n}">Thing ${n}</a></h3>${markup(usd(nowOf(n)), isOnSale(n) ? usd(oldOf(n)) : undefined, n)}</li>`,
  ).join('')}</ul></main></body></html>`;

function fieldsOf(html: string): ToolSpec['fields'] {
  const $ = cheerio.load(html);
  return extractListFields($, $('li').toArray() as Element[]);
}

function read(html: string, fields = fieldsOf(html)): Record<string, unknown>[] {
  const tool: ToolSpec = {
    id: 'tool', name: 'list_items', description: 'items', kind: 'collection', method: 'GET', urlTemplate: PAGE,
    containerSelector: 'li', minItems: 1, params: [], fields,
  };
  return extractToolData(html, tool, PAGE, {}).items.map(({ title, url, ...rest }) => rest);
}

describe.each(MARKUPS)('the price in a list with %s', (_, markup) => {
  it.each<[string, (n: number) => boolean]>([
    ['every item', () => true],
    ['every second item, the first one too,', (n) => n % 2 === 0],
    ['every second item, but not the first,', (n) => n % 2 === 1],
    ['every third item', (n) => n % 3 === 2],
    ['only the last item', (n) => n === ALL.length - 1],
    ['no item', () => false],
  ])('is the one to pay, with %s on sale', (_sale, isOnSale) => {
    const items = read(pageOf(markup, isOnSale));
    const hasOld = items.some((item) => 'old_price' in item);
    expect(items).toEqual(ALL.map((n) => ({ price: usd(nowOf(n)), ...(hasOld && isOnSale(n) ? { old_price: usd(oldOf(n)) } : {}) })));
  });

  it('stands beside an old price that may be missing once the sale ends', () => {
    const old = fieldsOf(pageOf(markup, () => true)).find(({ name }) => name === 'old_price');
    expect(old?.required).toBe(false);
  });

  it('stays the one to pay when a sale begins or ends after the tool was made', () => {
    const none = pageOf(markup, () => false);
    const some = pageOf(markup, (n) => n % 2 === 0);
    expect(read(some, fieldsOf(none)).map(({ price }) => price)).toEqual(ALL.map((n) => usd(nowOf(n))));
    expect(read(none, fieldsOf(some)).map(({ price }) => price)).toEqual(ALL.map((n) => usd(nowOf(n))));
  });
});

describe('another list', () => {
  it('has words beside the price, which stay with it', () => {
    const from: Markup = (now, old) => `<div class="price">${old ? `<s>Was ${old}</s> ` : ''}From ${now} <small>incl. VAT</small></div>`;
    const items = read(pageOf(from, (n) => n % 2 === 0));
    expect(items.slice(1, 3)).toEqual([{ price: 'From $25.50 incl. VAT' }, { price: 'From $35.50 incl. VAT', old_price: 'Was $39.00' }]);
  });

  it('has a badge beside a bare price, and keeps the price of every item', () => {
    const badge: Markup = (now, old) => `<div class="price">${old ? `<s>${old}</s> ${now} <span class="badge">-10%</span>` : now}</div>`;
    const items = read(pageOf(badge, (n) => n % 2 === 0));
    expect(items.map(({ price }) => price)).toEqual(ALL.map((n) => (n % 2 ? usd(nowOf(n)) : `${usd(nowOf(n))} -10%`)));
  });

  it.each<[string, (n: number) => boolean, (n: number) => boolean]>([
    ['every item', () => true, () => false],
    ['every second item, and a sale for the others', (n) => n % 2 === 0, (n) => n % 2 === 1],
    ['every third item, after simple and sale ones', (n) => n % 3 === 2, (n) => n % 3 === 1],
    ['three of twelve items, next to three on sale', (n) => n % 4 === 0, (n) => n % 4 === 1],
    ['only the first item, next to six on sale', (n) => n === 0, (n) => n % 2 === 1],
  ])('has a range of WooCommerce prices for %s, which starts at the price', (_, isRange, isOnSale) => {
    const topOf = (n: number) => usd(nowOf(n) + 99);
    const range = (now: string, top: string) =>
      `<span class="price">${wooAmount(now)} <span aria-hidden="true">&ndash;</span> ${wooAmount(top)} ${spoken(`Price range: ${now} through ${top}`)}</span>`;
    const items = read(pageOf((now, old, n = 0) => (isRange(n) ? range(now, topOf(n)) : wooNew(now, old)), isOnSale));
    const some = (name: string) => items.some((item) => name in item);
    const oldIf = (n: number) => (some('old_price') && isOnSale(n) ? { old_price: usd(oldOf(n)) } : {});
    const topIf = (n: number) => (some('amount') && isRange(n) ? { amount: topOf(n) } : {});
    expect(items).toEqual(ALL.map((n) => ({ price: usd(nowOf(n)), ...oldIf(n), ...topIf(n) })));
  });

  it('has both prices of an item under one class, without a box around them', () => {
    const both: Markup = (now, old) => `${old ? `<s><span class="amount">${old}</span></s> ` : ''}<span class="amount">${now}</span>`;
    const items = read(pageOf(both, (n) => n % 2 === 0));
    expect(items.slice(1, 3)).toEqual([{ price: '$25.50' }, { price: '$35.50', old_price: '$39.00' }]);
  });

  it('has an old price with a compare-at class', () => {
    const items = read(pageOf((now, old) => `<div><span class="compare-at-price">${old}</span><span class="price">${now}</span></div>`, () => true));
    expect(items[1]).toEqual({ price: '$25.50', old_price: '$29.00' });
  });

  it('keeps crossed-out texts that are no prices', () => {
    const town = (n: number) => `<span class="city">Town ${n}</span>`;
    const html = `<ul>${ALL.map((n) => `<li><h3>Day ${n}</h3>${n % 2 ? town(n) : `<s>${town(n)}</s>`} <s><span class="hour">${n + 1} pm</span></s></li>`).join('')}</ul>`;
    expect(read(html)).toEqual(ALL.map((n) => ({ location: `Town ${n}`, hour: `${n + 1} pm` })));
  });
});
```
### `tests/field-names.test.ts`
In the test `is never the name of the shop system`, replace the two `expect` lines by `expect(rest).toEqual({ price: '$2.50', old_price: '$32.00' });`.
In the table row `its class when the first label names only a piece of it`, replace `{ price: 'Original price was: $25 $22' }` by `{ price: '$22' }`.
### `tests/export-parity.test.ts`, in the table of `An exported server reads pages as the app does`, before `['text that is no date', ...`
```ts
    ['the price to pay beside a crossed-out one', '<p><del>$20</del> <i class="sr-only">was $20</i> <ins>$15</ins></p>', field('p', {}), '$15'],
    ['the price to pay without the label of the crossed-out one', '<p>RRP: <s>$20</s> $15</p>', field('p', {}), '$15'],
    ['words beside the price to pay', '<p><s>$20</s> From $15 <small>incl. VAT</small></p>', field('p', {}), 'From $15 incl. VAT'],
    ['a currency in letters beside the price to pay', '<p><s>29 kr</s> 25 kr inkl. moms</p>', field('p', {}), '25 kr inkl. moms'],
    ['a crossed-out price within a sentence', '<p>Now $15 (was <s>$20</s>)</p>', field('p', {}), 'Now $15 (was $20)'],
    ['a crossed-out version in a title', '<p>Thing 7 <s>v1</s> v2</p>', field('p', {}), 'Thing 7 v1 v2'],
    ['a crossed-out price beside another text', '<p><s>$20</s> Sold out until 2027</p>', field('p', {}), '$20 Sold out until 2027'],
```
### `tests/quiet-changes.test.ts`
In the first table of `ordinary change raises no alarm`, before `['a sale that gets milder, beside the lowest price', ...`:
```ts
    [
      'a sale with the old price under a class for the regular one, in a part of the list',
      shop(),
      shop({
        price: (amount, at) =>
          at % 10 < 6
            ? `<span class="price">${usd(amount)}</span>`
            : `<span class="regular-price">${usd(amount)}</span>${at % 10 === 9 ? `<span class="sale-price">${usd(amount * 0.8)}</span>` : ''}`,
      }),
    ],
```
In the first table of `a quiet change that the page explains is repaired`, before `['another text in the place of the title', retitled]`:
```ts
    [
      'every second price under the class of the current price in Shopify themes',
      { price: (amount, at) => `<span class="${at % 2 ? 'price-item price-item--regular' : 'price'}">${usd(amount)}</span>` },
    ],
    ['a rating under a font class', { rating: (stars) => `<div class="font-regular">${stars}</div>` }],
```
### Run
```
export UNLATCH_HEADLESS_NO_SANDBOX=true UNLATCH_BROWSER_PATH=/opt/pw-browsers/chromium
npx vitest run tests/sale-prices.test.ts tests/field-names.test.ts tests/quiet-changes.test.ts tests/export-parity.test.ts --maxWorkers=2 --minWorkers=1
```
Before the change: 97 failed, 343 passed. The failures are 89 in `sale-prices`, 2 in `field-names`, 4 in `export-parity`, and the 2 new repairs in `quiet-changes`. The new sale case in `quiet-changes` and the three parity rows that are read whole pass before and after.
## Step 2: `src/server/discovery/domTextUtils.ts`
- Above `const COPY_HELPER_RE` add the lines `export const CROSSED_OUT = 'del, s, strike';` and `const LONGEST_PRICE = 60;`, and put `export` before `const SPOKEN_ONLY_RE`.
- Directly above `export function extractReadableText` add:
```ts
export const unitOf = (text: string): string => text.toLowerCase().replace(/[\d\s.,:]+/g, '');

export function currentPrice($: CheerioAPI, $el: Cheerio<AnyNode>): string | undefined {
  const $old = $el.find(CROSSED_OUT).first();
  const old = $old.text();
  const lead = $old[0]?.prev;
  if (!/\d/.test(old) || (lead?.type === 'text' && /[\p{L}(]\s*$/u.test(lead.data))) return undefined;
  const parts: string[] = [];
  for (const node of $el.toArray()) collectNodeTextWithBreaks(node, parts, (el) => isAside(el) || $(el).is(CROSSED_OUT));
  const label = lead?.type === 'text' && lead.data.trim() ? lead.data : $el.children().first().text();
  const text = withoutLabel(parts.join(''), label);
  const sign = /\p{Sc}/u.exec(old)?.[0];
  const unit = unitOf(old);
  const isAlike = sign ? text.includes(sign) : unitOf(text) === unit || (/^\p{L}{2,4}$/u.test(unit) && text.toLowerCase().split(/[\d\s.,:]+/).includes(unit));
  return /\d/.test(text) && isAlike && text.length <= LONGEST_PRICE ? text : undefined;
}
```
- In `extractReadableText`, directly before `const read = (isLeftOut?: ...`, add the lines `const price = currentPrice($, $target);` and `if (price) return price;`.
- In `INLINE_TAGS` add `strike` after ` s `.
- In `isLeafOrTextElement`, in the filter that gives `childBlockTags`, replace the last `return`:
```ts
      const isNote = SPOKEN_ONLY_RE.test(c.attribs.class ?? '') && $(c).siblings(CROSSED_OUT).length > 0;
      return !INLINE_TAGS.has(t) && !isNote && $(c).text().trim() !== '';
```
- In `OLD_PRICE_TOKENS` add `'compare'` after `'before'`.
## Step 3: list fields
### New file `src/server/discovery/salePrices.ts`
```ts
import type { CheerioAPI } from 'cheerio';
import type { Element } from 'domhandler';
import { CROSSED_OUT, currentPrice, SPOKEN_ONLY_RE, unitOf } from './domTextUtils.js';
import { matchesValueType } from './fingerprint.js';

const LONGEST_UNIT = 4;

export const NOT_CROSSED_OUT = ':not(del *, s *, strike *)';
export const SHOP_AMOUNT = 'span.woocommerce-Price-amount';
export const UPPER_AMOUNT = `${SHOP_AMOUNT} ~ ${SHOP_AMOUNT}`;
const SHOP_PRICE = `${SHOP_AMOUNT}, del:has(${SHOP_AMOUNT}), ins:has(${SHOP_AMOUNT})`;

export function readSalePrices($: CheerioAPI, isOutside: (el: Element) => boolean) {
  if ($(`${CROSSED_OUT}, ${SHOP_AMOUNT}`).length === 0) return { isOld: () => false, isRepeated: () => false };
  const textOf = (el: Element) => $(el).text().replace(/\s+/g, ' ').trim();
  const isPrice = (crossed?: Element): boolean => {
    if (!crossed) return false;
    const text = textOf(crossed);
    const named = $(crossed).closest('[class*="price" i]')[0] as Element | undefined;
    const isNamed = named !== undefined && !isOutside(named);
    if (!text) return isNamed;
    return /\d/.test(text) && unitOf(text).length <= LONGEST_UNIT && (isNamed || matchesValueType(text, 'price'));
  };
  const isOld = (el: Element) => $(el).is(CROSSED_OUT) && isPrice(el);

  return {
    isOld,
    isRepeated(el: Element): boolean {
      const $above = $(el).parent();
      if ($above.closest(SHOP_AMOUNT).length > 0 || isPrice($above.closest(CROSSED_OUT)[0] as Element | undefined)) return true;
      const isSpoken = SPOKEN_ONLY_RE.test(el.attribs.class ?? '');
      if ((isSpoken || !/[\p{L}\p{N}]/u.test(textOf(el))) && $(el).siblings(SHOP_PRICE).length > 0) return true;
      if (isOld(el)) return false;
      const crossed = $(el).find(CROSSED_OUT)[0] as Element | undefined;
      if (crossed && isPrice(crossed)) {
        const holdsAmount = crossed.parent === el && $(el).find(SHOP_AMOUNT + NOT_CROSSED_OUT).length > 0;
        if (holdsAmount || textOf(crossed) === textOf(el)) return true;
      }
      if ($(el).is(SHOP_AMOUNT)) return false;
      const part = isSpoken ? el : $(el).closest('ins')[0];
      const box = part?.parent as Element | undefined;
      return box !== undefined && !isOutside(box) && currentPrice($, $(box)) !== undefined;
    },
  };
}
```
### `src/server/discovery/domFieldExtractor.ts`
Import `CROSSED_OUT` from `./domTextUtils.js` (after `chooseFieldName`), and after the import from `./fingerprint.js` add `import { NOT_CROSSED_OUT, readSalePrices, SHOP_AMOUNT, UPPER_AMOUNT } from './salePrices.js';`. Above `const PART_TAGS` add `const USUAL_PRICE_LENGTH = 6;`. All other edits are in `extractListFields`.
- Before `const every = Math.max(1, ...` add `const salePrices = readSalePrices($, (el) => isContainer.has(el) || holdsContainer(el));`.
- In the filter of `parts`, replace `if (helpers.has(el)) return false;` by the two lines `if (helpers.has(el) || salePrices.isRepeated(el)) return false;` and `if (salePrices.isOld(el)) return true;`.
- In `sortKeys`, replace `length: txt.length` by `length: $(el).is(SHOP_AMOUNT) ? USUAL_PRICE_LENGTH : txt.length`.
- Replace everything from the line `for (const el of descendants) {` to the line `const isRare = ...`, both included, by this (the whole stretch, unchanged lines too):
```ts
  const notCrossedOut = (selector: string, el: Element) => {
    const isCrossedOut = (container: Element) => $(first(container, selector)).parent().closest(CROSSED_OUT).length > 0;
    if (salePrices.isOld(el) || !($(el).is(SHOP_AMOUNT) || containers.some(isCrossedOut))) return selector;
    const current = selector + NOT_CROSSED_OUT;
    return containers.every((container) => !first(container, selector) || first(container, current)) ? current : selector;
  };

  for (const el of descendants) {
    const isOld = salePrices.isOld(el);
    if (!isOld && !isLeafOrTextElement($, el)) continue;

    const tag = getElementTag(el);
    const { root, reach } = rootOf.get(el) as ItemRoot;
    const plain = isOld ? tag : $(el).is(UPPER_AMOUNT) ? UPPER_AMOUNT : SHOP_AMOUNT;
    const isFirst = $(root).find(isOld ? tag : plain + NOT_CROSSED_OUT)[0] === el;
    const ownSelector = el === root ? '' : isFirst ? plain : buildCleanSelector($, el, root);
    if (!ownSelector && el !== root) continue;
    const narrow = notCrossedOut(plainest((reach + ownSelector).trim(), el), el);
    const isNew = !usedSelectors.has(`${narrow}|text`) && tag !== 'img';
    const isRare = isNew && !isOld && el !== root && held(narrow) >= containers.length * 0.4 && held(narrow) < containers.length * 0.9;
```
- The lines after it (`parent`, `wider`, `keepsChoice`) stay. Replace the line `let selector = wider.find(...) ?? narrow;` by these two: `const wide = wider.find((each) => held(each) > held(narrow) && keepsChoice(each));` and `let selector = wide ? notCrossedOut(wide, el) : narrow;`.
- In `fallbacksOf`, replace `.map((sel) => reach + sel)` by `.map((sel) => notCrossedOut(reach + sel, el))`.
- In `if (coverage < 0.4) {`, append `.map((sel) => notCrossedOut(sel, el))` to the value of `const retryCandidates`. Without this, the upper end of a few ranges reads the old price of sale items.
- In `const name = chooseFieldName(tokens, ...)`, put `isOld ? freeName('old_price', usedNames) : ` before `chooseFieldName`, and add the line `usedNames.add(name);` below it.
- In the `fields.push` right after it: `required: !isOld && coverage >= 0.85 && fields.length < 5,`. After that `push`, in the line `if (!attr) made.set(...)`, write `asked` instead of `asked: toSnakeCase(...) || names.beside || valueType`, and add above it `const asked = isOld ? name : toSnakeCase(explicitHint ?? '') || names.beside || valueType;`.
- In the function `wraps`, replace the line `const inside = ...`. The box must not be dropped because of the old price: with `<s>$20</s> $15 <span>-10%</span>` only the box reads the $15, on sale or not.
```ts
    const isPart = (other: FieldRecipe) => other !== field && made.has(other) && !salePrices.isOld(made.get(other)!.el);
    const inside = fields.filter((other) => isPart(other) && $.contains(whole, first(firstContainer, other.selector)));
```
- In the loop `for (const field of fields)` after the function `rename`, replace the line `if (!asked || ...) continue;`. A dropped box frees the name `price`, and the current price may be waiting as `amount`:
```ts
    const isStandIn = field.name.replace(/_\d+$/, '') === asked || (field.name === 'amount' && asked === 'price');
    if (!asked || usedNames.has(asked) || !isStandIn) continue;
```
`notCrossedOut` adds `:not(...)` to every WooCommerce amount, so that a tool made before a sale does not silently return the old price once it begins.
## Step 4: `src/server/healing/quietChange.ts`
- Import `{ CROSSED_OUT, extractReadableText, unitOf }` from `../discovery/domTextUtils.js` and delete the local `unitOf`.
- Take `regular|` out of `FORMER` (keep the rest, `compare` too) and add below it `const REGULAR = /(^|[^a-z])regular($|[^a-z])/;`. Add `isRegular: boolean;` and `isCurrent: boolean;` to `Spot` after `isFormer`, and `const CURRENT = /(^|[^a-z])(sale|special|current|now|discount(ed)?|reduced)($|[^a-z])/;` below `REGULAR`.
- Replace `const namesFormer = ...`:
```ts
const says = (words: RegExp) => (name: string): boolean => words.test(name.replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase());
const namesFormer = says(FORMER);
const namesRegular = says(REGULAR);
const namesCurrent = says(CURRENT);
```
- In `spotsIn` of `htmlReader`, replace the two lines from `const isFormer` on:
```ts
        const classes = own.flatMap(getElementClasses);
        const isFormer = $(el).closest(CROSSED_OUT).length > 0 || classes.some(namesFormer);
        return [{ text, place: `${placeOf(el, root)}${attribute ? `@${attribute}` : ''}`, isFormer, isRegular: classes.some(namesRegular), isCurrent: classes.some(namesCurrent), recipe }];
```
- In `jsonReader` (a key such as `regular_price` stays an old price), replace `isFormer: namesFormer(path),` by the two lines `isFormer: namesFormer(path) || namesRegular(path),` `isRegular: false,` and `isCurrent: false,`.
- Above `function lostValues` add:
```ts
function marksOldPrices(field: FieldRecipe, rows: Row[]): boolean {
  return rows.some((row) => {
    const spots = row.spots(field).filter(({ text, isFormer }) => !isFormer && /\d/.test(text) && unitOf(text) !== '');
    const isLower = (text: string, than: string): boolean => unitOf(text) === unitOf(than) && amountOf(text) < amountOf(than);
    return spots.some((regular) => regular.isRegular && spots.some(({ text, isCurrent }) => isCurrent && isLower(text, regular.text)));
  });
}
```
- As the first lines of `lostValues` add `let isRegularOld: boolean | undefined;` and `const isOld = ({ isFormer, isRegular }: Spot): boolean => isFormer || (isRegular && (isRegularOld ??= marksOldPrices(field, rows)));`.
- In `const spots = all.filter(...)` of `lostValues`, replace `!(spot.isFormer && isAmount(field, known))` by `!(isAmount(field, known) && isOld(spot))`.
## Step 5: `src/server/export/portableExporter.ts`
The code is inside a template string, so backslashes are doubled exactly as shown. Above `function readableText($el)`:
```js
function isCurrentPrice(text, $old) {
  const old = $old.text();
  const lead = $old[0]?.prev;
  if (!/\\d/.test(old) || (lead?.type === 'text' && /[\\p{L}(]\\s*$/u.test(lead.data))) return false;
  const unitsIn = (price) => price.toLowerCase().split(/[\\d\\s.,:]+/);
  const sign = /\\p{Sc}/u.exec(old)?.[0];
  const unit = unitsIn(old).join('');
  const isAlike = sign ? text.includes(sign) : unitsIn(text).join('') === unit || (/^\\p{L}{2,4}$/u.test(unit) && unitsIn(text).includes(unit));
  return /\\d/.test(text) && isAlike && text.length <= 60;
}
```
In `readableText`, before `const shown = without(isAside);`:
```js
  const $old = $el.find('del, s, strike').first();
  const label = $old[0]?.prev?.type === 'text' ? $old[0].prev.data.replace(/\\s+/g, ' ').trim() : '';
  const beside = $old.length > 0 ? without((el) => isAside(el) || /^(?:del|s|strike)$/.test(el.name)).replace(/\\s+/g, ' ').trim() : '';
  const price = label.endsWith(':') && beside.startsWith(label) ? beside.slice(label.length).trim() : beside;
  if (isCurrentPrice(price, $old)) return price;
```
## Step 6: `README.md`
In the bullet that starts with "Names each field after what the page says about its value", insert before its last sentence ("A tool saved earlier keeps its field names until you refresh the site."):
> In a list with a sale, `price` is what you pay for each item, and the crossed-out price is called `old_price`. An item that is not on sale has no `old_price`.

No Studio or CLI text changes.
## Must keep working, must not change
- Lists without a crossed-out price keep their fields, names and selectors. The only exceptions are in WooCommerce: the added `:not(...)`, and a price range, where `price` is now always the lower amount and `amount` the upper one. Fewer than 40% ranges in a list give no `amount`.
- Crossed-out texts that are no prices (a finished task, a changed time) are fields as before.
- Read whole, as today: a crossed-out amount without a second one in its currency (`$20 Sold out until 2027`), one that follows a word or a bracket (`Now $15 (was $20)`, `cut from $20 to $15`), texts of more than 60 characters, and a title with a crossed-out version (`Thing 7 v1 v2`).
- Words beside the price stay with it where the price has no element of its own: `From $10`, `$10 incl. VAT`. Only a label with a colon before the crossed-out price goes: `RRP: <s>$20</s> $15` is `$15`.
- Sold-out items, sales and the end of a sale raise no quiet warning. Stored tools keep their fields and selectors until the site is refreshed.
## WooCommerce parts named by their markup
The price block draws the price of a simple item and the current price of a sale item under `wc-block-components-product-price__value`, so that class is the selector. A spoken label beside a crossed-out price is no field. An amount inside an element with the class `price` is selected through it, so that a saving badge before the price is never read as the price.
## Left out on purpose
- Old prices told apart only by class, without `del`, `s` or `strike`: `regular-price` beside `sale-price`, Tailwind's `line-through`, Magento's `special-price`, BigCommerce's `price--rrp`.
- `<s>20,00 €</s> <span>10,00 €</span>` with no class on the `span`: right, but called `field_1`, as today (see the item on prices of other countries).
- `old_price` is offered only if at least 40% of the items are on sale, one of the five sampled items among them. In a table the column gives the price to pay, without a second field.
- Outside WooCommerce: a tool made before a sale, when `<s>` with the same class and tag then comes before the price, without a box around both.
- WooCommerce add-ons that print `<span class="amount">Free!</span>`: the word is in `amount`.
- A saving or a unit price beside the current price, bare or in `span.current`: `<s>$20</s> $15 <span class="save">Save $5</span>` (or `class="unit"`, `$0.50/kg`). That element still gets the name `price`, as today. The box with a bare price is `price_2`: `$15 Save $5`.
- A badge beside a bare price stays in `price` (`$15 -10%`), as today. With two such elements on only some items, no field has the bare price, as today.
- A label without a colon in an element of its own (`<span>Was</span> <s>$20</s> $15`) is read as `Was $15`.
- A shop that drops the price of sold-out items and keeps only a class `regular-price`, with no sale on the page: the tool may follow that value.
- A sale whose current price has a class that says nothing (`regular-price` beside a lower bare `price`), with no crossed-out element or word: the page does not show which price is old, so a field may follow the `regular` one.
## Done when
1. The command of step 1 gives 440 passed.
2. `npm run typecheck` passes, and after `npm run build` and with the two variables: `npx vitest run no-comments list-fields discovery table-columns healing answer-trust benchmark-repair export-security drift-lab quiet --maxWorkers=2 --minWorkers=1` passes (the words pick the test files by name).
3. `npm run benchmark:repair` gives: noticed 42, missed 1; repaired rightly 27, in part 10, wrongly 1; only warned 3; failed honestly 1; left alone 23, false alarms 1; said ok with wrong or incomplete data: 15.
4. `git status --short` shows only `README.md`, the five source files and four test files named above (one new each: `salePrices.ts`, `sale-prices.test.ts`), and this plan.
