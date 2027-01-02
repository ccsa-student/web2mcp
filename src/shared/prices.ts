import type { FieldRecipe } from './types.js';

const KRONA = ['kr', 'kr.', 'Kr', 'Kr.'];
export const CURRENCIES: Record<string, { thousands?: string; signs: string[] }> = {
  USD: { thousands: ',', signs: ['$', 'US$', 'US $'] },
  EUR: { signs: ['€'] },
  GBP: { thousands: ',', signs: ['£'] },
  CHF: { signs: [] },
  SEK: { thousands: '.', signs: KRONA },
  NOK: { thousands: '.', signs: KRONA },
  DKK: { thousands: '.', signs: KRONA },
  PLN: { thousands: '.', signs: ['zł'] },
  CZK: { thousands: '.', signs: ['Kč'] },
  JPY: { thousands: ',', signs: ['¥', '￥', '円'] },
  CNY: { thousands: ',', signs: ['¥', '￥', '元'] },
  TWD: { thousands: ',', signs: ['NT$', '元'] },
  KRW: { thousands: ',', signs: ['₩', '원'] },
  INR: { thousands: ',', signs: ['₹'] },
  BRL: { thousands: '.', signs: ['R$', 'R $'] },
  CAD: { thousands: ',', signs: ['$', 'C$', 'C $', 'CA$'] },
  AUD: { thousands: ',', signs: ['$', 'A$', 'AU$', 'AU $'] },
  TRY: { thousands: '.', signs: ['₺'] },
};
export const HOME_CURRENCIES: Record<string, string> = Object.fromEntries(
  'CA=CAD AU=AUD SE=SEK NO=NOK DK=DKK JP=JPY CN=CNY TW=TWD sv=SEK nb=NOK nn=NOK no=NOK da=DKK ja=JPY'.split(' ').map((pair) => pair.split('=')),
);

const CODE = Object.keys(CURRENCIES).join('|');
const SIGNS = [...new Set(Object.values(CURRENCIES).flatMap(({ signs }) => signs))].sort((a, b) => b.length - a.length);
const MARK = `${CODE}|${SIGNS.join('|').replace(/[$.]/g, '\\$&')}`;
const LEAD = '(?:(?:[Ff]rom|[Oo]nly|[Nn]ow|[Aa]b|[Nn]ur|[Cc]a|[Ff]ra|[Ff]rån|[Oo]d|[Vv]anaf|[Dd]ès|[Dd]esde|[AaÀà] partir de)[.:]?\\s+)?';
const DASH = '[.,][-–—−]{1,2}';
const numberAs = (name: string, sign: string) =>
  `(?<${name}>\\d{1,3}(?<${sign}>[.,'’\\s])\\d{3}(?:\\k<${sign}>\\d{3}){0,3}(?:[.,]\\d{1,2}|${DASH})?|\\d{1,2}(?:,\\d\\d){1,3},\\d{3}(?:\\.\\d{1,2})?|\\d{1,12}(?:[.,]\\d{1,2}|${DASH})?)(?!\\p{N}|[.,'’]\\p{N})`;
const PRICE = `(?:(?<before>${MARK})\\s*${numberAs('behind', 'a')}(?:\\s*(?<also>${MARK}))?|${numberAs('ahead', 'b')}\\s*(?<after>${MARK}))(?![\\p{L}\\p{N}])`;

export const PRICE_START_RE = new RegExp(`^${LEAD}${PRICE}`, 'u');
export const PRICE_FIELD_RE = new RegExp(`^${LEAD}${PRICE}[^]{0,30}$`, 'u');
export const PRICE_TEXT_RE = new RegExp(`^${LEAD}(?!(?:EUR|TRY)\\s*\\d{1,2}(?!\\p{N}|[.,'’\\s]\\p{N}|${DASH}))${PRICE}[^]{0,30}$`, 'u');
const THOUSANDS = "k|mil[al]?|tsd|tausend|t[iy]s|tusend?|tusind|duizend|bin|thousands?|grand|la(?:kh|c)s?|lpa|l(?!['’-])|t(?!-)";
const MILLIONS = 'm|mm|[mbt]n|trn|m[dn]?kr|md[rs]?|mi[ao]?|milio\\p{L}*|(?:m|b|tr)il(?:l[ioó]|j|h[ãõ]|y[ao])\\p{L}*|b|bi|ml[nd]|bln|bio\\.|mrd|cr(?:ores?|s)?';
export const MULTIPLE_RE = new RegExp(`^\\s*(?:(?:${THOUSANDS}|${MILLIONS})(?!\\p{L})|[千천万萬億亿만억])`, 'iu');
export const OTHER_CODE_RE = /(?<!\p{L})[A-Z]{2,3}(?!\p{L})/u;
export const DECIMALS_RE = /([.,])(\d{1,2}|[-–—−]{1,2})$/;

export function holdsPrices({ valueType, fingerprint: { sampleValues } }: FieldRecipe): boolean {
  if (valueType !== 'text') return valueType === 'price';
  return sampleValues.length > 0 && sampleValues.filter((text) => PRICE_TEXT_RE.test(text)).length >= sampleValues.length * 0.7;
}

export function addedPrices(fields: FieldRecipe[]): { field: FieldRecipe; amount?: string; currency?: string }[] {
  const free = (name: string) => (fields.some((field) => field.name === name) ? undefined : name);
  return fields
    .filter((field) => !field.multiple && field.transform !== 'number' && holdsPrices(field))
    .map((field) => ({ field, amount: free(`${field.name}_amount`), currency: free(`${field.name}_currency`) }));
}

export function codesOf(mark: string): string[] {
  return Object.keys(CURRENCIES).filter((code) => code === mark || CURRENCIES[code].signs.includes(mark));
}

export function readPrice(text: string): { number: string; codes: string[] } | undefined {
  const found = PRICE_START_RE.exec(text);
  if (!found) return undefined;
  const { before, behind, also, ahead, after } = found.groups!;
  const number = behind ?? ahead;
  const rest = text.slice(found[0].length);
  const mayBeTwo = before && !also && /\s/.test(number) && rest !== '';
  if (mayBeTwo || /\p{N}/u.test(rest) || MULTIPLE_RE.test(rest)) return undefined;
  const codes = [before, also, after].filter(Boolean).map(codesOf).reduce((all, some) => all.filter((code) => some.includes(code)));
  return { number, codes: codes.length > 1 && OTHER_CODE_RE.test(rest) ? [] : codes };
}

export function thousandsIn(numbers: string[]): Set<string> {
  return new Set(
    numbers.flatMap((number) => {
      const decimal = DECIMALS_RE.exec(number)?.[1];
      if (decimal) return decimal === ',' ? '.' : ',';
      return /[.,](?=\d{3}[.,])/.exec(number)?.[0] ?? [];
    }),
  );
}

export function amountOf(number: string, known: Set<string>, codes: string[]): number | undefined {
  const [, decimal, cents = ''] = DECIMALS_RE.exec(number) ?? [];
  const whole = number.replace(DECIMALS_RE, '');
  const sign = /[.,]/.exec(whole)?.[0];
  if (sign && (sign === decimal || whole.startsWith('0'))) return undefined;
  if (sign && !decimal && whole.split(sign).length === 2) {
    const signs = known.size > 0 ? known : new Set(codes.map((code) => CURRENCIES[code].thousands));
    if (signs.size !== 1 || !signs.has(sign)) return undefined;
  }
  return Number.parseFloat(`${whole.replace(/\D/g, '')}.${cents}`);
}

export function homeCurrency(language = ''): string | undefined {
  const [spoken, ...rest] = language.trim().split(/[-_]/);
  const country = rest.find((part) => part.length === 2) ?? '';
  return HOME_CURRENCIES[country.toUpperCase()] ?? HOME_CURRENCIES[spoken.toLowerCase()];
}
