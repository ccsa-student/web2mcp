import type { FieldRecipe } from '../../shared/types.js';

export const MONTHS = [
  'jan jän janv ene gen januar jänner janvier enero gennaio janeiro januari',
  'feb fév févr fevr fev februar février fevrier febrero febbraio fevereiro februari',
  'mar mär mrz mrt märz mars marzo março maart',
  'apr avr abr april avril abril aprile',
  'mai mag mei mayo maggio maio',
  'jun juin giu juni junio giugno junho',
  'jul juil lug juli juillet julio luglio julho',
  'aug ago août aout august agosto augustus',
  'sep sept set sett september septembre septiembre setiembre settembre setembro',
  'okt oct ott out oktober octobre octubre ottobre outubro',
  'nov november novembre noviembre novembro',
  'dez déc dec dic dezember décembre decembre diciembre dicembre dezembro december',
].map((names) => names.split(' '));

const DAY = '(\\d{1,2})(?:\\. ?|(?:er|\\.?º)? )(?:de )?';
const MONTH_AND_YEAR = `(${MONTHS.flat().join('|')})\\.?,? (?:del? )?(\\d{4})`;
const DOTTED_DATE = '\\d{1,2}\\. ?\\d{1,2}\\. ?\\d{4}';

export const OTHER_DATE = `${DAY}${MONTH_AND_YEAR}|${DOTTED_DATE}`;
export const OTHER_DATE_WITHIN = `(?:mar\\.? )?${DAY}${MONTH_AND_YEAR}|${DOTTED_DATE}|(?=[a-zà-ÿ]{4}|mai|mei)${MONTH_AND_YEAR}`;
export const NAMED_DATE_RE = new RegExp(`(?:${DAY})?${MONTH_AND_YEAR}$`, 'i');
export const NUMERIC_DATE_RE = /^(\d{1,2})(?:[/-]|\. ?)(\d{1,2})(?:[/-]|\. ?)(\d{4})$/;

export interface WrittenDate {
  column: string;
  text: string;
  language?: string;
  write(date: string): void;
}

function isoDate(year: string, month: number, day: number): string | undefined {
  const date = new Date(Date.UTC(Number(year), month - 1, day));
  const isReal = date.getUTCMonth() === month - 1 && Number(year) >= 1990 && Number(year) <= 2100;
  return isReal ? date.toISOString().slice(0, 10) : undefined;
}

export function readNamedDate(text: string): string | undefined {
  const [, day = '1', name, year] = NAMED_DATE_RE.exec(text)!;
  return isoDate(year, MONTHS.findIndex((names) => names.includes(name.toLowerCase())) + 1, Number(day));
}

function isDayFirstIn(language = ''): boolean | undefined {
  try {
    const tag = language.trim().replace(/_/g, '-');
    const format = new Intl.DateTimeFormat(tag);
    if (Intl.DateTimeFormat.supportedLocalesOf(tag).length === 0 || format.resolvedOptions().locale === 'en') return undefined;
    const first = format.formatToParts(0).find(({ type }) => type !== 'literal')?.type;
    return first === 'day' || (first === 'month' ? false : undefined);
  } catch {
    return undefined;
  }
}

function isDayFirst(dates: WrittenDate[]): boolean | undefined {
  const parts = dates.map(({ text }) => NUMERIC_DATE_RE.exec(text)!.slice(1).map(Number));
  const hasLateDay = (day: number, month: number) => parts.some((part) => part[day] > 12 && part[month] <= 12);
  const [dayFirst, monthFirst] = [hasLateDay(0, 1), hasLateDay(1, 0)];
  if (dayFirst || monthFirst) return dayFirst && monthFirst ? undefined : dayFirst;
  return dates.some(({ text }) => text.includes('.')) || isDayFirstIn(dates[0].language);
}

export function settleDates(dates: WrittenDate[]): void {
  for (const column of new Set(dates.map((date) => date.column))) {
    const inColumn = dates.filter((date) => date.column === column);
    const dayFirst = isDayFirst(inColumn);
    for (const { text, write } of inColumn) {
      const [, first, second, year] = NUMERIC_DATE_RE.exec(text)!;
      const [day, month] = dayFirst ? [first, second] : [second, first];
      write(dayFirst === undefined ? text : (isoDate(year, Number(month), Number(day)) ?? text));
    }
  }
}

export function settleDatesOf(records: Record<string, unknown>[], fields: FieldRecipe[], language?: string): WrittenDate[] {
  const dates = fields
    .filter(({ transform }) => transform === 'date')
    .flatMap(({ name }) =>
      records.flatMap((record) => {
        const value = record[name];
        const cells = Array.isArray(value)
          ? value.map((text, at) => ({ text, write: (date: string) => void (value[at] = date) }))
          : [{ text: value, write: (date: string) => void (record[name] = date) }];
        return cells
          .filter(({ text }) => typeof text === 'string' && NUMERIC_DATE_RE.test(text))
          .map((cell) => ({ column: name, language, ...cell }));
      }),
    );
  settleDates(dates);
  return dates;
}
