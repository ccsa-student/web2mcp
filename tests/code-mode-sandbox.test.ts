import { setTimeout as wait } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { executeCodeModeScript } from '../src/server/mcp/codeModeSandbox.js';
import type { McpToolExecutor } from '../src/server/mcp/mcpServerFactory.js';
import type { SiteBlueprint } from '../src/shared/types.js';

const blueprint = {
  slug: 'shop',
  tools: [{ name: 'list', kind: 'collection', params: [], fields: [] }],
} as unknown as SiteBlueprint;

const TOO_MUCH_MEMORY = 'The Code Mode script was stopped because it used too much memory';

function run(
  code: string,
  options: { timeoutMs?: number; callMs?: number; calls?: string[] } = {},
) {
  const executeToolFn = (async (_blueprint: SiteBlueprint, toolName: string) => {
    options.calls?.push(toolName);
    await wait(options.callMs ?? 0);
    return { ok: true, data: [], itemCount: 7, healed: true, durationMs: 1 };
  }) as unknown as McpToolExecutor;
  return executeCodeModeScript({ blueprint, code, executeToolFn, timeoutMs: options.timeoutMs });
}

describe('a Code Mode script', () => {
  it.each([
    ['loops after an await', 'await null; while (true) {}'],
    ['loops after a tool call', 'await site.list(); while (true) {}'],
    ['is stuck in one endless built-in call', 'Array.prototype.includes.call({ length: 2 ** 53 - 1 }, 1);'],
    ['throws an error that never turns into text', 'throw { toString() { while (true) {} } };'],
  ])('that %s is stopped at its time limit while the app keeps running', async (_name, code) => {
    let ticks = 0;
    const ticking = setInterval(() => ticks++, 10);
    const result = await run(`console.log('before'); ${code}`, { timeoutMs: 500 });
    clearInterval(ticking);

    expect(result).toMatchObject({
      ok: false,
      error: 'Code Mode execution timed out after 500ms',
      logs: ['before'],
    });
    expect(result.durationMs).toBeLessThan(3000);
    expect(ticks).toBeGreaterThan(20);
  });

  it.each([
    ['objects', 'const kept = []; while (true) kept.push({ a: 1 });'],
    ['buffers', 'await null; const kept = []; while (true) kept.push(new Uint8Array(5e7).fill(1));'],
  ])('that fills the memory with %s ends with an error', async (_name, code) => {
    expect(await run(code, { timeoutMs: 15000 })).toMatchObject({ ok: false, error: TOO_MUCH_MEMORY });
  });

  it.each([
    ['timed out', 'await site.list();', false],
    ['returned early', 'site.list(); return 1;', true],
  ])('that %s has a result that a late tool call does not change', async (_name, code, ok) => {
    const result = await run(code, { timeoutMs: 300, callMs: 600 });
    const before = structuredClone(result);
    expect(before.ok).toBe(ok);
    expect(before.toolCalls).toEqual([
      { toolName: 'list', ok: false, itemCount: 0, healed: false, durationMs: 0 },
    ]);
    await wait(700);
    expect(result).toEqual(before);
  });

  it('can leave a rejected promise behind', async () => {
    expect(await run("Promise.reject(new Error('lost')); await site.list(); return 3;")).toMatchObject({
      ok: true,
      result: 3,
    });
  });

  it('cannot send more than 1 MB of parameters to a tool', async () => {
    expect(await run("return await site.list({ q: 'x'.repeat(2 ** 20) });")).toMatchObject({
      ok: false,
      error: 'Error: Tool params are larger than 1 MB',
      toolCalls: [],
    });
  });

  it.each([
    ['a search string that cannot be read', "p._entries = [[1]];"],
    ['a search string whose pairs are missing', 'p._entries = undefined;'],
  ])('cannot reach the host process after %s', async (_name, setup) => {
    const code = `const p = new URLSearchParams(''); ${setup} try { return p.toString(); } catch (e) { return e.constructor.constructor('return typeof process')(); }`;
    expect(await run(code)).toMatchObject({ ok: true, result: '' });
  });

  it.each([
    ['a result that is not JSON', "{ type: 'done', json: '{' }"],
    ['a message that is not an object', 'null'],
  ])('ends with an error, not a crash, when the script sends %s', async (_name, message) => {
    const code = `let host; try { await import('node:fs'); } catch (e) { host = e.constructor.constructor('return process')(); } host.send(${message}); return 1;`;
    expect(await run(code)).toMatchObject({
      ok: false,
      error: 'The Code Mode sandbox sent an unreadable message',
    });
  });

  it('cannot call a tool that the site does not have, or go past the call limit, by message', async () => {
    const calls: string[] = [];
    const code = `let host; try { await import('node:fs'); } catch (e) { host = e.constructor.constructor('return process')(); }
for (let i = 0; i < 20; i++) host.send({ type: 'call', id: 100 + i, toolName: 'hidden', params: {} });
for (let i = 0; i < 20; i++) host.send({ type: 'call', id: 200 + i, toolName: 'list', params: {} });
return 1;`;
    const result = await run(code, { calls });
    expect(result).toMatchObject({ ok: true, result: 1 });
    expect(calls).toEqual(Array(10).fill('list'));
    expect(result.toolCalls).toHaveLength(10);
  });
});
