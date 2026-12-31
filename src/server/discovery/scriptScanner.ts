export interface Token {
  kind: 'name' | 'string' | 'number' | 'regex' | 'mark';
  text: string;
}

const LIMITS = { tokens: 3_000_000, regex: 20_000, openRegexes: 100, text: 1_000 };
const BEFORE_REGEX = new Set(
  'return typeof case in of delete void throw new else do instanceof await yield'.split(' '),
);
const BEFORE_CONDITION = new Set(['if', 'while', 'for', 'with']);
const ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', 0: '\0', '\n': '', '\r': '' };
const REGEX: Token = { kind: 'regex', text: '' };

function isNameCode(code: number): boolean {
  return (
    (code >= 97 && code <= 122) || (code >= 65 && code <= 90) || (code >= 48 && code <= 57) ||
    code === 95 || code === 36 || (code > 127 && code !== 0xa0 && code !== 0xfeff)
  );
}

export function scanScript(source: string): Token[] {
  const tokens: Token[] = [];
  const marks = new Map<string, Token>();
  const braces: ('{' | '`')[] = [];
  const conditions: boolean[] = [];
  const tagged: boolean[] = [];
  let at = 0;
  let endsCondition = false;
  let openRegexes = 0;

  const isMark = (token: Token | undefined, text: string) => token?.kind === 'mark' && token.text === text;

  function mark(text: string): void {
    const token = marks.get(text) ?? { kind: 'mark', text };
    marks.set(text, token);
    tokens.push(token);
  }

  function open(isCondition: boolean): void {
    conditions.push(isCondition);
    mark('(');
  }

  function close(): void {
    endsCondition = conditions.pop() ?? false;
    mark(')');
  }

  function readEscape(): string {
    const letter = source[at + 1] ?? '';
    const hex =
      letter === 'x' ? /^[\da-f]{2}/i.exec(source.slice(at + 2, at + 4))
      : letter === 'u' ? /^(?:\{([\da-f]{1,6})\}|[\da-f]{4})/i.exec(source.slice(at + 2, at + 10))
      : null;
    at += 2 + (hex?.[0].length ?? 0);
    if (!hex) return ESCAPES[letter] ?? letter;
    const code = parseInt(hex[1] ?? hex[0], 16);
    return code <= 0x10ffff ? String.fromCodePoint(code) : '';
  }

  function readText(quote: string): boolean {
    let text = '';
    let from = at;
    let goesOn = false;
    while (at < source.length) {
      const char = source[at];
      goesOn = quote === '`' && char === '$' && source[at + 1] === '{';
      if (goesOn || char === quote || (quote !== '`' && char === '\n')) break;
      if (char !== '\\') {
        at += 1;
        continue;
      }
      const before = source.slice(from, Math.min(at, from + LIMITS.text));
      const escaped = readEscape();
      if (text.length < LIMITS.text) text += before + escaped;
      from = at;
    }
    if (text.length < LIMITS.text) text += source.slice(from, Math.min(at, from + LIMITS.text));
    at += goesOn ? 2 : source[at] === quote ? 1 : 0;
    tokens.push({ kind: 'string', text });
    return goesOn;
  }

  function readTemplate(): void {
    if (readText('`')) {
      mark('+');
      open(false);
      braces.push('`');
    } else if (tagged.pop()) {
      close();
    }
  }

  function regexEnd(): number | undefined {
    const last = tokens.at(-1);
    const before = tokens.at(-2);
    const isAfterValue =
      last?.kind === 'name' ? !BEFORE_REGEX.has(last.text) || isMark(before, '.')
      : last?.kind === 'mark' ? (isMark(last, ')') && !endsCondition) || isMark(last, ']') || (last === before && '+-'.includes(last.text))
      : last !== undefined;
    if (isAfterValue || openRegexes >= LIMITS.openRegexes) return undefined;
    let inBrackets = false;
    for (let end = at + 1; end < at + LIMITS.regex && end < source.length && source[end] !== '\n'; end++) {
      const char = source[end];
      if (char === '\\') end += 1;
      else if (char === '[') inBrackets = true;
      else if (char === ']') inBrackets = false;
      else if (char === '/' && !inBrackets) return end + 1;
    }
    openRegexes += 1;
    return undefined;
  }

  function readSlash(): void {
    const next = source[at + 1];
    if (next === '/' || next === '*') {
      const end = source.indexOf(next === '/' ? '\n' : '*/', at + 2);
      at = end < 0 ? source.length : end + 2 - Number(next === '/');
      return;
    }
    const end = regexEnd();
    if (end === undefined) {
      mark('/');
      at += 1;
      return;
    }
    tokens.push(REGEX);
    at = end;
    while (isNameCode(source.charCodeAt(at))) at += 1;
  }

  while (at < source.length && tokens.length < LIMITS.tokens) {
    const char = source[at];
    const code = source.charCodeAt(at);
    const last = tokens.at(-1);
    if (code <= 32 || code === 0xa0 || code === 0xfeff) {
      at += 1;
    } else if (char === '/') {
      readSlash();
    } else if (char === '"' || char === "'") {
      at += 1;
      readText(char);
    } else if (char === '`') {
      at += 1;
      const isTagged = last?.kind === 'name' ? !BEFORE_REGEX.has(last.text) : isMark(last, ')') || isMark(last, ']');
      if (isTagged) open(false);
      tagged.push(isTagged);
      readTemplate();
    } else if (isNameCode(code)) {
      const from = at;
      while (isNameCode(source.charCodeAt(at))) at += 1;
      tokens.push({ kind: code >= 48 && code <= 57 ? 'number' : 'name', text: source.slice(from, at) });
    } else {
      at += 1;
      if (char === '(') open(last?.kind === 'name' && BEFORE_CONDITION.has(last.text));
      else if (char === ')') close();
      else if (char === '}' && braces.pop() === '`') {
        close();
        mark('+');
        readTemplate();
      } else {
        if (char === '{') braces.push('{');
        mark(char);
      }
    }
  }
  return tokens;
}
