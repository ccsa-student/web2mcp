import { isUrl, linkId, squash, type Item } from './benchmark-grade.js';

export interface PagePair {
  page: string;
  change: string;
  url: string;
  before: string;
  after: string;
  truthBefore: Item[];
  truthAfter: Item[];
}

export interface Answer {
  ok: boolean;
  healed: boolean;
  items: Item[];
  issues: string[];
}

export type Outcome =
  | 'fine'
  | 'false alarm'
  | 'missed'
  | 'warned'
  | 'failed honestly'
  | 'repaired rightly'
  | 'repaired in part'
  | 'repaired wrongly'
  | 'not measured';

export interface RepairGrade {
  needed: boolean;
  outcome: Outcome;
  reason?: string;
}

interface Gap {
  wrong?: string;
  lost?: string;
}

const isEmpty = (value: unknown): boolean => squash(value) === '';
const same = (a: unknown, b: unknown): boolean => (isUrl(a) ? linkId(a) === linkId(b) : squash(a) === squash(b));

function readFields(items: Item[], truth: Item[]): { names: Map<string, string>; unread: string[] } {
  const truthNames = [...new Set(truth.flatMap((row) => Object.keys(row)))];
  const names = new Map<string, string>();
  if (items.length === truth.length) {
    for (const key of new Set(items.flatMap((item) => Object.keys(item)))) {
      const name = truthNames.find((candidate) => truth.every((row, at) => same(items[at][key], row[candidate])));
      if (name) names.set(key, name);
    }
  }
  const read = new Set(names.values());
  return { names, unread: truthNames.filter((name) => !read.has(name)) };
}

function gapOf(items: Item[], truth: Item[], names: Map<string, string>): Gap {
  const fields = [...names];
  const isWrong = (item: Item, row: Item, [key, name]: [string, string]): boolean =>
    !isEmpty(item[key]) && !same(item[key], row[name]);

  if (items.length !== truth.length) {
    const count = `${items.length} items returned, the page shows ${truth.length}`;
    const stray = items.some((item) => !truth.some((row) => !fields.some((field) => isWrong(item, row, field))));
    return stray || items.length > truth.length ? { wrong: count } : { lost: count };
  }

  const gap: Gap = {};
  for (const field of fields) {
    const [key, name] = field;
    const wrong = truth.flatMap((row, at) => (isWrong(items[at], row, field) ? [at] : []));
    const lost = truth.filter((row, at) => isEmpty(items[at][key]) && !isEmpty(row[name])).length;
    if (wrong.length > 0) {
      const [at] = wrong;
      const expected = isEmpty(truth[at][name]) ? 'nothing' : `"${truth[at][name]}"`;
      gap.wrong ??= `${key} is wrong for ${wrong.length} of ${truth.length} items, such as "${items[at][key]}" instead of ${expected}`;
    }
    if (lost > 0) gap.lost ??= `${key} is missing for ${lost} of ${truth.length} items`;
  }
  return gap;
}

export function gradeRepair(pair: PagePair, before: Item[], unrepaired: Item[], answer: Answer): RepairGrade {
  const { names, unread } = readFields(before, pair.truthBefore);
  if (unread.length > 0) {
    return { needed: false, outcome: 'not measured', reason: `the tool did not read ${unread.join(', ')} on the old page` };
  }

  const harm = gapOf(unrepaired, pair.truthAfter, names);
  const left = gapOf(answer.items, pair.truthAfter, names);
  const needed = Boolean(harm.wrong ?? harm.lost);
  const graded = (outcome: Outcome, reason = left.wrong ?? left.lost): RepairGrade => ({
    needed,
    outcome,
    ...(reason ? { reason } : {}),
  });

  if (answer.healed && left.wrong) return graded('repaired wrongly');
  if (answer.healed && left.lost) return graded('repaired in part');
  if (!needed) {
    if (answer.healed) return graded('false alarm', 'repaired although the old tool still read everything');
    if (!answer.ok || answer.issues.length > 0) return graded('false alarm', answer.issues.join('; ') || 'the run failed');
    return graded('fine');
  }
  if (!answer.ok) return graded('failed honestly', answer.issues.join('; '));
  if (answer.healed) return graded('repaired rightly');
  return graded(answer.issues.length > 0 ? 'warned' : 'missed');
}

export function describeTotals(grades: RepairGrade[]): string {
  const among = (rows: RepairGrade[], ...outcomes: Outcome[]): number =>
    rows.filter(({ outcome }) => outcomes.includes(outcome)).length;
  const unmeasured = among(grades, 'not measured');
  const broken = grades.filter(({ needed }) => needed);
  const missed = among(broken, 'missed');
  const fine = among(grades, 'fine');
  const readable = grades.length - unmeasured - broken.length;
  return [
    `Pages that broke the old tool: ${broken.length}`,
    `  noticed ${broken.length - missed}, missed ${missed}`,
    `  repaired rightly ${among(broken, 'repaired rightly')}, in part ${among(broken, 'repaired in part')}, wrongly ${among(broken, 'repaired wrongly')}; only warned ${among(broken, 'warned')}; failed honestly ${among(broken, 'failed honestly')}`,
    `Pages the old tool still read: ${readable}`,
    `  left alone ${fine}, false alarms ${readable - fine}`,
    `Answers that said ok with wrong or incomplete data: ${among(grades, 'missed', 'warned', 'repaired in part', 'repaired wrongly')}`,
    ...(unmeasured > 0 ? [`Not measured: ${unmeasured}`] : []),
  ].join('\n');
}
