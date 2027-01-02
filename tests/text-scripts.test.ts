import * as cheerio from 'cheerio';
import type { Element } from 'domhandler';
import { describe, expect, it } from 'vitest';
import { discoverSite } from '../src/server/discovery/discoverSite.js';
import { analyzeDomForTools } from '../src/server/discovery/domAnalyzer.js';
import { extractListFields, extractTableFields } from '../src/server/discovery/domFieldExtractor.js';
import { promoteCapturedApiToTool } from '../src/server/discovery/apiPromoter.js';
import { extractStructuredData } from '../src/server/discovery/structuredExtractor.js';
import { toSnakeCase } from '../src/server/discovery/domTextUtils.js';
import { extractToolData, isLikelyEmptyOrMaintenancePage } from '../src/server/healing/contractValidator.js';
import { splitIdentifierTokens } from '../src/server/healing/selectorUtils.js';
import type { CapturedApiEndpoint, FieldRecipe, ToolSpec } from '../src/shared/types.js';

const PAGE = 'https://shop.example/';
const page = (body: string, title = 'Shop') => `<!doctype html><html><head><title>${title}</title></head><body><main>${body}</main></body></html>`;
const CITIES = ['東京', '大阪', '京都'];

const NAMES = {
  japanese: ['青い椅子', '木の机', '鉄の鍋', '白い皿', '赤い布', '黒い箱'],
  chinese: ['椅', '桌', '锅', '盘', '布', '箱'],
  russian: ['Синий стул', 'Дубовый стол', 'Медный таз', 'Белая чаша', 'Красный шарф', 'Чёрный ящик'],
  arabic: ['كرسي أزرق', 'مكتب خشبي', 'قدر حديدي', 'طبق أبيض', 'قماش أحمر', 'صندوق أسود'],
  hindi: ['नीली कुर्सी', 'लकड़ी की मेज़', 'लोहे का बर्तन', 'सफ़ेद थाली', 'लाल कपड़ा', 'काला बक्सा'],
};

function itemsOf(body: string, selector: string, extract: typeof extractListFields = extractListFields) {
  const html = page(body);
  const $ = cheerio.load(html);
  const fields: FieldRecipe[] = extract($, $(selector).toArray() as Element[]);
  const tool: ToolSpec = { id: 't', name: 'list_items', description: 'items', kind: 'collection', method: 'GET', urlTemplate: PAGE, containerSelector: selector, minItems: 1, params: [], fields };
  return extractToolData(html, tool, PAGE, {}).items;
}

const table = (heads: string[], rows: string[][]) =>
  `<table><thead><tr>${heads.map((head) => `<th>${head}</th>`).join('')}</tr></thead><tbody>${rows.map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join('')}</tr>`).join('')}</tbody></table>`;

describe('names in any script', () => {
  it.each(Object.entries(NAMES))('are the titles of a list (%s)', (_, names) => {
    const cards = names.map((name, i) => `<div class="card"><h3 class="name"><a href="/p/${i}">${name}</a></h3><span class="price">¥${i + 10}</span></div>`);
    const items = itemsOf(cards.join(''), 'div.card');
    expect(items.map((item) => item.title)).toEqual(names);
    expect(items.map((item) => item.price)).toEqual(names.map((_, i) => `¥${i + 10}`));
  });

  it('are kept without class names to go by, and marks are still dropped', () => {
    const rows = NAMES.japanese.map((name, i) => `<li><a href="/p/${i}"><b>${name}</b></a> <span>${CITIES[i % 3]}</span> <i>•</i> <u>→</u> <s>|</s> <em>★★★</em></li>`);
    const items = itemsOf(`<ul>${rows.join('')}</ul>`, 'li');
    expect(items.map((item) => item.title)).toEqual(NAMES.japanese);
    expect(items[1]).toEqual({ title: '木の机', url: 'https://shop.example/p/1', field_1: '大阪' });
  });

  const DISHES = ['김치찌개', '된장찌개', '비빔밥', '불고기', '냉면', '갈비탕'];
  const HEADLINES = ['渋谷駅前に新しい店舗を開店しました', '春の新作を発表しました', '営業時間を変更します', '公式アプリを公開しました', '夏の催しを開きます', '会員制度を始めます'];
  const SOUPS = ['Борщ', 'Щи', 'Уха', 'Солянка', 'Окрошка', 'Лагман'];
  const NOTICES = ['新店舗を開店', '新作を発表', '時間を変更', 'アプリ公開', '夏の催し', '会員制度'];
  const day = (i: number) => `2024年1月${i + 3}日`;

  it.each([
    ['a Korean menu', DISHES, (name: string, i: number) => `<p>${name}</p><p>${i + 4},000원</p>`],
    ['a Russian menu', SOUPS, (name: string, i: number) => `<p>${name}</p><p>${i + 3}50 руб.</p>`],
    ['a Japanese menu', NAMES.japanese, (name: string, i: number) => `<div>${name}</div><span>${i + 4}00円</span>`],
    ['news with the date first inside one link', HEADLINES, (name: string, i: number) => `<a href="/n/${i}"><span>${day(i)}</span><span>${name}</span></a>`],
    ['news without links', NOTICES, (name: string, i: number) => `<p>${name}</p><p>${day(i)}</p>`],
  ])('are the titles, not the figures beside them: %s', (_, names, item) => {
    const items = itemsOf(`<ul>${names.map((name, i) => `<li>${item(name, i)}</li>`).join('')}</ul>`, 'li');
    expect(items.map((found) => found.title)).toEqual(names);
  });

  it('keep the title for a linked name that starts with a digit', () => {
    const names = NAMES.russian.map((name, i) => `${i + 1}-камерный холодильник ${name}`);
    const rows = names.map((name, i) => `<li><a href="/p/${i}"><b>${name}</b></a> <span>${['Бош', 'Атлант', 'Бирюса', 'Позис', 'Веко', 'Хайер'][i]}</span></li>`);
    expect(itemsOf(`<ul>${rows.join('')}</ul>`, 'li').map((item) => item.title)).toEqual(names);
  });

  it.each([
    ['linked names beside descriptions', ['品名', '説明'], true],
    ['unlinked names beside descriptions', ['Название', 'Описание'], false],
  ])('title a table: %s', (_, heads, linked) => {
    const rows = NAMES.japanese.map((name, i) => [linked ? `<a href="/p/${i}">${name}</a>` : name, `これは${name}の説明です。丈夫で長持ちします。`]);
    const items = itemsOf(table(heads, rows), 'tbody tr', extractTableFields);
    expect(items.map((item) => item.title)).toEqual(NAMES.japanese);
  });

  it.each([
    ['a date', ['日付', '見出し'], (i: number) => `令和6年${i + 1}月`, (name: string) => `春の新作${name}`],
    ['a code', ['型番', '品名'], (i: number) => `AB-00${i}`, (name: string) => name],
    ['a short job title, before names with initials', ['Должность', 'ФИО'], () => 'Главный врач', (_: string, i: number) => `Константинопольский ${'АБВГДЕ'[i]}. И.`],
  ])('title a table by the name, not by %s', (_, heads, first, second) => {
    const names = NAMES.japanese.map(second);
    const rows = names.map((name, i) => [first(i), name]);
    expect(itemsOf(table(heads, rows), 'tbody tr', extractTableFields).map((item) => item.title)).toEqual(names);
  });

  it.each([
    ['a date written with 年月日', (i: number) => `2024年5月${i + 10}日`, CITIES.concat(CITIES).map((city, i) => `${city}に第${i + 1}号の店を開きました。`)],
    ['a dotted date', (i: number) => `2024.05.${i + 10}`, NAMES.japanese.map((name) => `${name}の販売を始めました。`)],
    ['a Russian date', (i: number) => `${i + 10}.05.2024`, NAMES.russian.map((name) => `Открыта запись: ${name}.`)],
  ])('title a table by the sentence, not by %s', (_, date, texts) => {
    const rows = texts.map((text, i) => [date(i), text]);
    expect(itemsOf(table(['日付', '内容'], rows), 'tbody tr', extractTableFields).map((item) => item.title)).toEqual(texts);
  });

  it.each([
    ['a price in roubles', ['Молоко', 'Хлеб', 'Сыр', 'Мёд', 'Чай', 'Соль'], (i: number) => `${i + 1} 125,50 ₽`, false],
    ['a price in yen', ['カット', 'カラー', 'パーマ', 'セット', '眉', '爪'], (i: number) => `${i + 4},500円（税込）`, false],
    ['a date', ['木の机', '鉄の鍋', '白い皿', '赤い布', '黒い箱', '椅子'], (i: number) => `2024年5月${i + 10}日`, true],
    ['an Arabic date', NAMES.arabic, (i: number) => `${i + 10} مايو 2024`, true],
  ])('title a table by a short unlinked name, not by %s', (_, names, figure, figureFirst) => {
    const rows = names.map((name, i) => (figureFirst ? [figure(i), name] : [name, figure(i)]));
    expect(itemsOf(table(['一', '二'], rows), 'tbody tr', extractTableFields).map((item) => item.title)).toEqual(names);
  });

  it.each([
    ['a price in roubles written out', ['Товар', 'Цена'], NAMES.russian, (i: number) => `${i + 1} 200 рублей`],
    ['a date with the month written out', ['Событие', 'Дата'], NAMES.russian, (i: number) => `${i + 5} сентября 2024`],
    ['a price in riyals written out', ['المنتج', 'السعر'], NAMES.arabic, (i: number) => `${i + 1}50 ريال سعودي`],
    ['a price with a note on tax', ['製品/商品', '価格'], NAMES.japanese, (i: number) => `${i + 1},200円（税込み価格）`],
  ])('title a table by the name, not by %s', (_, heads, names, figure) => {
    const rows = names.map((name, i) => [name, figure(i)]);
    expect(itemsOf(table(heads, rows), 'tbody tr', extractTableFields).map((item) => item.title)).toEqual(names);
  });

  it('title a table by the question, not by a category that repeats', () => {
    const questions = ['Как оформить заказ на сайте?', 'Как вернуть товар обратно?', 'Где мой заказ сейчас?', 'Можно ли изменить адрес?', 'Как оплатить покупку картой?'];
    const rows = ['Заказ', 'Возврат', 'Заказ', 'Доставка', 'Оплата'].map((category, i) => [category, questions[i]]);
    expect(itemsOf(table(['Тема', 'Вопрос'], rows), 'tbody tr', extractTableFields).map((item) => item.title)).toEqual(questions);
  });

  it('title a table by its numbers, not by a word that repeats', () => {
    const ids = [1, 2, 3, 4, 5].map((i) => `CVE-2024-100${i}`);
    const rows = ids.map((id, i) => [id, i % 2 ? 'High' : 'Low']);
    expect(itemsOf(table(['Код', 'Уровень'], rows), 'tbody tr', extractTableFields).map((item) => item.title)).toEqual(ids);
  });

  it('title a table by a linked number, not by the words beside it', () => {
    const ids = [1, 2, 3, 4, 5].map((i) => `CVE-2024-100${i}`);
    const rows = ids.map((id, i) => [`<a href="/c/${i}">${id}</a>`, ['Acme', 'Globex', 'Initech', 'Umbrella', 'Hooli'][i]]);
    expect(itemsOf(table(['番号', '会社'], rows), 'tbody tr', extractTableFields).map((item) => item.title)).toEqual(ids);
  });

  it.each([
    ['Latin', ['Desk Lamp', 'Oak Chair', 'Iron Pan', 'Wool Rug', 'Clay Pot', 'Cork Mat']],
    ['Japanese', ['木の机', '鉄の鍋', '白い皿', '赤い布', '黒い箱', '椅子']],
    ['Russian', ['Стол', 'Таз', 'Чаша', 'Шарф', 'Ящик', 'Стул']],
    ['Arabic', ['كرسي', 'مكتب', 'قدر', 'طبق', 'قماش', 'صندوق']],
    ['Thai', ['โต๊ะ', 'เก้าอี้', 'หม้อ', 'จาน', 'ผ้า', 'กล่อง']],
    ['Hebrew', ['כיסא', 'שולחן', 'סיר', 'צלחת', 'בד', 'קופסה']],
  ])('title a table by the name, not by a status that repeats (%s names)', (_, names) => {
    const rows = names.map((name, i) => [`${i + 1}`, name, `${i + 1}00円`, i % 2 ? '在庫なし' : '在庫あり', `<a href="/d/${i}">詳細を見る</a>`]);
    const items = itemsOf(table(['番号', '品名', '価格', '状態', '操作'], rows), 'tbody tr', extractTableFields);
    expect(items.map((item) => item.title)).toEqual(names);
  });

  it.each([
    ['linked one-character names', NAMES.chinese.slice(0, 3), (name: string, i: number) => `<a href="/p/${i}">${name}</a>`, ['在庫あり', '在庫なし', '在庫あり']],
    ['unlinked names beside a linked category', NAMES.japanese, (name: string) => name, NAMES.japanese.map((_, i) => `<a href="/c/${i % 2}">${i % 2 ? '台所' : '家具'}</a>`)],
  ])('title a table by what tells the rows apart: %s', (_, names, cell, beside) => {
    const rows = names.map((name, i) => [cell(name, i), beside[i]]);
    const items = itemsOf(table(['品名', '分類'], rows), 'tbody tr', extractTableFields);
    expect(items.map((item) => item.title)).toEqual(names);
  });

  it.each([
    ['詳細', false],
    ['詳細', true],
    ['詳細を見る', false],
    ['詳細を見る', true],
  ])('title a table by the name, not by a link that says %s in every row (names linked: %s)', (label, linked) => {
    const rows = NAMES.japanese.map((name, i) => [linked ? `<a href="/p/${i}">${name}</a>` : name, `¥${i + 1}00`, `<a href="/d/${i}">${label}</a>`]);
    const items = itemsOf(table(['品名', '価格', '操作'], rows), 'tbody tr', extractTableFields);
    expect(items.map((item) => item.title)).toEqual(NAMES.japanese);
  });

  it.each([
    ['Boeing models beside cities', ['Boeing 737-800', 'Boeing 787-900', 'Boeing 777-300', 'Boeing 767-400', 'Boeing 757-200'], ['Boston', 'Denver', 'Austin', 'Dallas', 'Seattle']],
    ['ids beside companies', [1, 2, 3, 4, 5].map((i) => `INV-2024-00${i}`), ['Acme', 'Globex', 'Initech', 'Umbrella', 'Hooli']],
  ])('keep the title of a Latin table: %s', (_, names, beside) => {
    const rows = names.map((name, i) => `<tr><td>${name}</td><td>${beside[i]}</td></tr>`);
    const items = itemsOf(`<table><tbody>${rows.join('')}</tbody></table>`, 'tr', extractTableFields);
    expect(items.map((item) => item.title)).toEqual(names);
  });

  it.each([
    ['a Japanese shop beside its address', ['店名', '住所', '電話番号'], ['新宿店', '渋谷店', '池袋店', '上野店', '品川店'], (i: number) => `東京都新宿区西新宿${i + 1}-1-1`],
    ['a Russian name beside its address', ['Название', 'Адрес', 'Телефон'], ['Ромашка', 'Заря', 'Весна', 'Маяк', 'Берёзка'], (i: number) => `г. Москва, улица Тверская, дом ${i + 1}`],
    ['a Russian book beside its author', ['Книга', 'Автор', 'Год'], ['Идиот', 'Обломов', 'Нос', 'Отцы', 'Анна'], (i: number) => `Фёдор Михайлович Достоевский ${'АБВГД'[i]}`],
    ['a Chinese book beside its author', ['书名', '作者', '价格'], ['三体', '活着', '围城', '边城', '家'], (i: number) => `刘慈欣和他的朋友们${i + 1}`],
    ['a Korean product beside its description', ['상품명', '설명', '가격'], ['의자', '책상', '냄비', '접시', '상자'], (i: number) => `튼튼하고 오래 쓰는 물건 ${i + 1}`],
    ['an Arabic person beside a job', ['الاسم', 'الوظيفة', 'الهاتف'], ['علي', 'منى', 'سعيد', 'هدى', 'رامي'], (i: number) => `مدير قسم خدمة العملاء ${i + 1}`],
  ])('title a table by the column headed as the name: %s', (_, heads, names, beside) => {
    const rows = names.map((name, i) => [name, beside(i), `03-1234-000${i}`]);
    expect(itemsOf(table(heads, rows), 'tbody tr', extractTableFields).map((item) => item.title)).toEqual(names);
  });

  it('title a table that has no headings', () => {
    const rows = NAMES.japanese.map((name, i) => `<tr><td><a href="/p/${i}">${name}</a></td><td>これは${name}の説明です。丈夫で長持ちします。</td></tr>`);
    const items = itemsOf(`<table><tbody>${rows.join('')}</tbody></table>`, 'tr', extractTableFields);
    expect(items.map((item) => item.title)).toEqual(NAMES.japanese);
  });

  it('give a short detail page its title and its paragraph', () => {
    const html = page('<h1>椅子</h1><p>丈夫な木の椅子で、長く使えます。</p><div>価格は千二百円です。</div>');
    const $ = cheerio.load(html);
    const detail = analyzeDomForTools($, PAGE, extractStructuredData($, PAGE)).find((tool) => tool.kind === 'detail')!;
    expect(extractToolData(html, detail, PAGE, {}).items).toEqual([{ title: '椅子', description: '丈夫な木の椅子で、長く使えます。' }]);
  });

  it('are not taken for a page that has yet to be drawn', async () => {
    const names = ['青い木の椅子', '丸い木の机だ', '黒い鉄の鍋だ', '白い深い丸皿', '赤い麻の布地', '黒い漆の箱物'];
    const rows = names.map((name, i) => `<li class="goods"><a href="/p/${i}">${name}</a> <span>¥${i}00</span></li>`);
    let opened = 0;
    await discoverSite({
      url: 'http://127.0.0.1:1/',
      allowLocalhost: true,
      readPublished: false,
      fetchImpl: async () => new Response(page(`<div id="root"><ul>${rows.join('')}</ul></div><script></script>`), { headers: { 'content-type': 'text/html' } }),
      headlessAdapter: {
        fetchHtml: async (url) => {
          opened += 1;
          return { html: '<main></main>', finalUrl: url, statusCode: 200 };
        },
      },
    });
    expect(opened).toBe(0);
  });

  it('give every parameter of a captured request a name', async () => {
    const api: CapturedApiEndpoint = {
      url: 'https://shop.example/api/items',
      method: 'POST',
      statusCode: 200,
      contentType: 'application/json',
      requestBody: JSON.stringify({ キーワード: '椅子', ページ: 1, año: '2024' }),
      itemsJsonPath: '$.items',
      queryParams: [],
    };
    const { tool } = await promoteCapturedApiToTool(api, {
      fetchImpl: async () => Response.json({ items: [{ name: '椅子' }, { name: '机' }] }),
      lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
    });
    expect(tool.params.filter((param) => param.in === 'body').map((param) => [param.name, param.queryParamName])).toEqual([
      ['field', 'キーワード'],
      ['field_2', 'ページ'],
      ['ano', 'año'],
    ]);
  });

  it('make a list though each item is a few characters long', () => {
    const rows = NAMES.chinese.map((name, i) => `<li class="goods"><a href="/p/${i}">${name}</a> <span>¥${i}00</span></li>`);
    const $ = cheerio.load(page(`<ul>${rows.join('')}</ul>`));
    const list = analyzeDomForTools($, PAGE, extractStructuredData($, PAGE)).find((tool) => tool.kind === 'collection');
    expect(list && extractToolData($.html(), list, PAGE, {}).items.map((item) => item.title)).toEqual(NAMES.chinese);
  });

  it('make a list of custom elements that each stand in wrappers of their own', () => {
    const names = ['青い木の椅子', '丸い木の机だ', '黒い鉄の鍋だ', '白い深い丸皿', '赤い麻の布地', '黒い漆の箱物'];
    const tiles = names.map((name, i) => `<div class="w${i}"><div class="v${i}"><product-tile><a href="/p/${i}">${name}</a></product-tile></div></div>`);
    const $ = cheerio.load(page(tiles.join('')));
    const list = analyzeDomForTools($, PAGE, extractStructuredData($, PAGE)).find((tool) => tool.kind === 'collection');
    expect(list?.containerSelector).toBe('product-tile');
    expect(extractToolData($.html(), list!, PAGE, {}).items.map((item) => item.title)).toEqual(names);
  });

  it('keep every short line of a text read as one', () => {
    const lines = ['青い木の椅子です', '丸い木の机ですよ', '黒い鉄の鍋ですよ', '白い深い丸皿です', '赤い麻の布地です', '黒い漆の箱物です'];
    const html = page(`<ul>${lines.map((line, i) => `<li><a href="/p/${i}">${line}</a></li>`).join('')}</ul>`, '店');
    const $ = cheerio.load(html);
    const detail = analyzeDomForTools($, PAGE, extractStructuredData($, PAGE)).find((tool) => tool.kind === 'detail')!;
    expect(extractToolData(html, detail, PAGE, {}).items).toEqual([{ description: lines.join('\n\n') }]);
  });

  it('are on a page worth reading though it is short', () => {
    expect(isLikelyEmptyOrMaintenancePage(page('<h1>青い椅子</h1><p>丈夫な木の椅子です。千二百円。</p>'))).toBe(false);
    expect(isLikelyEmptyOrMaintenancePage(page('<p>読み込み中</p>'))).toBe(true);
    expect(isLikelyEmptyOrMaintenancePage(page('<p>Loading, please wait</p>'))).toBe(true);
  });

  it('are compared word by word when a tool is repaired', () => {
    expect(splitIdentifierTokens('Дубовый стол')).toEqual(['дубовый', 'стол']);
    expect(splitIdentifierTokens('लकड़ी की मेज़')).toEqual(['लकड़ी', 'की', 'मेज़']);
    expect(splitIdentifierTokens('crèmeBrûlée')).toEqual(['crème', 'brûlée']);
  });

  it('give field names in plain letters or none', () => {
    expect(toSnakeCase('Año de edición')).toBe('ano_de_edicion');
    expect(toSnakeCase('价格 (2024)')).toBe('');
    expect(toSnakeCase('Цена USD')).toBe('usd');
    expect(toSnakeCase('2024')).toBe('2024');
  });

  it.each([
    ['東京 2024', /^127-0-0-1-[0-9a-f]{4}$/],
    ['Café Zürich', /^cafe-zurich-[0-9a-f]{4}$/],
    ['Магазин IKEA', /^ikea-[0-9a-f]{4}$/],
  ])('give a site named %s a usable slug', async (name, slug) => {
    const site = await discoverSite({ url: 'http://127.0.0.1:1/', name, allowLocalhost: true, useHeadless: false, readPublished: false, fetchImpl: async () => new Response(page('<h1>x</h1><p>some words to read here</p>'), { headers: { 'content-type': 'text/html' } }) });
    expect(site.slug).toMatch(slug);
  });
});
