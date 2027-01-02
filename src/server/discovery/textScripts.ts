const WIDE_LETTER = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
const NON_LATIN_LETTER = /(?!\p{Script=Latin})\p{L}/u;

export function readingLength(text: string): number {
  return text.length + 2 * (text.match(WIDE_LETTER)?.length ?? 0);
}

export function hasNonLatinLetter(text: string): boolean {
  return NON_LATIN_LETTER.test(text);
}

export function asciiName(raw: string, joiner: '_' | '-'): string {
  const name = raw
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .join(joiner);
  return hasNonLatinLetter(raw) && !/[a-z]/.test(name) ? '' : name;
}
