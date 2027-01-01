import type { CheerioAPI } from 'cheerio';
import type { AnyNode, Element } from 'domhandler';

function findAll($: CheerioAPI, selector: string): AnyNode[] {
  try {
    return $(selector).toArray();
  } catch {
    return [];
  }
}

export type NearbyReader = (selector: string, item: AnyNode) => Element | undefined;

export function holdersOf(nodes: AnyNode[]): Set<AnyNode> {
  const holders = new Set<AnyNode>();
  for (const node of nodes) {
    for (let at: AnyNode | null = node; at && !holders.has(at); at = at.parent) holders.add(at);
  }
  return holders;
}

export function nearbyReader($: CheerioAPI, items: AnyNode[]): NearbyReader {
  const itemHolders = holdersOf(items);
  const known = new Map<string, { signs: AnyNode[]; isSign: Set<AnyNode>; holders: Set<AnyNode> }>();

  return (selector, item) => {
    if (!known.has(selector)) {
      const signs = findAll($, selector);
      known.set(selector, { signs, isSign: new Set(signs), holders: holdersOf(signs) });
    }
    const { signs, isSign, holders } = known.get(selector)!;

    const beside = (from: AnyNode, step: 'prev' | 'next'): AnyNode[] => {
      for (let at = from[step]; at; at = at[step]) {
        if (holders.has(at) && !itemHolders.has(at)) return signs.filter((sign) => at === sign || $.contains(at as Element, sign as Element));
      }
      return [];
    };

    for (let at: AnyNode | null = item; at; at = at.parent) {
      if (at !== item && isSign.has(at)) return at as Element;
      const before = beside(at, 'prev').at(-1);
      if (before) return before as Element;
      const isShared = at.parent?.children.some((child) => child !== at && itemHolders.has(child));
      const after = isShared ? undefined : beside(at, 'next')[0];
      if (after) return after as Element;
    }
    return undefined;
  };
}
