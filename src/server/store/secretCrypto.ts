import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';

const ENC_PREFIX = 'enc:v1:';
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEX_KEY_RE = /^[0-9a-fA-F]{64}$/;
const SENSITIVE_HEADER_RE =
  /(auth|token|secret|api[-_]?key|cookie|password|passwd|credential|bearer|session|key)/i;

export interface SecretCrypto {
  readonly dataDir: string;
  readonly keyFilePath: string;
  encryptSecret(plaintext: string): Promise<string>;
  decryptSecret(value: string): Promise<string>;
}

export function isEncryptedSecret(value: unknown): value is string {
  if (typeof value !== 'string' || !value.startsWith(ENC_PREFIX)) {
    return false;
  }
  const parts = value.slice(ENC_PREFIX.length).split(':');
  return parts.length === 3 && parts.every((part) => part.length > 0);
}

export function isSensitiveHeaderName(headerName: string): boolean {
  return SENSITIVE_HEADER_RE.test(headerName.trim());
}

function parseKeyMaterial(raw: string): Buffer {
  const trimmed = raw.trim();
  if (HEX_KEY_RE.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }
  return crypto.createHash('sha256').update(trimmed, 'utf8').digest();
}

export function createSecretCrypto(
  dataDir: string,
  env: NodeJS.ProcessEnv = process.env,
): SecretCrypto {
  const resolvedDir = path.resolve(dataDir);
  const keyFilePath = path.join(resolvedDir, '.secret.key');
  let cachedFileKey: Buffer | undefined;

  async function loadOrCreateFileKey(): Promise<Buffer> {
    if (cachedFileKey) {
      return cachedFileKey;
    }

    try {
      const existing = (await fsp.readFile(keyFilePath, 'utf8')).trim();
      if (existing.length > 0) {
        cachedFileKey = parseKeyMaterial(existing);
        return cachedFileKey;
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT') {
        throw err;
      }
    }

    await fsp.mkdir(resolvedDir, { recursive: true });
    const generatedHex = crypto.randomBytes(KEY_BYTES).toString('hex');
    const tmpPath = `${keyFilePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    await fsp.writeFile(tmpPath, `${generatedHex}\n`, { encoding: 'utf8', mode: 0o600 });

    try {
      await fsp.link(tmpPath, keyFilePath);
      await fsp.unlink(tmpPath).catch(() => undefined);
      await fsp.chmod(keyFilePath, 0o600).catch(() => undefined);
      cachedFileKey = Buffer.from(generatedHex, 'hex');
      return cachedFileKey;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EEXIST') {
        await fsp.unlink(tmpPath).catch(() => undefined);
        const existing = (await fsp.readFile(keyFilePath, 'utf8')).trim();
        if (existing.length > 0) {
          cachedFileKey = parseKeyMaterial(existing);
          return cachedFileKey;
        }
      }
      await fsp.rename(tmpPath, keyFilePath);
      await fsp.chmod(keyFilePath, 0o600).catch(() => undefined);
      cachedFileKey = Buffer.from(generatedHex, 'hex');
      return cachedFileKey;
    }
  }

  async function resolveKey(): Promise<Buffer> {
    const envMasterKey = env.WEB2MCP_MASTER_KEY?.trim();
    if (envMasterKey && envMasterKey.length > 0) {
      return parseKeyMaterial(envMasterKey);
    }
    return loadOrCreateFileKey();
  }

  return {
    dataDir: resolvedDir,
    keyFilePath,

    async encryptSecret(plaintext: string): Promise<string> {
      if (isEncryptedSecret(plaintext)) {
        return plaintext;
      }
      const key = await resolveKey();
      const iv = crypto.randomBytes(IV_BYTES);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return `${ENC_PREFIX}${iv.toString('base64')}:${tag.toString('base64')}:${ciphertext.toString('base64')}`;
    },

    async decryptSecret(value: string): Promise<string> {
      if (!isEncryptedSecret(value)) {
        return value;
      }
      const [ivB64, tagB64, cipherB64] = value.slice(ENC_PREFIX.length).split(':');
      const iv = Buffer.from(ivB64, 'base64');
      const tag = Buffer.from(tagB64, 'base64');
      const ciphertext = Buffer.from(cipherB64, 'base64');
      if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
        throw new Error('Malformed encrypted secret payload');
      }
      const key = await resolveKey();
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    },
  };
}
