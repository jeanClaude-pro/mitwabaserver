import { resolve } from 'node:path';
import dotenv from 'dotenv';
import { z } from 'zod';

if (process.env.NODE_ENV !== 'test') {
  dotenv.config({ path: resolve(import.meta.dirname, '../../.env'), quiet: true });
}

const bool = z.enum(['true', 'false']).transform((v) => v === 'true');

const schema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().positive().default(4000),
    MONGODB_URI: z.string().regex(/^mongodb(?:\+srv)?:\/\/\S+$/, 'must be a MongoDB connection URI'),
    MONGODB_DB_NAME: z.string().trim().min(1).optional(),
    MONGODB_MAX_POOL: z.coerce.number().int().min(1).max(100).default(10),
    JWT_ACCESS_SECRET: z.string().min(32, 'JWT_ACCESS_SECRET must contain at least 32 characters'),
    ACCESS_TOKEN_MINUTES: z.coerce.number().int().min(1).max(60).default(10),
    REFRESH_TOKEN_DAYS: z.coerce.number().int().min(1).max(90).default(14),
    CORS_ORIGINS: z
      .string()
      .default('http://localhost:5173')
      .transform((s) => s.split(',').map((o) => o.trim().replace(/\/$/, '')).filter(Boolean)),
    COOKIE_SAMESITE: z.enum(['strict', 'lax', 'none']).default('strict'),
    COOKIE_SECURE: bool.optional(),
    TRUST_PROXY: z.coerce.number().int().min(0).max(5).default(0),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'silent']).default('info'),
    VAPID_PUBLIC_KEY: z.string().optional(),
    VAPID_PRIVATE_KEY: z.string().optional(),
    VAPID_SUBJECT: z.string().optional(),
  })
  .superRefine((e, ctx) => {
    if (e.COOKIE_SAMESITE === 'none' && e.COOKIE_SECURE === false)
      ctx.addIssue({ code: 'custom', message: 'COOKIE_SAMESITE=none requires secure cookies' });
    const bad = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message });
    for (const o of e.CORS_ORIGINS) if (!URL.canParse(o) || new URL(o).origin !== o) bad('CORS_ORIGINS', 'must list exact site origins without paths or wildcards');
    if (e.NODE_ENV !== 'production') return;
    if (!e.CORS_ORIGINS.length || e.CORS_ORIGINS.some((o) => !o.startsWith('https://') || o.includes('localhost'))) bad('CORS_ORIGINS', 'must list the https address of the Netlify site, without localhost');
    if (e.COOKIE_SECURE === false) bad('COOKIE_SECURE', 'must be enabled in production');
    if (!e.MONGODB_DB_NAME && !/^mongodb(?:\+srv)?:\/\/[^/?]+\/[^/?]+(?:\?|$)/.test(e.MONGODB_URI))
      bad('MONGODB_URI', 'must include the production database name or set MONGODB_DB_NAME');
    if (/replace|change-?me|example|secret-of/i.test(e.JWT_ACCESS_SECRET)) bad('JWT_ACCESS_SECRET', 'still has the example value; generate a random one');
    if (/USER:PASSWORD@|<[^>]*>/.test(e.MONGODB_URI)) bad('MONGODB_URI', 'still has placeholders');
  });

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  const lines = parsed.error.issues.map((i) => `  - ${i.path.join('.') || 'env'}: ${i.message}`).join('\n');
  throw new Error(`Invalid environment configuration:\n${lines}`);
}

export const env = { ...parsed.data, COOKIE_SECURE: parsed.data.COOKIE_SECURE ?? parsed.data.NODE_ENV === 'production' };
