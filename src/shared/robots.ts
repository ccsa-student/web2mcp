import type { RobotsRule, SiteBranch } from './types.js';

function normalize(path: string): string {
  return encodeURI(path).replace(/%25([\da-f]{2})/gi, (_, hex: string) => {
    const char = String.fromCharCode(Number.parseInt(hex, 16));
    return /[\w.~-]/.test(char) ? char : `%${hex.toUpperCase()}`;
  });
}

function matches(rule: string, address: string): boolean {
  const toTheEnd = rule.endsWith('$');
  const [start, ...parts] = (toTheEnd ? rule.slice(0, -1) : rule).split('*');
  if (!address.startsWith(start)) return false;
  if (toTheEnd && parts.length === 0) return address === start;
  const end = toTheEnd ? parts.pop()! : '';
  let position = start.length;
  for (const part of parts) {
    const found = address.indexOf(part, position);
    if (found < 0) return false;
    position = found + part.length;
  }
  return address.endsWith(end) && address.length - end.length >= position;
}

const strongestFirst = new WeakMap<RobotsRule[], RobotsRule[]>();

function sortRules(rules: RobotsRule[]): RobotsRule[] {
  const known = strongestFirst.get(rules);
  if (known) return known;
  const sorted = rules
    .filter(({ path }) => path)
    .map(({ allow, path }) => ({ allow, path: normalize(path) }))
    .sort((a, b) => b.path.length - a.path.length || Number(b.allow) - Number(a.allow));
  strongestFirst.set(rules, sorted);
  return sorted;
}

export function isDisallowed(rules: RobotsRule[] | undefined, url: string): boolean {
  if (!rules?.length) return false;
  const { pathname, search } = new URL(url);
  const address = normalize(pathname + search);
  return sortRules(rules).find(({ path }) => matches(path, address))?.allow === false;
}

export function isBranchDisallowed(rules: RobotsRule[] | undefined, { samples }: SiteBranch): boolean {
  return samples.every((url) => isDisallowed(rules, url));
}
