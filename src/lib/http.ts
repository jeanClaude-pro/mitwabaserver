import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import type { Role } from '../models/constants.js';
import { authenticate, type AuthUser } from '../modules/auth/guard.js';
import { AppError } from './errors.js';
import { limiter, LIMITS, type RateLimit } from './rate-limit.js';

type Schema = z.ZodType;
type Out<S> = S extends Schema ? z.output<S> : undefined;

export interface Ctx<B, Q, P> {
  body: B; query: Q; params: P; user: AuthUser; req: Request; res: Response; requestId: string; idempotencyKey: string;
}

export interface RouteDef<B extends Schema | undefined, Q extends Schema | undefined, P extends Schema | undefined> {
  method: 'get' | 'post' | 'patch' | 'put' | 'delete';
  path: string;
  summary: string;
  /** Authorization is mandatory in every definition: a route cannot be registered without stating who may call it. */
  auth: 'public' | readonly Role[];
  /** Reachable while a password change is still required. */
  allowPasswordPending?: boolean;
  /** Calls allowed per caller. Defaults to LIMITS.READ for get and LIMITS.WRITE for the rest, so no route is without one. */
  limit?: RateLimit;
  /** Parser for a file sent as the body. It runs after the role check, so strangers cannot make the server read files. */
  rawBody?: RequestHandler;
  /** Requires an Idempotency-Key header. */
  idempotent?: boolean;
  /** The handler writes the response itself (files, streams). */
  raw?: boolean;
  status?: number;
  body?: B;
  query?: Q;
  params?: P;
  handler: (c: Ctx<Out<B>, Out<Q>, Out<P>>) => Promise<unknown>;
}

export interface RegisteredRoute {
  method: string; path: string; summary: string; auth: 'public' | readonly Role[]; idempotent: boolean; raw: boolean; limit: RateLimit;
  body?: Schema | undefined; query?: Schema | undefined; params?: Schema | undefined; tag: string;
}
export const registry: RegisteredRoute[] = [];

export class Paged<T> {
  constructor(readonly items: T[], readonly meta: Record<string, unknown>) {}
}

const idemKey = z.string().regex(/^[A-Za-z0-9_-]{16,80}$/);

function parse(schema: Schema | undefined, value: unknown, where: string): unknown {
  if (!schema) return undefined;
  const r = schema.safeParse(value ?? {});
  if (r.success) return r.data;
  throw new AppError('VALIDATION_ERROR', 'Invalid request', {
    where, issues: r.error.issues.map((i) => ({ path: i.path.join('.'), code: i.code, message: i.message })),
  });
}

export function createModule(prefix: string) {
  const router = Router();
  const tag = prefix.replace('/', '');
  function route<B extends Schema | undefined = undefined, Q extends Schema | undefined = undefined, P extends Schema | undefined = undefined>(def: RouteDef<B, Q, P>) {
    const limit = def.limit ?? (def.method === 'get' ? LIMITS.READ : LIMITS.WRITE);
    registry.push({ method: def.method, path: `${prefix}${def.path === '/' ? '' : def.path}`, summary: def.summary, auth: def.auth, idempotent: !!def.idempotent, raw: !!def.raw, limit, body: def.body, query: def.query, params: def.params, tag });
    router[def.method](def.path, limiter(limit), async (req: Request, res: Response, next: NextFunction) => {
      try {
        let user: AuthUser | undefined;
        if (def.auth !== 'public') {
          user = await authenticate(req);
          if (user.mustChangePassword && !def.allowPasswordPending) throw new AppError('PASSWORD_CHANGE_REQUIRED');
          if (!def.auth.includes(user.role)) throw new AppError('FORBIDDEN');
        }
        const { rawBody } = def;
        if (rawBody) await new Promise<void>((resolve, reject) => { void rawBody(req, res, (err?: unknown) => { if (err) reject(err as Error); else resolve(); }); });
        let key = '';
        if (def.idempotent) {
          const k = idemKey.safeParse(req.get('Idempotency-Key'));
          if (!k.success) throw new AppError('VALIDATION_ERROR', 'A valid Idempotency-Key header is required', { where: 'headers', issues: [{ path: 'Idempotency-Key', code: 'required', message: 'required' }] });
          key = k.data;
        }
        const ctx = {
          params: parse(def.params, req.params, 'params'), query: parse(def.query, req.query, 'query'), body: parse(def.body, req.body, 'body'),
          user, req, res, requestId: String(req.id), idempotencyKey: key,
        } as unknown as Ctx<Out<B>, Out<Q>, Out<P>>;
        const result = await def.handler(ctx);
        if (def.raw) return;
        if (result instanceof Paged) res.status(def.status ?? 200).json({ success: true, data: result.items, meta: result.meta });
        else res.status(def.status ?? 200).json({ success: true, data: result ?? null });
      } catch (err) {
        next(err);
      }
    });
  }
  return { router, route };
}

// ---- shared validators
export const objectId = z.string().regex(/^[0-9a-f]{24}$/i);
export const idParams = z.strictObject({ id: objectId });
export const pageQuery = { page: z.coerce.number().int().min(1).max(10_000).default(1), limit: z.coerce.number().int().min(1).max(100).default(20) };
export const cursorQuery = { cursor: z.string().max(100).optional(), limit: z.coerce.number().int().min(1).max(100).default(30) };
export const text = (max: number) => z.string().trim().max(max);
export const requiredText = (max: number) => z.string().trim().min(1).max(max);
export const boolQuery = z.enum(['true', 'false']).transform((v) => v === 'true');
export const pageMeta = (page: number, limit: number, total: number) => ({ page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) });
