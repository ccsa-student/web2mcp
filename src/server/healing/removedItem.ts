import querystring from 'node:querystring';
import type { CheerioAPI } from 'cheerio';
import type { ToolSpec } from '../../shared/types.js';
import { extractReadableText } from '../discovery/domTextUtils.js';
import { AUTH_PATH_RE } from './authGuard.js';
import { isLikelyEmptyOrMaintenancePage } from './contractValidator.js';
import { NOT_RESULTS, savedTitles, titleFieldOf } from './knownItem.js';

const APOLOGY =
  'sorry|were|we are|im|i am|we apologi[sz]e|unfortunately|es tut uns leid|entschuldigung|leider|(?:nous sommes )?désolée?s?|malheureusement|lo sentimos|lo siento|perdón|disculpa|lamentamos|desculpe|siamo spiacenti|spiacenti|ci dispiace|purtroppo|helaas|excuses|извините|простите|к сожалению|申し訳ございません';
const LEAD = `(?:(?:404|error|erreur|fehler|errore|erro|http|status|oops|oups|whoops|uh|oh|no|ops|ошибка|but|aber|mais|pero|mas|ma|maar|но|${APOLOGY}) )*`;
const ARTICLE =
  '(?:(?:the|this|that|your|requested|die|der|das|diese[rs]?|gewünschte[rs]?|angeforderte[rs]?|gesuchte[rs]?|la|le|el|il|a|o|cette|cet?|est[ae]|quest[ao]|de|het|deze|dit|запрашиваем(?:ая|ый)|данная|эта|этот|такой) )*';
const NOUN =
  'l?(?:page|product|item|article|post|listing|ad|job|offer|event|recipe|document|file|content|url|link|seite|produkt|artikel|beitrag|angebot|anzeige|stelle|inhalt|produit|contenu|p[aá]gina|produc?to|prodotto|artículo|artigo|articolo|annonce|an[uú]ncio|annuncio|offre|oferta|offerta|contenido|conteúdo|advertentie|vacature|position|vacancy|страница|страницы|товар|статья|объявление)';
const MISSING = [
  '(?:(?:was|is|were) )?not found(?: on this (?:server|site|website))?|(?:cannot|can not|cant|could not|couldnt) be found|(?:does not|doesnt|no longer) exists?(?: anymore)?|(?:does not|doesnt) (?:seem|appear) to exist|(?:is )?no longer (?:available|active|online|listed)|(?:has been|was) (?:removed|deleted)',
  '(?:(?:wurde|konnte) )?(?:leider )?nicht (?:mehr )?gefunden(?: werden)?|existiert (?:leider )?nicht(?: mehr)?|(?:ist )?(?:leider )?nicht mehr (?:verfügbar|vorhanden|online)|gibt es (?:leider )?nicht(?: mehr)?',
  '(?:est )?introuvable|(?:na pas été |non )trouvée?|nexiste (?:pas|plus)|nest plus (?:disponible|en ligne)',
  '(?:no|não) (?:fue |ha sido |foi )?encontrad[oa]|(?:ya )?no existe|não existe(?: mais)?|ya no está disponible|não está mais disponível',
  'non (?:è stat[oa] )?trovat[oa]|non esiste(?: più)?|non è più disponibile',
  '(?:(?:is|werd) )?niet gevonden|bestaat niet(?: meer)?|(?:is )?niet meer beschikbaar',
  'не найден[ао]?|не существует',
].join('|');
const SEEKING =
  '(?:we )?(?:cannot|can not|cant|could not|couldnt) find (?:the|that|this|what)|no se (?:ha encontrado|encontró|pudo encontrar) (?:la|el)|impossible de trouver (?:la|le|cette)|impossibile trovare (?:la|il)';

export const MISSING_PAGE_RES = [
  /^(?:(?:error|http|status|code|page|fehler|erreur) )*(?:404(?: error| page)?|410 gone)$/,
  new RegExp(`^${LEAD}${ARTICLE}${NOUN} (?:(?:(?:is|are) )?(?:unavailable|not available|isnt available)|has (?:ended|expired))$`),
  new RegExp(`^${LEAD}(?:${ARTICLE}${NOUN} (?:\\S+ ){0,7}(?<!(?:that|which) ))?(?:${MISSING})(?: 404| error)*$`),
  new RegExp(`^${LEAD}(?:${SEEKING})(?: \\S+){0,8}$`),
  new RegExp(`^${LEAD}${ARTICLE}page (?:\\S+ ){0,6}(?<!(?:that|which) )(?:isnt|is not) here$`),
  /^(?:(?:404|error|抱歉|很抱歉|对不起|對不起|申し訳ありません|죄송합니다) )*(?:(?:\S+ ){0,2}\S{0,12}(?:页面|頁面|网页|網頁|商品|产品|產品|文章|内容|職位|职位|ページ|記事|求人|페이지|상품|게시물|게시글)\S{0,3} ?)?(?:見つかりません(?:でした)?|存在しません|不存在|找不到|未找到|已下架|찾을 수 없습니다|존재하지 않습니다|존재하지 않는 (?:페이지|상품)입니다)(?:\S{0,6}(?:页面|頁面|网页|網頁|商品|产品|產品|文章|内容))?$/,
];
export const SEARCH_PAGE = /^(?:search|find|results?|suche|suchergebnisse?|recherche|buscar|busqueda|búsqueda|busca|cerca|ricerca|zoeken|szukaj|поиск)$/;
export const GROUP_PAGE = /^(?:404|not-?found|page-?not-?found|errors?|categor(?:y|ies|ias?|ie)|categorías?|catégories?|kategori(?:e|en|a)?|collections?|catalog(?:ue)?|tags?|topics?|rubri(?:k|ken|que|ques))$/;
export const HOME_PAGE = /^(?:index|home|homepage|start|startseite|default|main|accueil|inicio)$/;
export const LANGUAGE = /^[a-z]{2}(?:[-_][a-z]{2})?$/;
export const DATE_FOLDERS = /\b(?:19|20)\d\d\/[01]?\d(?:\/[0-3]?\d)?(?=\/|$)/;
export const ITEM_KEY = /^(?:.*[-_])?(?:id|p|sku|item|product)$/i;

export const NOT_SURE = 'This may not be the item you asked for';

export interface PageDoubt { verdict: 'gone' | 'doubt'; reason: string; }

const plain = (text: string): string =>
  text.normalize('NFKC').toLowerCase().replace(/['’]/g, '').replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();
const wordsIn = (text: string): string[] => plain(text).split(' ').filter((word) => /\p{L}/u.test(word));
const codesIn = (text: string): string[] =>
  plain(text).split(' ').filter((word) => /\d/.test(word) && word.length > 2 && !/^(?:19|20)\d\d$/.test(word));

export function saysMissing(text: string): boolean {
  const said = plain(text);
  return said.length <= 120 && MISSING_PAGE_RES.some((pattern) => pattern.test(said));
}

function partsOf(address: string): string[] {
  const parts = new URL(address).pathname.toLowerCase().split('/').filter(Boolean);
  const named = parts.map((part) => querystring.unescape(part).replace(/\.(?:html?|php|aspx?|jsp)$/, ''));
  return named.slice(LANGUAGE.test(named[0] ?? '') ? 1 : 0, HOME_PAGE.test(named.at(-1) ?? '') ? -1 : undefined);
}

function sharesMost(wanted: string[], found: string[]): boolean {
  const distinct = [...new Set(wanted)];
  return distinct.filter((word) => found.includes(word)).length * 2 > distinct.length;
}

function judgeAddress(askedUrl: string, finalUrl: string, lists: string[]): PageDoubt['verdict'] | undefined {
  const [asked, final] = [askedUrl, finalUrl].map(partsOf);
  if (asked.length === 0 || asked.join('/') === final.join('/')) return undefined;
  const isSearch = (parts: string[]) => parts.some((part) => SEARCH_PAGE.test(part));
  if (isSearch(final) && !isSearch(asked)) return 'gone';

  const idsIn = (url: string) => [...new URL(url).searchParams].filter(([key]) => ITEM_KEY.test(key)).map(([, value]) => value);
  const last = asked.at(-1)!;
  const folders = asked.slice(0, -1).join('/').replace(DATE_FOLDERS, '').split('/').filter((part) => /^(?:\d+|(?=.*\d)[a-z\d]{6,})$/.test(part));
  const outside = [...folders.flatMap(codesIn), ...idsIn(askedUrl).flatMap((id) => (/^\d+$/.test(id) ? [id] : codesIn(id)))];
  const own = codesIn(last);
  const ids = own.length > 0 ? own : outside;
  const found = [...final, ...idsIn(finalUrl)];
  const tokens = found.flatMap((part) => plain(part).split(' '));
  if (found.includes(last) || ids.some((id) => tokens.includes(id)) || sharesMost(wordsIn(last), tokens)) return undefined;
  if (folders.some((folder) => tokens.includes(folder))) return 'doubt';

  const pathOf = (parts: string[]) => parts.map((part) => part.replace(/s$/, '')).join('/');
  const isAbove = `${pathOf(asked)}/`.startsWith(final.length > 0 ? `${pathOf(final)}/` : '');
  const isList = lists.some((list) => pathOf(partsOf(list)) === pathOf(final));
  const isGroup = final.slice(-2).some((part) => GROUP_PAGE.test(part) && !asked.includes(part));
  if (isAbove || isList || isGroup || AUTH_PATH_RE.test(new URL(finalUrl).pathname)) return 'gone';
  if (wordsIn(last).length > 0) return outside.length === 0 ? 'doubt' : undefined;
  return /^\p{L}+s$/u.test(final.at(-1) ?? '') ? 'doubt' : undefined;
}

export function judgeItemPage(
  $: CheerioAPI, tool: ToolSpec, item: Record<string, unknown> | undefined,
  { askedUrl, finalUrl, html, tools }: { askedUrl: string; finalUrl: string; html: string; tools: ToolSpec[] },
): PageDoubt | undefined {
  const textOf = (selector: string) =>
    $(selector).toArray().filter((el) => $(el).closest(NOT_RESULTS).length === 0).map((el) => extractReadableText($, $(el))).filter(Boolean);
  const title = $('title').first().text().replace(/\s+/g, ' ').trim();
  const headings = textOf('h1').length > 0 ? textOf('h1') : textOf('h2').slice(0, 1);
  const titleName = titleFieldOf(tool)?.name;
  const read = titleName ? String(item?.[titleName] ?? '').trim() : '';
  const below = [...textOf('main h1, main h2, main h3').slice(0, 1), ...textOf('h2').slice(0, 1), read];
  const saved = savedTitles(tool);
  const last = partsOf(askedUrl).at(-1) ?? '';
  const isOwnName = (text: string) =>
    plain(last).includes(plain(text)) || (/\b404\b/.test(last) && /\b404\b/.test(text)) || headings.some((heading) => !saysMissing(heading) && plain(heading).includes(plain(text)));

  const inTitle = title.split(/\s+[|\-–—·•»:]+\s+|\|/).find(saysMissing);
  const inHeading = [...headings, ...below].find(saysMissing);
  const isUnderName = !inTitle && read !== '' && !saysMissing(read) && !headings.some(saysMissing);
  const said = inHeading ?? inTitle;
  if (said && !isOwnName(said) && !saved.some(saysMissing)) {
    const isNamed = [title, ...headings].some((text) => !saysMissing(text) && sharesMost(wordsIn(last), plain(text).split(' ')));
    const measured = tool.fields.filter(({ valueType }) => !['text', 'url', 'image'].includes(valueType));
    const isFilled = measured.length > 0 && measured.every(({ name }) => String(item?.[name] ?? '').trim() !== '');
    const isSure = (inTitle && inHeading) || !(isNamed || isFilled || (inHeading && isUnderName));
    return { verdict: isSure ? 'gone' : 'doubt', reason: `the page says "${said}"` };
  }

  const lists = tools.filter(({ kind, urlTemplate }) => (kind === 'collection' || kind === 'search') && !urlTemplate.includes('{'));
  const verdict = judgeAddress(askedUrl, finalUrl, lists.map(({ urlTemplate }) => urlTemplate));
  const isKnown = headings.some((heading) => saved.some((each) => plain(each) === plain(heading)));
  if (!verdict || (verdict === 'doubt' && isKnown)) return undefined;
  return { verdict: isLikelyEmptyOrMaintenancePage(html, $) ? 'doubt' : verdict, reason: `the site sent this address on to ${finalUrl}` };
}
