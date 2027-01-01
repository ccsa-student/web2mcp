import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { REQUEST_LIMITS, isFinished } from '../../shared/requests.js';
import type { ActionRequest, AnswerPlace, RequestState } from '../../shared/types.js';
import { atomicWriteJson } from '../store/blueprintStore.js';
import { createSecretCrypto } from '../store/secretCrypto.js';

export interface NewRequest
  extends Pick<
    ActionRequest,
    | 'siteId'
    | 'siteSlug'
    | 'siteName'
    | 'toolName'
    | 'description'
    | 'url'
    | 'values'
    | 'steps'
    | 'origin'
    | 'warning'
  > {
  params: Record<string, unknown>;
  recipe: string;
}

export type StoredRequest = ActionRequest & Pick<NewRequest, 'params' | 'recipe'>;

export interface Outcome {
  state: 'accepted' | 'unclear' | 'not_sent';
  error?: string;
  note?: string;
  answerUrl?: string;
  data?: unknown;
}

export interface RequestFiles {
  create(request: NewRequest): Promise<StoredRequest>;
  get(id: string): Promise<StoredRequest | undefined>;
  list(): Promise<StoredRequest[]>;
  claim(id: string, answer: 'send' | 'decline', where: AnswerPlace): Promise<boolean>;
  finish(id: string, outcome: Outcome): Promise<void>;
  clearFinished(): Promise<void>;
}

type SavedRequest = Omit<StoredRequest, 'state'>;
type SavedResult = Outcome & { finishedAt: string };

interface Claim {
  answer: 'send' | 'decline';
  where?: AnswerPlace;
  at: string;
}

const LATE_ANSWER_MS = 2000;
const REQUEST_ID = /^\d{6}$/;
const REMOVAL = { recursive: true, force: true, maxRetries: 3, retryDelay: 50 };

function codeOf(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException)?.code;
}

export function createRequestFiles(dataDir: string, now: () => number = Date.now): RequestFiles {
  const root = path.join(dataDir, 'requests');
  const secrets = createSecretCrypto(dataDir);
  let settled = new Map<string, StoredRequest>();

  const folderOf = (id: string) => path.join(root, id);
  const fileOf = (id: string, name: string) => path.join(root, id, name);
  const isoTime = (ms: number) => new Date(ms).toISOString();

  async function save(id: string, name: string, data: SavedRequest | SavedResult): Promise<void> {
    await atomicWriteJson(fileOf(id, name), await secrets.encryptSecret(JSON.stringify(data)));
  }

  async function load<T>(id: string, name: string): Promise<T | undefined> {
    try {
      const encrypted = JSON.parse(await fsp.readFile(fileOf(id, name), 'utf8'));
      return JSON.parse(await secrets.decryptSecret(encrypted)) as T;
    } catch {
      return undefined;
    }
  }

  async function loadClaim(id: string): Promise<Claim | undefined> {
    const file = fileOf(id, 'claim.json');
    const stat = await fsp.stat(file).catch(() => undefined);
    if (!stat) return undefined;
    try {
      return JSON.parse(await fsp.readFile(file, 'utf8')) as Claim;
    } catch {
      return { answer: 'send', at: stat.mtime.toISOString() };
    }
  }

  function stateOf(expiresAt: string, claim?: Claim, result?: SavedResult): RequestState {
    if (result) return result.state;
    if (!claim) return now() < Date.parse(expiresAt) + LATE_ANSWER_MS ? 'waiting' : 'expired';
    if (claim.answer === 'decline') return 'declined';
    return now() < Date.parse(claim.at) + REQUEST_LIMITS.sendingMs ? 'sending' : 'unclear';
  }

  async function get(id: string): Promise<StoredRequest | undefined> {
    if (!REQUEST_ID.test(id)) return undefined;
    const result = await load<SavedResult>(id, 'result.json');
    const claim = await loadClaim(id);
    const request = await load<SavedRequest>(id, 'request.json');
    if (!request) return undefined;
    return {
      ...request,
      ...result,
      state: stateOf(request.expiresAt, claim, result),
      ...(claim && { answeredAt: claim.at, answeredIn: claim.where }),
    };
  }

  async function savedIds(): Promise<string[]> {
    try {
      return (await fsp.readdir(root)).filter((name) => REQUEST_ID.test(name));
    } catch (err) {
      if (codeOf(err) === 'ENOENT') return [];
      throw err;
    }
  }

  function isSettled({ state, finishedAt, expiresAt }: StoredRequest): boolean {
    if (state === 'expired') return now() > Date.parse(expiresAt) + REQUEST_LIMITS.sendingMs;
    return state === 'declined' || finishedAt !== undefined;
  }

  async function list(): Promise<StoredRequest[]> {
    const ids = await savedIds();
    const requests = (await Promise.all(ids.map((id) => settled.get(id) ?? get(id)))).filter(
      (request) => request !== undefined,
    );
    settled = new Map(requests.filter(isSettled).map((request) => [request.id, request]));
    return requests.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async function remove(id: string): Promise<void> {
    await fsp.rm(fileOf(id, 'request.json'), REMOVAL);
    settled.delete(id);
    await fsp.rm(folderOf(id), REMOVAL);
  }

  async function removeFinished(requests: StoredRequest[], count = requests.length): Promise<void> {
    const finished = requests.filter(({ state }) => isFinished(state));
    await Promise.allSettled(finished.slice(-count).map(({ id }) => remove(id)));
  }

  async function reserveId(): Promise<string> {
    await fsp.mkdir(root, { recursive: true });
    while (true) {
      const id = String(crypto.randomInt(100_000, 1_000_000));
      try {
        await fsp.mkdir(folderOf(id));
        return id;
      } catch (err) {
        if (codeOf(err) !== 'EEXIST') throw err;
      }
    }
  }

  return {
    get,
    list,

    async create(request) {
      const requests = await list();
      const excess = requests.length + 1 - REQUEST_LIMITS.kept;
      if (excess > 0) await removeFinished(requests, excess);
      const id = await reserveId();
      const createdAt = now();
      const saved: SavedRequest = {
        ...request,
        id,
        createdAt: isoTime(createdAt),
        expiresAt: isoTime(createdAt + REQUEST_LIMITS.expiresMs),
      };
      await save(id, 'request.json', saved);
      return { ...saved, state: 'waiting' };
    },

    async claim(id, answer, where) {
      const request = await get(id);
      if (request?.state !== 'waiting' || now() >= Date.parse(request.expiresAt)) return false;
      const claim: Claim = { answer, where, at: isoTime(now()) };
      try {
        await fsp.writeFile(fileOf(id, 'claim.json'), JSON.stringify(claim), { flag: 'wx', flush: true });
      } catch (err) {
        if (codeOf(err) === 'EEXIST' || codeOf(err) === 'ENOENT') return false;
        throw err;
      }
      return (await get(id))?.createdAt === request.createdAt;
    },

    async finish(id, outcome) {
      if (!fs.existsSync(fileOf(id, 'request.json'))) return;
      await save(id, 'result.json', { ...outcome, finishedAt: isoTime(now()) });
    },

    async clearFinished() {
      await removeFinished(await list());
    },
  };
}
