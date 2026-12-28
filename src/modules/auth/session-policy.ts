import type { ErrorCode } from '../../lib/errors.js';
import type { ISession } from '../../models/index.js';

/** Without any action by the person for this long, the session is over. The client uses the same value (lib/idle.ts). */
export const IDLE_MINUTES = 5;

export type SessionState = Pick<ISession, 'revokedAt' | 'revokedReason' | 'expiresAt' | 'lastActivityAt'>;
/** Why a session can no longer be used, or null. Only POST /auth/activity moves `lastActivityAt`, so background refreshes never keep a session open. */
export function sessionProblem(s: SessionState | null, now = Date.now()): ErrorCode | null {
  if (!s) return 'SESSION_EXPIRED';
  if (s.revokedAt) return s.revokedReason === 'REPLACED' ? 'SESSION_REPLACED' : 'SESSION_EXPIRED';
  if (s.expiresAt.getTime() <= now) return 'SESSION_EXPIRED';
  if (!s.lastActivityAt || s.lastActivityAt.getTime() <= now - IDLE_MINUTES * 60_000) return 'SESSION_IDLE';
  return null;
}
