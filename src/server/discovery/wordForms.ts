const IRREGULAR = new Map(
  [
    'people person, men man, women woman, children child, mice mouse, geese goose, feet foot, teeth tooth',
    'leaves leaf, lives life, knives knife, wives wife, halves half, shelves shelf, wolves wolf, thieves thief, loaves loaf',
    'movies movie, cookies cookie, zombies zombie, calories calorie, selfies selfie, hoodies hoodie, smoothies smoothie, rookies rookie, brownies brownie',
    'caches cache, niches niche, headaches headache, quizzes quiz, axes axis, shoes shoe, toes toe, canoes canoe, menus menu, gurus guru, uses use, excuses excuse',
    'lenses lens, canvases canvas, atlases atlas, gases gas, indices index, vertices vertex, matrices matrix, appendices appendix, criteria criterion, phenomena phenomenon',
  ].flatMap((line) => line.split(', ').map((pair) => pair.split(' ') as [string, string])),
);
const UNCHANGED = new Set(
  'news press staff series species sales means headquarters analytics politics physics economics mathematics statistics logistics electronics athletics lens canvas atlas gas bias alias'.split(' '),
);

function singularOf(word: string): string {
  const irregular = IRREGULAR.get(word);
  if (irregular) return irregular;
  if (UNCHANGED.has(word) || word.length <= 2 || /(?:ss|us|[aeoy]sis)$/.test(word)) return word;
  if (/(?:analy|cri|the|diagno|progno)ses$/.test(word)) return word.replace(/es$/, 'is');
  if (/.{2}ies$/.test(word)) return word.replace(/ies$/, 'y');
  if (/(?:ss|sh|ch|x|zz|ias|[^aeo]us|o)es$/.test(word)) return word.slice(0, -2);
  return word.replace(/s$/, '');
}

export function toSingularEntity(entity: string): string {
  return entity.replace(/[^_]+$/, singularOf) || 'item';
}

export function pluralizeEntity(token: string): string {
  const lower = token.toLowerCase();
  const irregular = [...IRREGULAR].find((forms) => forms.includes(lower));
  if (irregular) return irregular[0];
  if (lower === 'bias') return 'biases';
  if (lower.endsWith('s') || UNCHANGED.has(lower)) return lower;
  if (lower.length >= 2 && lower.endsWith('y') && !/[aeiou]y$/.test(lower)) {
    return `${lower.slice(0, -1)}ies`;
  }
  return `${lower}s`;
}
