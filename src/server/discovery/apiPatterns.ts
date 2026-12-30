import { unescape } from 'node:querystring';
import type { ToolSpec } from '../../shared/types.js';
import { isActionLink } from '../growth/linkPatterns.js';

const PLAIN_PARAM_WORDS = 'set start stop run like mark'.split(' ');
const NOUNS = [
  ...PLAIN_PARAM_WORDS,
  ...(
    'import archive transfer upload purchase refund trigger invite block lock release charge patch merge deposit ' +
    'reserve close move'
  ).split(' '),
];
const READ_WORDS = 'get list find search read fetch show count view describe'.split(' ');
const WRITE_WORDS = new Set([
  ...NOUNS,
  ...(
    'add create update edit save insert modify replace rename delete remove cancel clear destroy wipe purge erase drop ' +
    'empty truncate terminate flush restore undo rollback send submit publish unpublish buy pay redeem ' +
    'withdraw subscribe unsubscribe follow unfollow unlike enable disable activate deactivate reset revoke ' +
    'approve reject accept decline confirm restart execute toggle increment assign ' +
    'unassign ban unban unblock unlock suspend disconnect kill shut shutdown reboot rotate generate regenerate deploy ' +
    'uninstall logout pause resume reopen install grant deny migrate expire invalidate dismiss void write overwrite'
  ).split(' '),
]);
const JOINED_VERB = /^(delete|remove|reset|create|update|clear|empty|send)(.+)$|(delete|remove|reset|create|update|clear|empty|send)$/;
const WORD_ENDING =
  /^(s|rs?|ers?|ed|ing|ly|ances?|d(at|by|on|after|before|since)?|(date|time|timestamp)s?)$/;
const NOT_JOINED = /^((thermo)?nuclear|unclear|preset)$/;
const ACTION_KEY = /^_*(action|act|do|op|operation|cmd|command|method|task|func|function)s?_*$/i;
const SEARCH_KEY = /^(q|query|search)$/i;

function wordsOf(text: string): string[] {
  const words = text.split(/(?<=[a-z])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/).join(' ');
  return words.toLowerCase().match(/[a-z]+/g) ?? [];
}

function isWriteWord(word: string): boolean {
  if (WRITE_WORDS.has(word)) return true;
  const joined = JOINED_VERB.exec(word);
  return joined !== null && !NOT_JOINED.test(word) && !WORD_ENDING.test(joined[2] ?? '');
}

export function hasWriteWord(text: string): boolean {
  const words = wordsOf(text);
  const readAt = words.includes('and') ? -1 : words.findIndex((word) => READ_WORDS.includes(word));
  const isNoun = (word: string, at: number) => NOUNS.includes(word) && readAt >= 0 && readAt < at;
  return words.some((word, at) => isWriteWord(word) && !isNoun(word, at));
}

export function isPlainRead(name: string): boolean {
  return wordsOf(name).some((word) => READ_WORDS.includes(word)) && !hasWriteWord(name);
}

export function startsWithWriteVerb(text: string, isKnownRead: boolean): boolean {
  const [first = ''] = wordsOf(text);
  return [first, first.replace(/s$/, ''), first.replace(/es$/, '')].some(
    (word) => isWriteWord(word) && !(isKnownRead && NOUNS.includes(word)),
  );
}

export function isActionKey(key: string): boolean {
  return ACTION_KEY.test(key);
}

export function isWriteParam(key: string, value = ''): boolean {
  if (SEARCH_KEY.test(key)) return /\bmutation\b/i.test(value) && value.includes('{');
  if (isActionKey(key)) return hasWriteWord(value);
  return wordsOf(`${key} ${value}`).some((word) => isWriteWord(word) && !PLAIN_PARAM_WORDS.includes(word));
}

export function isWriteCall({ sourceMode, urlTemplate, params }: ToolSpec, values: Record<string, unknown>): boolean {
  const segments = urlTemplate.split(/[/?#]/);
  return params.some(({ name, in: place, defaultValue = '' }) => {
    const value = String(values[name] ?? '');
    const fillsSegment = sourceMode === 'json_api' && place === 'path' && segments.includes(`{${name}}`);
    return fillsSegment && /^[a-z]+$/i.test(value) && hasWriteWord(value) && !hasWriteWord(String(defaultValue));
  });
}

export function isWriteLike(url: string, readTemplate?: string): boolean {
  const { origin, pathname, searchParams } = new URL(url);
  const query = [...searchParams];
  const segments = pathname.split('/').filter(Boolean).map((part) => unescape(part).replace(/\{[^{}]*\}/g, ' '));
  const last = wordsOf(segments.at(-1) ?? '').filter(isWriteWord);
  const lastPart = readTemplate?.split(/[?#]/)[0].split('/').filter(Boolean).at(-1);
  if (lastPart && !lastPart.includes('{') && last.every((word) => NOUNS.includes(word))) segments.pop();
  const checked = new URLSearchParams(query.filter(([key]) => !SEARCH_KEY.test(key)));
  return (
    isActionLink(`${origin}${pathname}?${checked}`) ||
    segments.some(hasWriteWord) ||
    query.some(([key, value]) => isWriteParam(key, value))
  );
}
