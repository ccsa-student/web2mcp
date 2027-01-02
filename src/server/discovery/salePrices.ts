import type { CheerioAPI } from 'cheerio';
import type { Element } from 'domhandler';
import type { FieldRecipe } from '../../shared/types.js';
import { CROSSED_OUT, currentPrice, extractReadableText, isAlikePrice, isLeafOrTextElement, oldPriceHolder, SPOKEN_ONLY_RE, unitOf } from './domTextUtils.js';
import { matchesValueType } from './fingerprint.js';

const LONGEST_UNIT = 4;
const SAVING_RE = /^\s*[-−+]|^[^\p{N}]*\b(?:sav(?:e|ed|ing|ings)|discount)\b|^[^\p{L}]*\p{N}[^\p{L}]*(?:off|saved)\W*$/iu;

export const PAYABLE_ONLY = ':not(del *, s *, strike *, .onsale *)';
export const SHOP_AMOUNT = 'span.woocommerce-Price-amount';
const UPPER_AMOUNT = `${SHOP_AMOUNT} ~ ${SHOP_AMOUNT}`;
const SHOP_VALUE = '.wc-block-components-product-price__value';
const BOXED_AMOUNT = `.price ${SHOP_AMOUNT}`;
const SHOP_PRICE = `${SHOP_AMOUNT}, del:has(${SHOP_AMOUNT}), ins:has(${SHOP_AMOUNT})`;

export function shopSelectorOf($: CheerioAPI, el: Element, root: Element): string | undefined {
  const isBoxed = $(el).closest('.price').length > 0;
  if (!isBoxed && $(el).is(SHOP_AMOUNT) && $(root).find(BOXED_AMOUNT).length > 0) return undefined;
  const amount = $(el).is(UPPER_AMOUNT) ? UPPER_AMOUNT : SHOP_AMOUNT;
  const plain = $(el).is(SHOP_VALUE) ? SHOP_VALUE : isBoxed ? `.price ${amount}` : amount;
  return $(root).find(plain + PAYABLE_ONLY)[0] === el ? plain : undefined;
}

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
      if (isSpoken && $(el).siblings(CROSSED_OUT).toArray().some(isPrice)) return true;
      if (isOld(el)) return false;
      const crossed = $(el).find(CROSSED_OUT)[0] as Element | undefined;
      if (crossed && isPrice(crossed)) {
        const holdsAmount = crossed.parent === el && $(el).find(SHOP_AMOUNT + PAYABLE_ONLY).length > 0;
        if (holdsAmount || textOf(crossed) === textOf(el)) return true;
        const held = oldPriceHolder(crossed);
        if (held !== crossed && !isOutside(held) && (el === held || $.contains(held, el))) return true;
      }
      if ($(el).is(`${SHOP_AMOUNT}, ${SHOP_VALUE}`)) return false;
      const part = isSpoken ? el : $(el).closest('ins')[0];
      const box = part?.parent as Element | undefined;
      return box !== undefined && !isOutside(box) && isLeafOrTextElement($, box) && currentPrice($, $(box)) !== undefined;
    },
  };
}

export function findPriceToPay(
  $: CheerioAPI,
  containers: Element[],
  fields: FieldRecipe[],
  first: (container: Element, selector: string) => Element | undefined,
): FieldRecipe | undefined {
  const shown = fields.filter((field) => !field.attribute);
  for (const container of containers) {
    const boxed = $(container).find(BOXED_AMOUNT + PAYABLE_ONLY);
    const amounts = boxed.length > 0 ? boxed : $(container).find(SHOP_AMOUNT + PAYABLE_ONLY);
    const amount = amounts.toArray().find((el) => !SAVING_RE.test($(el).parent().text().trim()));
    if (amount) return shown.find((field) => first(container, field.selector) === amount);
  }
  const old = shown.find((field) => field.name === 'old_price');
  const container = old && containers.find((each) => first(each, old.selector));
  if (!container) return undefined;
  const crossed = first(container, old.selector) as Element;
  const around = [crossed, ...($(crossed).parents().toArray() as Element[])];
  const held = $(container).find('*').toArray() as Element[];
  const crossedAt = held.indexOf(crossed);
  const sizeOf = (el: Element) => $(el).find('*').length;
  const oldText = extractReadableText($, $(crossed));
  const isNoPrice = (el: Element) => {
    const text = extractReadableText($, $(el));
    return SAVING_RE.test(text) || ($.contains(el, crossed) && text.includes(oldText));
  };
  const named = shown.find((field) => field.name === 'price');
  const kept = named && first(container, named.selector);
  if (kept && !isNoPrice(kept)) return undefined;
  return shown
    .flatMap((field) => {
      const el = field === old ? undefined : first(container, field.selector);
      const at = el ? held.indexOf(el) : -1;
      if (!el || at < 0 || isNoPrice(el)) return [];
      const text = extractReadableText($, $(el));
      if (field.valueType !== 'price' && !(unitOf(text).length <= LONGEST_UNIT && isAlikePrice(text, oldText))) return [];
      const apart = around.findIndex((node) => node === el || $.contains(node, el));
      const gap = at > crossedAt ? at - crossedAt - sizeOf(crossed) : crossedAt - at - sizeOf(el);
      return [{ field, apart, gap, isBefore: at < crossedAt }];
    })
    .sort((a, b) => a.apart - b.apart || a.gap - b.gap || Number(a.isBefore) - Number(b.isBefore))[0]?.field;
}
