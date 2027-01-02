import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installMcpClientConfig } from '../src/cli/clientInstaller.js';
import { resolveDefaultDataDir } from '../src/server/store/dataDir.js';
import { adoptFormerEnv } from '../src/server/store/envLoader.js';
import { createSessionVault } from '../src/server/store/sessionVault.js';
import { FORMER_NAME } from '../src/shared/formerName.js';

let dir = '';
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unlatch-former-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('what was saved under the former name', () => {
  it('stays in use as the data folder until a new one exists', () => {
    const folder = () => resolveDefaultDataDir({ XDG_DATA_HOME: dir }, 'linux', dir);
    expect(folder()).toBe(path.join(dir, 'unlatch'));
    fs.mkdirSync(path.join(dir, FORMER_NAME));
    expect(folder()).toBe(path.join(dir, FORMER_NAME));
    fs.mkdirSync(path.join(dir, 'unlatch'));
    expect(folder()).toBe(path.join(dir, 'unlatch'));
  });

  it('counts as environment variables where the new ones are not set', () => {
    const former = FORMER_NAME.toUpperCase();
    const env: NodeJS.ProcessEnv = { [`${former}_API_TOKEN`]: 'old', [`${former}_MASTER_KEY`]: 'key', UNLATCH_API_TOKEN: 'new' };
    adoptFormerEnv(env);
    expect(env).toMatchObject({ UNLATCH_API_TOKEN: 'new', UNLATCH_MASTER_KEY: 'key' });
  });

  it('still opens a saved login', async () => {
    const secret = 'a'.repeat(64);
    const [salt, iv] = [crypto.randomBytes(16), crypto.randomBytes(12)];
    const vault = createSessionVault(dir);
    await vault.saveSession('site_1', { cookies: [], origins: [] });
    fs.writeFileSync(path.join(dir, '.session-key'), secret);
    const cipher = crypto.createCipheriv('aes-256-gcm', crypto.scryptSync(secret, salt, 32), iv);
    cipher.setAAD(Buffer.from(`${FORMER_NAME}:session:v1:site_1`));
    const storageState = { cookies: [{ name: 'sid', value: '1', domain: 'shop.example', path: '/', expires: -1 }], origins: [] };
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify({ storageState, updatedAt: '2026-01-01' })), cipher.final()]);
    const [file] = fs.readdirSync(vault.sessionsDir);
    fs.writeFileSync(
      path.join(vault.sessionsDir, file),
      JSON.stringify({
        version: 1,
        alg: 'aes-256-gcm',
        salt: salt.toString('base64'),
        iv: iv.toString('base64'),
        tag: cipher.getAuthTag().toString('base64'),
        ciphertext: ciphertext.toString('base64'),
      }),
    );
    expect((await vault.loadSession('site_1'))?.cookies).toMatchObject([{ name: 'sid', value: '1' }]);
  });

  it('is replaced in the config of an AI app', async () => {
    const configPath = path.join(dir, 'mcp.json');
    fs.writeFileSync(configPath, JSON.stringify({ mcpServers: { [`${FORMER_NAME}-books`]: {}, other: {} } }));
    await installMcpClientConfig({ client: 'cursor', slug: 'books', mode: 'stdio', dataDir: dir, configPath });
    expect(Object.keys(JSON.parse(fs.readFileSync(configPath, 'utf8')).mcpServers)).toEqual(['other', 'unlatch-books']);
  });
});
