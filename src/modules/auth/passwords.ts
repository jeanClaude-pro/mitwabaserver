import argon2 from 'argon2';
import { z } from 'zod';

const OPTIONS = { type: argon2.argon2id, memoryCost: 19_456, timeCost: 2, parallelism: 1 } as const; // OWASP baseline
export const hashPassword = (p: string) => argon2.hash(p, OPTIONS);
export const verifyPassword = (hash: string, p: string) => argon2.verify(hash, p).catch(() => false);

const COMMON = ['password', 'motdepasse', 'azerty', 'qwerty', '123456', 'mitwaba', 'admin'];
export const passwordSchema = z
  .string().min(10).max(128)
  .refine((p) => /\p{Ll}/u.test(p) && /\p{Lu}/u.test(p) && /\d/.test(p), 'WEAK_PASSWORD')
  .refine((p) => !COMMON.some((c) => p.toLowerCase().includes(c) && p.length < c.length + 6), 'COMMON_PASSWORD');

let dummy: Promise<string> | null = null;
/** Spends the same time for unknown accounts, so response time does not reveal which emails exist. */
export async function burnTime(p: string) { dummy ??= hashPassword('no-such-user-Zz9'); await verifyPassword(await dummy, p); }
