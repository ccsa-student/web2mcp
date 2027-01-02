const WIDE_LETTER = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
const NON_LATIN_LETTER = /(?!\p{Script=Latin})\p{L}/u;

const NAME_HEADINGS = new Set(
  [
    '名前 名称 名稱 品名 商品名 店名 会社名 氏名 書名 件名 タイトル',
    '姓名 书名 题名 标题 標題 商品名称',
    '이름 상품명 제목',
    'название наименование имя фио книга',
    'الاسم اسم',
  ].flatMap((line) => line.split(' ')),
);

export function isNameHeading(text: string): boolean {
  return NAME_HEADINGS.has(text.toLowerCase());
}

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
