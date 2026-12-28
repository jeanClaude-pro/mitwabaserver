import type { Request } from 'express';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { AppError } from '../../lib/errors.js';
import { Session, User } from '../../models/index.js';
import type { Role } from '../../models/constants.js';
import { sessionProblem } from './session-policy.js';

export interface AuthUser { id: string; name: string; email: string; role: Role; sessionId: string; mustChangePassword: boolean }

const claims = z.object({ sub: z.string().regex(/^[0-9a-f]{24}$/), sid: z.string().regex(/^[0-9a-f]{24}$/) });

export const signAccessToken = (userId: string, sessionId: string) =>
  jwt.sign({ sid: sessionId }, env.JWT_ACCESS_SECRET, { subject: userId, algorithm: 'HS256', issuer: 'mitwaba', audience: 'mitwaba-web', expiresIn: env.ACCESS_TOKEN_MINUTES * 60 });

const verifyClaims = (token: string) => claims.parse(jwt.verify(token, env.JWT_ACCESS_SECRET, { algorithms: ['HS256'], issuer: 'mitwaba', audience: 'mitwaba-web' }));
/** User id of a validly signed token, for rate limiting only. */
export function tokenSubject(req: Request): string | null {
  const token = /^Bearer (.+)$/.exec(req.get('authorization') ?? '')?.[1];
  if (!token) return null;
  try { return verifyClaims(token).sub; } catch { return null; }
}

/** Role, activation and session state come from the database on every request, so revocation is immediate. */
export async function authenticate(req: Request): Promise<AuthUser> {
  const [scheme, token] = (req.get('authorization') ?? '').split(' ');
  if (scheme !== 'Bearer' || !token) throw new AppError('UNAUTHENTICATED');
  let c: z.infer<typeof claims>;
  try {
    c = verifyClaims(token);
  } catch {
    throw new AppError('UNAUTHENTICATED');
  }
  const [user, session] = await Promise.all([
    User.findById(c.sub).select('name email role active mustChangePassword').lean(),
    Session.findOne({ _id: c.sid, user: c.sub }).select('revokedAt revokedReason expiresAt lastActivityAt').lean(),
  ]);
  const problem = sessionProblem(session);
  if (problem) throw new AppError(problem);
  if (!user?.active || !user.role) throw new AppError('SESSION_EXPIRED');
  return { id: c.sub, name: user.name, email: user.email, role: user.role, sessionId: c.sid, mustChangePassword: user.mustChangePassword };
}
