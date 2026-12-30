import { unescape } from 'node:querystring';
import { isActionLink } from '../growth/linkPatterns.js';

const PLAIN_PARAM_WORDS = 'set start stop run like mark'.split(' ');
const WRITE_WORDS = new Set([
  ...PLAIN_PARAM_WORDS,
  ...(
    'add create update edit save insert modify replace rename delete remove cancel clear destroy wipe purge erase drop ' +
    'empty truncate terminate flush restore undo rollback send submit publish unpublish purchase buy pay refund redeem ' +
    'withdraw transfer subscribe unsubscribe follow unfollow unlike enable disable activate deactivate reset revoke ' +
    'approve reject accept decline confirm upload import archive restart execute trigger toggle increment invite assign ' +
    'unassign ban unban unblock unlock suspend disconnect kill shut shutdown reboot rotate generate regenerate deploy ' +
    'uninstall logout'
  ).split(' '),
]);
const ACTION_KEY = /^_*(action|act|do|op|operation|cmd|command|method|task|func|function)s?_*$/i;
const SEARCH_KEY = /^(q|query|search)$/i;

function wordsOf(text: string): string[] {
  const words = text.split(/(?<=[a-z])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/).join(' ');
  return words.toLowerCase().match(/[a-z]+/g) ?? [];
}

export function hasWriteWord(text: string): boolean {
  return wordsOf(text).some((word) => WRITE_WORDS.has(word));
}

export function startsWithWriteVerb(text: string): boolean {
  const [first = ''] = wordsOf(text);
  return [first, first.replace(/s$/, ''), first.replace(/es$/, '')].some((word) => WRITE_WORDS.has(word));
}

export function isActionKey(key: string): boolean {
  return ACTION_KEY.test(key);
}

export function isWriteParam(key: string, value = ''): boolean {
  if (SEARCH_KEY.test(key)) return /\bmutation\b/i.test(value) && value.includes('{');
  if (isActionKey(key)) return hasWriteWord(value);
  return wordsOf(`${key} ${value}`).some((word) => WRITE_WORDS.has(word) && !PLAIN_PARAM_WORDS.includes(word));
}

export function isWriteLike(url: string): boolean {
  const { origin, pathname, searchParams } = new URL(url);
  const query = [...searchParams];
  const checked = new URLSearchParams(query.filter(([key]) => !SEARCH_KEY.test(key)));
  return (
    isActionLink(`${origin}${pathname}?${checked}`) ||
    hasWriteWord(unescape(pathname).replace(/\{[^{}]*\}/g, ' ')) ||
    query.some(([key, value]) => isWriteParam(key, value))
  );
}
