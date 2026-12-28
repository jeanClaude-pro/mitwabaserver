import type { Request } from 'express';
import { ipKeyGenerator, rateLimit, type Options } from 'express-rate-limit';
import { env } from '../config/env.js';
import { tokenSubject } from '../modules/auth/guard.js';
import { AppError } from './errors.js';

export interface RateLimit { max: number; minutes: number }
/** Allowed calls per caller and per endpoint. Every route has one; `route()` picks READ or WRITE unless told otherwise. */
export const LIMITS = {
  READ: { max: 120, minutes: 1 }, WRITE: { max: 60, minutes: 1 },
  /** Builds files, reads uploads or scans the whole stock. */
  HEAVY: { max: 10, minutes: 1 },
  /** Checks or sets a password. */
  SENSITIVE: { max: 10, minutes: 15 },
  SIGN_UP: { max: 10, minutes: 60 },
  IMAGES: { max: 1200, minutes: 1 }, OVERALL: { max: 600, minutes: 1 },
} as const satisfies Record<string, RateLimit>;

/** Tests make thousands of calls from one address; the ones about limits switch them on. */
export const rateLimits = { enforced: env.NODE_ENV !== 'test' };

/** Per user when signed in: a shop's devices, or everyone behind a proxy, can share one address. */
const caller = (req: Request) => tokenSubject(req) ?? ipKeyGenerator(req.ip ?? '');

export const limiter = ({ max, minutes }: RateLimit, options: Partial<Options> = {}) => rateLimit({
  windowMs: minutes * 60_000, limit: max, standardHeaders: 'draft-8', legacyHeaders: false, keyGenerator: caller, ...options,
  skip: (req, res) => !rateLimits.enforced || (typeof options.skip === 'function' && !!options.skip(req, res)),
  handler: (_req, res, next) => next(new AppError('RATE_LIMITED', undefined, { retryAfter: Number(res.getHeader('Retry-After')) || minutes * 60 })),
});
