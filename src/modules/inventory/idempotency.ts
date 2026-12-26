import type { ClientSession } from 'mongoose';
import { inTransaction } from '../../db/connect.js';
import { AppError } from '../../lib/errors.js';
import { canonicalJson, sha256 } from '../../lib/util.js';
import { Idempotency } from '../../models/index.js';
import { IDEMPOTENCY_DAYS } from '../../models/constants.js';

interface Request { userId: string; key: string; scope: string; payload: unknown }
export interface IdempotentResult<T> { result: T; replayed: boolean }

/**
 * Runs `fn` in a transaction that also stores its result under (user, key). A retry with the same key and payload gets
 * the stored result; the same key with another payload is refused. The record commits with the stock change, so there is
 * no moment where one exists without the other.
 */
export async function runIdempotent<T>(r: Request, fn: (session: ClientSession) => Promise<T>): Promise<IdempotentResult<T>> {
  const fingerprint = sha256(`${r.scope}\n${canonicalJson(r.payload)}`);
  const replay = async (): Promise<IdempotentResult<T> | null> => {
    const rec = await Idempotency.findOne({ user: r.userId, key: r.key }).lean();
    if (!rec) return null;
    if (rec.fingerprint !== fingerprint) throw new AppError('IDEMPOTENCY_KEY_REUSED');
    return { result: rec.response as T, replayed: true };
  };
  const prior = await replay();
  if (prior) return prior;
  try {
    const result = await inTransaction(async (session) => {
      const out = JSON.parse(JSON.stringify(await fn(session))) as T;
      await Idempotency.create([{ user: r.userId, key: r.key, scope: r.scope, fingerprint, response: out, expiresAt: new Date(Date.now() + IDEMPOTENCY_DAYS * 86_400_000) }], { session });
      return out;
    });
    return { result, replayed: false };
  } catch (err) {
    // A concurrent twin may have committed first; whatever error we hit, its confirmed result is the right answer.
    const twin = await replay();
    if (twin) return twin;
    throw err;
  }
}
