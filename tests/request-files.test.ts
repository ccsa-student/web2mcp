import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import {
  createRequestFiles,
  type NewRequest,
  type Outcome,
  type RequestFiles,
} from '../src/server/requests/requestFiles.js';

const MINUTE = 60_000;

const request: NewRequest = {
  siteId: 'site-1',
  siteSlug: 'shop',
  siteName: 'Shop',
  toolName: 'place_order',
  description: 'Places an order',
  url: 'https://shop.test/order',
  values: [{ name: 'note', value: 'MARKER-NOTE' }],
  steps: ['Fill note with "MARKER-NOTE"', 'Click Place order'],
  origin: 'Studio',
  params: { note: 'MARKER-NOTE', amount: 2 },
  recipe: 'recipe-hash',
};

describe('request files', () => {
  let dir: string;
  let clock: number;
  let a: RequestFiles;
  let b: RequestFiles;

  const fileOf = (id: string, name: string) => path.join(dir, 'requests', id, name);
  const stateOf = async (id: string) => (await b.get(id))?.state;

  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'unlatch-requests-'));
    clock = Date.now();
    a = createRequestFiles(dir, () => clock);
    b = createRequestFiles(dir, () => clock);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fsp.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });

  it('lets only one of two processes answer', async () => {
    const { id } = await a.create(request);
    const claims = await Promise.all([a.claim(id, 'send', 'studio'), b.claim(id, 'send', 'ai_app')]);
    expect(claims.filter(Boolean)).toHaveLength(1);

    const other = await a.create(request);
    const [sent] = await Promise.all([
      a.claim(other.id, 'send', 'studio'),
      b.claim(other.id, 'decline', 'ai_app'),
    ]);
    expect(await b.get(other.id)).toMatchObject(
      sent ? { state: 'sending', answeredIn: 'studio' } : { state: 'declined', answeredIn: 'ai_app' },
    );
  });

  it('takes an answer for 15 minutes, and says 2 seconds later that none came', async () => {
    const inTime = await a.create(request);
    const late = await a.create(request);
    clock += 15 * MINUTE - 1;
    expect(await b.claim(inTime.id, 'send', 'studio')).toBe(true);
    clock += 1;
    expect(await b.claim(late.id, 'send', 'studio')).toBe(false);
    clock += 1999;
    expect(await b.get(late.id)).toMatchObject({ ...request, id: late.id, state: 'waiting' });
    clock += 1;
    expect(await stateOf(late.id)).toBe('expired');
  });

  it('shows a no as declined', async () => {
    const { id } = await a.create(request);
    expect(await a.claim(id, 'decline', 'ai_app')).toBe(true);
    expect(await b.get(id)).toMatchObject({
      state: 'declined',
      answeredAt: new Date(clock).toISOString(),
      answeredIn: 'ai_app',
    });
  });

  it('shows a yes as sending, then unclear after 2 minutes', async () => {
    const { id } = await a.create(request);
    await a.claim(id, 'send', 'studio');
    clock += 2 * MINUTE - 1;
    expect(await stateOf(id)).toBe('sending');
    clock += 1;
    expect(await stateOf(id)).toBe('unclear');
  });

  it.each(['', '{"answer":"dec'])('reads the damaged claim %j as a yes', async (text) => {
    const { id } = await a.create(request);
    const file = fileOf(id, 'claim.json');
    const time = new Date(clock);
    await fsp.writeFile(file, text);
    await fsp.utimes(file, time, time);
    expect(await a.claim(id, 'send', 'studio')).toBe(false);
    expect(await b.get(id)).toMatchObject({ state: 'sending', answeredAt: time.toISOString() });
    clock += 2 * MINUTE;
    expect(await stateOf(id)).toBe('unclear');
  });

  it.each<Outcome>([
    { state: 'accepted', note: 'Used "#b"', answerUrl: 'https://shop.test/thanks', data: { text: 'Thanks' } },
    { state: 'unclear', error: 'No answer' },
    { state: 'not_sent', error: 'The tool changed' },
  ])('shows the result $state', async (outcome) => {
    const { id } = await a.create(request);
    await a.claim(id, 'send', 'studio');
    await a.finish(id, outcome);
    expect(await b.get(id)).toMatchObject({ ...outcome, finishedAt: new Date(clock).toISOString() });
  });

  it('replaces unclear with a result that arrives late', async () => {
    const { id } = await a.create(request);
    await a.claim(id, 'send', 'studio');
    clock += 3 * MINUTE;
    expect(await b.list()).toMatchObject([{ id, state: 'unclear' }]);
    await a.finish(id, { state: 'accepted' });
    expect(await b.list()).toMatchObject([{ id, state: 'accepted' }]);
  });

  it('writes no value in plain text', async () => {
    const { id } = await a.create(request);
    await a.claim(id, 'send', 'studio');
    await a.finish(id, { state: 'accepted', data: 'MARKER-NOTE' });
    const names = await fsp.readdir(path.join(dir, 'requests', id));
    expect(names.sort()).toEqual(['claim.json', 'request.json', 'result.json']);
    for (const name of names) {
      expect(await fsp.readFile(fileOf(id, name), 'utf8')).not.toContain('MARKER-NOTE');
    }
  });

  it('still shows the others when one request is damaged', async () => {
    const damaged = await a.create(request);
    const intact = await a.create(request);
    const file = fileOf(damaged.id, 'request.json');
    const text = await fsp.readFile(file, 'utf8');
    await fsp.writeFile(file, text.slice(0, text.length / 2));
    expect(await b.list()).toMatchObject([{ id: intact.id }]);
    expect(await b.get(damaged.id)).toBeUndefined();
    expect(await b.claim(damaged.id, 'send', 'studio')).toBe(false);
    expect(await b.claim(intact.id, 'send', 'studio')).toBe(true);
  });

  it('accepts only six digits as a number', async () => {
    const { id } = await a.create(request);
    const folder = path.join(dir, 'requests', id);
    await fsp.cp(folder, path.join(dir, 'sites'), { recursive: true });
    await fsp.cp(folder, path.join(dir, 'requests', '12345'), { recursive: true });
    expect(await a.get('../sites')).toBeUndefined();
    expect(await a.get('12345')).toBeUndefined();
  });

  it('draws again when a number is taken', async () => {
    const draw = vi.spyOn(crypto, 'randomInt') as unknown as MockInstance<() => number>;
    draw.mockReturnValueOnce(123456).mockReturnValueOnce(123456).mockReturnValueOnce(654321);
    expect((await a.create(request)).id).toBe('123456');
    expect((await b.create(request)).id).toBe('654321');
  });

  it('keeps 200 by removing the oldest finished one', async () => {
    const add = async () => {
      clock += 1;
      return (await a.create(request)).id;
    };
    const waiting = await add();
    const sending = await add();
    const oldest = await add();
    const newer = await add();
    await a.claim(sending, 'send', 'studio');
    await a.claim(oldest, 'decline', 'studio');
    await a.claim(newer, 'decline', 'studio');
    clock += 1;
    await Promise.all(Array.from({ length: 195 }, () => a.create(request)));
    await add();
    expect(await b.list()).toHaveLength(200);
    const last = await add();
    const ids = (await b.list()).map(({ id }) => id);
    expect(ids).toHaveLength(200);
    expect(ids[0]).toBe(last);
    expect(ids.slice(-3)).toEqual([newer, sending, waiting]);
  });

  it('clears only what is finished', async () => {
    const waiting = await a.create(request);
    const sending = await a.create(request);
    const declined = await a.create(request);
    const accepted = await a.create(request);
    await a.claim(sending.id, 'send', 'studio');
    await a.claim(declined.id, 'decline', 'studio');
    await a.claim(accepted.id, 'send', 'studio');
    await a.finish(accepted.id, { state: 'accepted' });
    await b.clearFinished();
    const left = await fsp.readdir(path.join(dir, 'requests'));
    expect(left.sort()).toEqual([waiting.id, sending.id].sort());
  });

  it('does not bring back a cleared request when its result arrives', async () => {
    const { id } = await a.create(request);
    await a.claim(id, 'send', 'studio');
    clock += 2 * MINUTE;
    await b.clearFinished();
    await a.finish(id, { state: 'accepted' });
    expect(await fsp.readdir(path.join(dir, 'requests'))).toEqual([]);
  });

  it('stays answered when clearing breaks off', async () => {
    const { id } = await a.create(request);
    await a.claim(id, 'decline', 'studio');
    const rm = fsp.rm;
    vi.spyOn(fsp, 'rm').mockImplementation(async (target, options) => {
      if (path.basename(String(target)) !== id) return rm(target, options);
      await rm(path.join(String(target), 'claim.json'), options);
      throw Object.assign(new Error('locked'), { code: 'EBUSY' });
    });
    await a.clearFinished();
    expect(await a.list()).toEqual([]);
    expect(await b.get(id)).toBeUndefined();
    expect(await b.claim(id, 'send', 'studio')).toBe(false);
  });

  it('refuses a yes that arrives after the request was cleared', async () => {
    const { id } = await a.create(request);
    const write = fsp.writeFile;
    vi.spyOn(fsp, 'writeFile').mockImplementationOnce(async (...args) => {
      expect(await b.claim(id, 'send', 'ai_app')).toBe(true);
      await fsp.rm(fileOf(id, 'request.json'));
      await fsp.rm(fileOf(id, 'claim.json'));
      return write(...args);
    });
    expect(await a.claim(id, 'send', 'studio')).toBe(false);
  });

  it('never shows a request being cleared as waiting', async () => {
    const { id } = await a.create(request);
    await a.claim(id, 'decline', 'studio');
    const read = fsp.readFile as (...args: unknown[]) => Promise<string>;
    let cleared = false;
    vi.spyOn(fsp, 'readFile').mockImplementation(async (...args) => {
      const text = await read(...args);
      if (!cleared && path.basename(String(args[0])) === 'request.json') {
        cleared = true;
        await a.clearFinished();
      }
      return text;
    });
    expect(await stateOf(id)).not.toBe('waiting');
    expect(cleared).toBe(true);
  });

  it('does not read finished requests again', async () => {
    const { id } = await a.create(request);
    await a.claim(id, 'send', 'studio');
    await a.finish(id, { state: 'accepted' });
    await b.list();
    const read = vi.spyOn(fsp, 'readFile');
    expect(await b.list()).toMatchObject([{ id, state: 'accepted' }]);
    expect(read).not.toHaveBeenCalled();
    await a.clearFinished();
    expect(await b.list()).toEqual([]);
  });
});
