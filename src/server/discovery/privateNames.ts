import { isIdSegment } from '../growth/linkPatterns.js';
import { CURSOR_PARAM_NAMES, toSnakeCaseIdentifier } from './apiPromoter.js';

const setOf = (names: string) => new Set(names.split(' '));

const PEOPLE = setOf(
  'user users u account accounts customer customers member members profile profiles person people patient patients ' +
    'employee employees contact contacts friend friends follower followers',
);
const ABOUT_EVERYONE = setOf(
  'me self current search list count settings preferences orders notifications addresses avatar details history cart ' +
    'wishlist favorites favourites permissions roles',
);
const PERSON_WORDS = setOf(
  'email phone tel mobile name user username customer account member patient person address street city zip postal ' +
    'postcode lat latitude lng lon longitude birth birthday dob age gender iban card code',
);
const JOINED_PERSON = /^(user|customer|account|member|patient|person|phone|mobile|zip|email)|(name|mail|phone|mobile|code)$/;
const SECRET_WORDS = setOf(
  'password passwd pwd secret token auth authorization apikey jwt sid session csrf xsrf otp pin signature sig hmac ' +
    'credential cvv cvc ssn',
);
const JOINED_SECRET = /(password|passwd|pwd|secret|token|apikey|sess(ion)?id|credential)s?$/;
const NOT_SECRET = /^tokens$/;
const PAGE_TOKEN = /^(next|prev(ious)?|page|continuation)[-_]?(page[-_]?)?token$/i;
const IGNORED = /^(_|t|ts|timestamp|cb|cachebuster|nocache|rand|random|utm_.*|fbclid|gclid|ref)$/i;
const CHOICE_NAMES = setOf(
  'sort sort_by order order_by direction dir lang language locale currency format view include expand fields',
);
const LONGEST_NAME = 100;

export function wordsOf(text: string): string[] {
  const words = text
    .replace(/auto[-_ ]?complete/gi, 'autocomplete')
    .split(/(?<=[a-z])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/)
    .join(' ');
  return words.toLowerCase().match(/[a-z]+/g) ?? [];
}

function isToken(text: string): boolean {
  return /^[\da-f]{16,}$/i.test(text) || (/^[\w.~=-]{16,}$/.test(text) && /[a-z]/i.test(text) && /\d\D+\d\D+\d/.test(text));
}

export function isPagingName(name: string): boolean {
  return CURSOR_PARAM_NAMES.has(name.toLowerCase()) || PAGE_TOKEN.test(name);
}

export function isIgnoredName(name: string): boolean {
  return IGNORED.test(name);
}

export function isSecretName(name: string): boolean {
  if (PAGE_TOKEN.test(name)) return false;
  const words = wordsOf(name);
  return words.some(
    (word, at) =>
      (SECRET_WORDS.has(word) || JOINED_SECRET.test(word)) && !NOT_SECRET.test(word) ||
      (word === 'key' && /^(api|access)$/.test(words[at - 1] ?? '')),
  );
}

function isAboutPerson(name: string): boolean {
  return wordsOf(name).some((word) => PERSON_WORDS.has(word) || JOINED_PERSON.test(word));
}

export function isDataName(name: string): boolean {
  return (
    name.length > LONGEST_NAME ||
    /[@\s]|^\d+$/.test(name) ||
    (isIdSegment(name) && name.length === 36) ||
    isToken(name)
  );
}

export function isPlainName(name: string): boolean {
  return /^[\w.$:[\]-]+$/.test(name) && !isDataName(name);
}

export function isValueSegment(segment: string, previous = ''): boolean {
  return (
    isIdSegment(segment) ||
    isToken(segment) ||
    /[@%+{]/.test(segment) ||
    /^(?=.*\d)(?=.*[a-z])[a-z\d]{16,}$/i.test(segment) ||
    (PEOPLE.has(previous.toLowerCase()) && !ABOUT_EVERYONE.has(segment.toLowerCase()))
  );
}

export function isHarmlessId(value: string, previous = ''): boolean {
  return (
    /^(\d{1,10}|[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}|[\da-f]{24})$/i.test(value) &&
    !PEOPLE.has(previous.toLowerCase()) &&
    !isAboutPerson(previous) &&
    !isSecretName(previous)
  );
}

export function isHarmless(name: string, value: unknown): boolean {
  const text = String(value ?? '');
  if (isSecretName(name) || isPagingName(name)) return false;
  if (/^(true|false|)$/.test(text)) return true;
  if (/^\d{1,6}$/.test(text)) return !isAboutPerson(name);
  return CHOICE_NAMES.has(toSnakeCaseIdentifier(name)) && /^[a-z_-]{1,20}$/i.test(text);
}
