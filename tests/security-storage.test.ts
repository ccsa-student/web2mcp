import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SiteBlueprint, ToolSpec } from '../src/shared/types.js';
import { createBlueprintStore } from '../src/server/store/blueprintStore.js';
import { getDefaultDataDir, resolveDefaultDataDir } from '../src/server/store/dataDir.js';
import {
  createSecretCrypto,
  isEncryptedSecret,
} from '../src/server/store/secretCrypto.js';
import { isSensitiveHeaderName } from '../src/shared/headerNames.js';
import { createSessionVault } from '../src/server/store/sessionVault.js';

function makeTool(): ToolSpec {
  return {
    id: 'tool_items',
    name: 'list_items',
    description: 'List items',
    kind: 'collection',
    method: 'GET',
    urlTemplate: 'https://example.com/items',
    containerSelector: 'article.item',
    containerFallbackSelectors: ['.item'],
    minItems: 1,
    params: [],
    fields: [
      {
        name: 'title',
        description: 'Item title',
        strategy: 'css',
        selector: 'h2',
        fallbackSelectors: ['h3'],
        valueType: 'text',
        required: true,
        fingerprint: {
          valueType: 'text',
          lengthMin: 3,
          lengthMax: 50,
          lengthAvg: 15,
          semanticTokens: ['title'],
          preferredTags: ['h2'],
          attributeHints: [],
          structuralDepth: 1,
          sampleValues: ['Sample Title'],
        },
      },
    ],
  };
}

function makeBlueprint(overrides: Partial<SiteBlueprint> = {}): SiteBlueprint {
  const now = new Date().toISOString();
  return {
    id: 'site_sec_1',
    slug: 'secure-site',
    name: 'Secure Site',
    url: 'https://example.com/items',
    origin: 'https://example.com',
    description: 'Site with sensitive headers',
    status: 'healthy',
    version: 1,
    tools: [makeTool()],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('security-storage: encryption at rest & unified dataDir', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'unlatch-sec-storage-'));
  });

  afterEach(async () => {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it('encrypts LLM apiKey and webhook secret at rest with enc:v1: and leaves zero plaintext on disk', async () => {
    const store = createBlueprintStore(tmpDir);
    const plainApiKey = 'sk-openrouter-super-secret-value-987654321';
    const plainWebhookSecret = 'whsec_ultra_sensitive_signing_secret_42';

    await store.updateSettings({
      llm: {
        provider: 'openrouter',
        enabled: true,
        model: 'openai/gpt-4o-mini',
        apiKey: plainApiKey,
      },
      webhook: {
        enabled: true,
        url: 'https://hooks.example.com/unlatch',
        secret: plainWebhookSecret,
      },
    });

    const keyPath = path.join(tmpDir, '.secret.key');
    expect(fs.existsSync(keyPath)).toBe(true);

    const rawSettingsText = await fsp.readFile(path.join(tmpDir, 'settings.json'), 'utf8');
    expect(rawSettingsText).not.toContain(plainApiKey);
    expect(rawSettingsText).not.toContain(plainWebhookSecret);

    const parsedDisk = JSON.parse(rawSettingsText) as {
      llm: { apiKey?: string };
      webhook?: { secret?: string };
    };
    expect(isEncryptedSecret(parsedDisk.llm.apiKey)).toBe(true);
    expect(isEncryptedSecret(parsedDisk.webhook?.secret)).toBe(true);
    expect(parsedDisk.llm.apiKey?.startsWith('enc:v1:')).toBe(true);
    expect(parsedDisk.webhook?.secret?.startsWith('enc:v1:')).toBe(true);
  });

  it('transparently decrypts secrets on fresh store reload while masking them in getPublicSettings()', async () => {
    const store1 = createBlueprintStore(tmpDir);
    const plainApiKey = 'sk-ant-api03-live-secret-token-xyz123';
    const plainWebhookSecret = 'whsec_reload_verification_999';

    await store1.updateSettings({
      llm: {
        provider: 'anthropic',
        enabled: true,
        apiKey: plainApiKey,
      },
      webhook: {
        enabled: true,
        url: 'https://hooks.example.com/alerts',
        secret: plainWebhookSecret,
      },
    });

    const store2 = createBlueprintStore(tmpDir);
    const internal = await store2.getSettings();
    expect(internal.llm.apiKey).toBe(plainApiKey);
    expect(internal.webhook?.secret).toBe(plainWebhookSecret);

    const pub = await store2.getPublicSettings();
    expect(pub.llm.hasApiKey).toBe(true);
    expect(pub.llm.apiKeyMasked).toBe('sk-***123');
    expect('apiKey' in pub.llm).toBe(false);
    expect(pub.webhook?.hasSecret).toBe(true);
    expect(pub.webhook?.secretMasked).toBe('whs***999');
    expect(pub.webhook && 'secret' in pub.webhook).toBe(false);

    const pubSerialized = JSON.stringify(pub);
    expect(pubSerialized).not.toContain(plainApiKey);
    expect(pubSerialized).not.toContain(plainWebhookSecret);
    expect(pubSerialized).not.toContain('enc:v1:');
  });

  it('reads legacy plaintext settings.json cleanly and migrates secrets to encrypted ciphertext', async () => {
    const legacyApiKey = 'sk-legacy-plaintext-key-555666';
    const legacyWebhookSecret = 'whsec_legacy_plaintext_777888';
    const legacySettings = {
      llm: {
        provider: 'openai',
        enabled: true,
        model: 'gpt-4o-mini',
        apiKey: legacyApiKey,
        timeoutMs: 20000,
      },
      webhook: {
        enabled: true,
        url: 'https://hooks.example.com/legacy',
        secret: legacyWebhookSecret,
        notifyOnHeal: true,
        notifyOnFailure: true,
        notifyOnAuthExpired: true,
      },
      watchdogIntervalSeconds: 60,
      watchdogEnabled: false,
      allowLocalhost: false,
      defaultTimeoutMs: 12000,
      maxRetries: 2,
      updatedAt: new Date().toISOString(),
    };

    const settingsPath = path.join(tmpDir, 'settings.json');
    await fsp.writeFile(settingsPath, `${JSON.stringify(legacySettings, null, 2)}\n`, 'utf8');

    const store = createBlueprintStore(tmpDir);
    const loaded = await store.getSettings();
    expect(loaded.llm.apiKey).toBe(legacyApiKey);
    expect(loaded.webhook?.secret).toBe(legacyWebhookSecret);

    await store.updateSettings({ maxRetries: 3 });

    const diskAfterSave = await fsp.readFile(settingsPath, 'utf8');
    expect(diskAfterSave).not.toContain(legacyApiKey);
    expect(diskAfterSave).not.toContain(legacyWebhookSecret);
    const parsedDisk = JSON.parse(diskAfterSave) as {
      llm: { apiKey?: string };
      webhook?: { secret?: string };
    };
    expect(isEncryptedSecret(parsedDisk.llm.apiKey)).toBe(true);
    expect(isEncryptedSecret(parsedDisk.webhook?.secret)).toBe(true);

    const reloaded = await createBlueprintStore(tmpDir).getSettings();
    expect(reloaded.llm.apiKey).toBe(legacyApiKey);
    expect(reloaded.webhook?.secret).toBe(legacyWebhookSecret);
    expect(reloaded.maxRetries).toBe(3);
  });

  it('encrypts sensitive site.headers at rest in sites.json and revisions while decrypting transparently on load', async () => {
    const store = createBlueprintStore(tmpDir);
    const authValue = 'Bearer super-secret-jwt-token-abc987';
    const apiKeyValue = 'xak_live_header_secret_444555';
    const cookieValue = 'session_id=top_secret_cookie_value_111';
    const acceptValue = 'application/json';

    expect(isSensitiveHeaderName('Authorization')).toBe(true);
    expect(isSensitiveHeaderName('X-API-Key')).toBe(true);
    expect(isSensitiveHeaderName('Cookie')).toBe(true);
    expect(isSensitiveHeaderName('Accept')).toBe(false);

    const bp = makeBlueprint({
      headers: {
        Authorization: authValue,
        'X-API-Key': apiKeyValue,
        Cookie: cookieValue,
        Accept: acceptValue,
      },
    });

    await store.saveSite(bp);

    const rawSitesText = await fsp.readFile(path.join(tmpDir, 'sites.json'), 'utf8');
    expect(rawSitesText).not.toContain(authValue);
    expect(rawSitesText).not.toContain(apiKeyValue);
    expect(rawSitesText).not.toContain(cookieValue);
    expect(rawSitesText).toContain(acceptValue);

    const parsedSites = JSON.parse(rawSitesText) as SiteBlueprint[];
    expect(isEncryptedSecret(parsedSites[0].headers?.Authorization)).toBe(true);
    expect(isEncryptedSecret(parsedSites[0].headers?.['X-API-Key'])).toBe(true);
    expect(isEncryptedSecret(parsedSites[0].headers?.Cookie)).toBe(true);
    expect(parsedSites[0].headers?.Accept).toBe(acceptValue);

    const rawRevText = await fsp.readFile(
      path.join(tmpDir, 'revisions', `${bp.id}.json`),
      'utf8',
    );
    expect(rawRevText).not.toContain(authValue);
    expect(rawRevText).not.toContain(apiKeyValue);
    expect(rawRevText).not.toContain(cookieValue);

    const freshStore = createBlueprintStore(tmpDir);
    const loaded = await freshStore.getSite(bp.id);
    expect(loaded?.headers).toEqual({
      Authorization: authValue,
      'X-API-Key': apiKeyValue,
      Cookie: cookieValue,
      Accept: acceptValue,
    });

    const rev = await freshStore.getRevision(bp.id, 1);
    expect(rev?.blueprint.headers).toEqual({
      Authorization: authValue,
      'X-API-Key': apiKeyValue,
      Cookie: cookieValue,
      Accept: acceptValue,
    });
  });

  it('supports UNLATCH_MASTER_KEY env override without creating .secret.key', async () => {
    const cryptoHelper = createSecretCrypto(tmpDir, {
      UNLATCH_MASTER_KEY: 'custom-master-passphrase-for-ci',
    });
    const secret = 'sk-env-master-key-test-12345';
    const encrypted = await cryptoHelper.encryptSecret(secret);
    expect(isEncryptedSecret(encrypted)).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, '.secret.key'))).toBe(false);

    const decrypted = await cryptoHelper.decryptSecret(encrypted);
    expect(decrypted).toBe(secret);
  });

  it('unifies resolveDefaultDataDir across store, sessionVault, CLI, and Electron desktop main', async () => {
    expect(getDefaultDataDir).toBe(resolveDefaultDataDir);

    const envOverride = resolveDefaultDataDir(
      { UNLATCH_DATA_DIR: tmpDir },
      'win32',
      'C:\\Users\\alice',
    );
    expect(envOverride).toBe(path.resolve(tmpDir));

    const winDir = resolveDefaultDataDir(
      { APPDATA: 'C:\\Users\\alice\\AppData\\Roaming' },
      'win32',
      'C:\\Users\\alice',
    );
    expect(winDir).toBe(path.join('C:\\Users\\alice\\AppData\\Roaming', 'unlatch'));

    const macDir = resolveDefaultDataDir({}, 'darwin', '/Users/alice');
    expect(macDir).toBe(path.join('/Users/alice', 'Library', 'Application Support', 'unlatch'));

    const linuxDir = resolveDefaultDataDir(
      { XDG_DATA_HOME: '/home/alice/.data' },
      'linux',
      '/home/alice',
    );
    expect(linuxDir).toBe(path.join('/home/alice/.data', 'unlatch'));

    const prevEnv = process.env.UNLATCH_DATA_DIR;
    process.env.UNLATCH_DATA_DIR = tmpDir;
    try {
      const expected = resolveDefaultDataDir();
      const defaultStore = createBlueprintStore();
      const defaultVault = createSessionVault();
      expect(defaultStore.dataDir).toBe(expected);
      expect(defaultVault.dataDir).toBe(expected);
    } finally {
      if (prevEnv === undefined) {
        delete process.env.UNLATCH_DATA_DIR;
      } else {
        process.env.UNLATCH_DATA_DIR = prevEnv;
      }
    }

    const desktopMainSource = await fsp.readFile(
      path.resolve(process.cwd(), 'desktop', 'src', 'main.ts'),
      'utf8',
    );
    expect(desktopMainSource).toContain("path.join(bundleRoot, 'server', 'store', 'dataDir.js')");
    expect(desktopMainSource).toContain('resolveDefaultDataDir');
    expect(desktopMainSource).not.toContain("app.getPath('userData')");

    const cliSource = await fsp.readFile(
      path.resolve(process.cwd(), 'src', 'cli', 'index.ts'),
      'utf8',
    );
    expect(cliSource).toContain('resolveDefaultDataDir');
  });
});
