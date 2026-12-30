import { unescape } from 'node:querystring';
import { isActionLink } from '../growth/linkPatterns.js';

const PLAIN_PARAM_WORDS = 'set start stop run like mark'.split(' ');
const NOUNS = [...PLAIN_PARAM_WORDS, ...'import archive transfer upload purchase refund trigger invite'.split(' ')];
const READ_WORDS = 'get list find search read fetch show count view describe'.split(' ');
const WRITE_WORDS = new Set([
  ...NOUNS,
  ...(
    'add create update edit save insert modify replace rename delete remove cancel clear destroy wipe purge erase drop ' +
    'empty truncate terminate flush restore undo rollback send submit publish unpublish buy pay redeem ' +
    'withdraw subscribe unsubscribe follow unfollow unlike enable disable activate deactivate reset revoke ' +
    'approve reject accept decline confirm restart execute toggle increment assign ' +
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
  const words = wordsOf(text);
  const readAt = words.includes('and') ? -1 : words.findIndex((word) => READ_WORDS.includes(word));
  const isNoun = (word: string, at: number) => NOUNS.includes(word) && readAt >= 0 && readAt < at;
  return words.some((word, at) => WRITE_WORDS.has(word) && !isNoun(word, at));
}

export function isPlainRead(name: string): boolean {
  return wordsOf(name).some((word) => READ_WORDS.includes(word)) && !hasWriteWord(name);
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

export function isWriteLike(url: string, isKnownRead = false): boolean {
  const { origin, pathname, searchParams } = new URL(url);
  const query = [...searchParams];
  const segments = pathname.split('/').filter(Boolean).map((part) => unescape(part).replace(/\{[^{}]*\}/g, ' '));
  const last = wordsOf(segments.at(-1) ?? '').filter((word) => WRITE_WORDS.has(word));
  if (isKnownRead && last.every((word) => NOUNS.includes(word))) segments.pop();
  const checked = new URLSearchParams(query.filter(([key]) => !SEARCH_KEY.test(key)));
  return (
    isActionLink(`${origin}${pathname}?${checked}`) ||
    segments.some(hasWriteWord) ||
    query.some(([key, value]) => isWriteParam(key, value))
  );
}
