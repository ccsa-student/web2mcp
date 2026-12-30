import { decodeSegment, isActionLink } from '../growth/linkPatterns.js';

const WRITE_WORDS = new Set(
  (
    'add create update edit save set delete remove cancel send submit publish purchase buy pay subscribe unsubscribe ' +
    'follow unfollow like unlike enable disable reset revoke approve reject upload import start stop restart run ' +
    'execute trigger invite mark toggle increment purge refund clear destroy wipe archive restore'
  ).split(' '),
);
const ACTION_KEY = /^(action|act|do|op|operation|cmd|command|method|task|func|function)$/i;

export function isWriteWord(name: string): boolean {
  const [first = ''] = name.replace(/([a-z\d])([A-Z])/g, '$1 $2').match(/^[a-z\d]+/i) ?? [];
  return WRITE_WORDS.has(first.toLowerCase());
}

export function isWriteChoice(key: string, value: unknown): boolean {
  return ACTION_KEY.test(key) && isWriteWord(String(value));
}

export function isWriteLike(url: string): boolean {
  const { pathname, searchParams } = new URL(url);
  return (
    isActionLink(url) ||
    pathname.split('/').map(decodeSegment).some(isWriteWord) ||
    [...searchParams].some(([key, value]) => isWriteChoice(key, value))
  );
}
