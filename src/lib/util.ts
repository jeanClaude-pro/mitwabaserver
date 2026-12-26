import { createHash, randomBytes } from 'node:crypto';
import { Types } from 'mongoose';

export const oid = (id: string | Types.ObjectId) => new Types.ObjectId(id);
export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
export const randomToken = (bytes = 32) => randomBytes(bytes).toString('base64url');
export const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export const normalizeText = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim();

/** Stable JSON (sorted keys, undefined dropped) used for idempotency fingerprints. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') {
    const e = Object.entries(v).filter(([, x]) => x !== undefined).sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${e.map(([k, x]) => `${JSON.stringify(k)}:${canonicalJson(x)}`).join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

export const encodeCursor = (at: Date, id: Types.ObjectId) => Buffer.from(`${at.getTime()}_${id.toHexString()}`).toString('base64url');
export function decodeCursor(c: string): { at: Date; id: Types.ObjectId } | null {
  const m = /^(\d{1,15})_([0-9a-f]{24})$/.exec(Buffer.from(c, 'base64url').toString());
  return m?.[1] && m[2] ? { at: new Date(Number(m[1])), id: new Types.ObjectId(m[2]) } : null;
}
