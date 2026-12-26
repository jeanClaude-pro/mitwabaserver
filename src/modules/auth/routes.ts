import type { Request, Response } from 'express';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { inTransaction } from '../../db/connect.js';
import { AppError, duplicateKey, notFound } from '../../lib/errors.js';
import { createModule, idParams, requiredText } from '../../lib/http.js';
import { oid, randomToken, sha256 } from '../../lib/util.js';
import { MAX_PENDING_USERS, ROLES } from '../../models/constants.js';
import { Counter, Session, User, type IUser } from '../../models/index.js';
import { dispatchPush, raiseAlert } from '../alerts/service.js';
import { audit } from '../audit/service.js';
import { getSettings } from '../settings/service.js';
import { isFirstAccount } from '../users/first-account.js';
import { signAccessToken } from './guard.js';
import { burnTime, hashPassword, passwordSchema, verifyPassword } from './passwords.js';

const COOKIE = 'mitwaba_rt';
const MAX_FAILURES = 5;
const LOCK_MINUTES = 15;
/** A rotated token stays usable briefly: on poor networks the browser may never receive the replacement. */
const ROTATION_GRACE_MS = 30_000;

const cookieOptions = { httpOnly: true, secure: env.COOKIE_SECURE, sameSite: env.COOKIE_SAMESITE, path: '/api/v1/auth' } as const;
const setCookie = (res: Response, sid: string, secret: string, expires: Date) => res.cookie(COOKIE, `${sid}.${secret}`, { ...cookieOptions, expires });
const profile = (u: Pick<IUser, '_id' | 'name' | 'email' | 'role' | 'mustChangePassword'>) => ({ id: u._id.toHexString(), name: u.name, email: u.email, role: u.role, mustChangePassword: u.mustChangePassword });

export const loginLimiter = rateLimit({
  // By address and account, on top of the per-account lock, so one person's mistakes do not block colleagues.
  windowMs: 15 * 60_000, limit: env.NODE_ENV === 'test' ? 1000 : 15,
  keyGenerator: (req) => { const email: unknown = req.body?.email; return `${ipKeyGenerator(req.ip ?? '')}|${typeof email === 'string' ? email.trim().toLowerCase().slice(0, 200) : ''}`; }, standardHeaders: 'draft-8', legacyHeaders: false, skipSuccessfulRequests: true,
  handler: (_req, _res, next) => next(new AppError('RATE_LIMITED')),
});

/** Cookie-authenticated endpoints need a custom header (impossible in a cross-site form) and a known Origin. */
function assertCsrf(req: Request) {
  const origin = req.get('origin');
  if (req.get('x-mitwaba-client') !== 'web' || (origin && !env.CORS_ORIGINS.includes(origin))) throw new AppError('ORIGIN_REJECTED');
}

function readCookie(req: Request): { sid: string; hash: string } | null {
  const raw: unknown = req.cookies?.[COOKIE];
  const m = typeof raw === 'string' ? /^([0-9a-f]{24})\.([A-Za-z0-9_-]{20,100})$/.exec(raw) : null;
  return m?.[1] && m[2] ? { sid: m[1], hash: sha256(m[2]) } : null;
}

const { router, route } = createModule('/auth');
router.use('/login', loginLimiter);
router.use('/register', rateLimit({ windowMs: 60 * 60_000, limit: env.NODE_ENV === 'test' ? 1000 : 10, standardHeaders: 'draft-8', legacyHeaders: false, handler: (_req, _res, next) => next(new AppError('RATE_LIMITED')) }));

route({
  method: 'post', path: '/register', summary: 'Create the very first account directly, or ask for an account that needs superadmin approval', auth: 'public', status: 202,
  body: z.strictObject({ name: requiredText(100), email: z.email().max(200).toLowerCase(), password: passwordSchema, role: z.enum(ROLES) }),
  handler: async ({ body, req, requestId }) => {
    assertCsrf(req);
    if (body.role === 'SUPERADMIN' && (await isFirstAccount())) {
      const hash = await hashPassword(body.password);
      const created = await inTransaction(async (session) => {
        // Writing one shared document makes two simultaneous first sign-ups conflict: the loser retries, sees the winner, and waits for approval.
        await Counter.updateOne({ _id: 'superadmin-guard' }, { $inc: { value: 1 } }, { session, upsert: true });
        if (!(await isFirstAccount(session))) return false;
        await User.deleteOne({ email: body.email, pending: true }, { session });
        const [u] = await User.create([{ name: body.name, email: body.email, role: 'SUPERADMIN', passwordHash: hash }], { session });
        await audit({ user: { id: String(u?._id), name: body.name }, action: 'SUPERADMIN_BOOTSTRAPPED', resource: 'USER', resourceId: String(u?._id), after: { email: body.email, via: 'SIGN_UP' }, requestId, ip: req.ip ?? '' }, session);
        return true;
      });
      if (created) return { status: 'ACTIVE' };
    }
    if ((await getSettings()).signupEnabled === false) throw new AppError('SIGNUP_DISABLED');
    if ((await User.countDocuments({ pending: true })) >= MAX_PENDING_USERS) throw new AppError('RATE_LIMITED');
    const passwordHash = await hashPassword(body.password);
    // The answer is the same whether or not the address is already known, so it cannot be used to discover accounts.
    const accepted = { status: 'PENDING' };
    if (await User.exists({ email: body.email })) return accepted;
    try {
      await inTransaction(async (session) => {
        const [u] = await User.create([{ name: body.name, email: body.email, role: body.role, passwordHash, active: false, pending: true }], { session });
        const id = String(u?._id);
        await raiseAlert({ type: 'USER_PENDING', dedupeKey: `user:${id}`, severity: 'info', audience: ['SUPERADMIN'], resourceId: id, data: { label: body.name, requestedBy: body.email, role: body.role } }, session);
        await audit({ user: { id, name: body.name }, action: 'USER_REGISTERED', resource: 'USER', resourceId: id, after: { name: body.name, email: body.email, requestedRole: body.role }, requestId, ip: req.ip ?? '' }, session);
      });
    } catch (err) { if (duplicateKey(err)) return accepted; throw err; }
    void dispatchPush();
    return accepted;
  },
});

route({
  method: 'post', path: '/login', summary: 'Sign in', auth: 'public', body: z.strictObject({ email: z.string().trim().toLowerCase().max(200), password: z.string().min(1).max(128) }),
  handler: async ({ body, req, res, requestId }) => {
    assertCsrf(req);
    const user = await User.findOne({ email: body.email }).select('+passwordHash').lean();
    const log = (outcome: 'SUCCESS' | 'FAILURE', action = 'LOGIN') => audit({ user: user ? { id: user._id.toHexString(), name: user.name } : null, action, resource: 'SESSION', outcome, after: user ? null : { email: body.email }, requestId, ip: req.ip ?? '' });
    if (!user) { await burnTime(body.password); await log('FAILURE'); throw new AppError('INVALID_CREDENTIALS'); }
    if (user.lockUntil && user.lockUntil > new Date()) throw new AppError('ACCOUNT_LOCKED', undefined, { until: user.lockUntil });
    if (!(await verifyPassword(user.passwordHash, body.password))) {
      const u = await User.findOneAndUpdate({ _id: user._id }, { $inc: { failedLogins: 1 } }, { returnDocument: 'after' }).lean();
      if ((u?.failedLogins ?? 0) >= MAX_FAILURES) await User.updateOne({ _id: user._id }, { $set: { failedLogins: 0, lockUntil: new Date(Date.now() + LOCK_MINUTES * 60_000) } });
      await log('FAILURE');
      throw new AppError('INVALID_CREDENTIALS');
    }
    if (user.pending) { await log('FAILURE'); throw new AppError('ACCOUNT_PENDING'); }
    if (!user.active) { await log('FAILURE'); throw new AppError('INVALID_CREDENTIALS'); }
    const secret = randomToken();
    const expiresAt = new Date(Date.now() + env.REFRESH_TOKEN_DAYS * 86_400_000);
    const session = await Session.create({ user: user._id, tokenHash: sha256(secret), rotatedAt: new Date(), userAgent: (req.get('user-agent') ?? '').slice(0, 300), ip: req.ip ?? '', expiresAt });
    await User.updateOne({ _id: user._id }, { $set: { failedLogins: 0, lockUntil: null, lastLoginAt: new Date() } });
    await log('SUCCESS');
    setCookie(res, session.id as string, secret, expiresAt);
    return { accessToken: signAccessToken(user._id.toHexString(), session.id as string), user: profile(user) };
  },
});

route({
  method: 'post', path: '/refresh', summary: 'Rotate the refresh token and get a new access token', auth: 'public',
  handler: async ({ req, res, requestId }) => {
    assertCsrf(req);
    const c = readCookie(req);
    if (!c) throw new AppError('SESSION_EXPIRED');
    const now = new Date();
    const fail = (code: 'SESSION_EXPIRED' | 'TOKEN_REUSED') => { res.clearCookie(COOKIE, cookieOptions); return new AppError(code); };
    const live = { _id: oid(c.sid), revokedAt: null, expiresAt: { $gt: now } };
    const secret = randomToken();
    const next = { tokenHash: sha256(secret), rotatedAt: now };
    const session =
      (await Session.findOneAndUpdate({ ...live, tokenHash: c.hash }, { $set: { ...next, previousHash: c.hash } }, { returnDocument: 'after' }).lean()) ??
      (await Session.findOneAndUpdate({ ...live, previousHash: c.hash, rotatedAt: { $gt: new Date(now.getTime() - ROTATION_GRACE_MS) } }, { $set: { tokenHash: next.tokenHash } }, { returnDocument: 'after' }).lean());
    if (!session) {
      const stolen = await Session.findOneAndUpdate(live, { $set: { revokedAt: now, revokedReason: 'TOKEN_REUSE' } }, { returnDocument: 'after' }).lean();
      if (stolen) { await audit({ user: { id: stolen.user.toHexString(), name: '' }, action: 'REFRESH_TOKEN_REUSE', resource: 'SESSION', resourceId: c.sid, outcome: 'FAILURE', requestId, ip: req.ip ?? '' }); throw fail('TOKEN_REUSED'); }
      throw fail('SESSION_EXPIRED');
    }
    const user = await User.findById(session.user).lean();
    if (!user?.active) throw fail('SESSION_EXPIRED');
    setCookie(res, c.sid, secret, session.expiresAt);
    return { accessToken: signAccessToken(user._id.toHexString(), c.sid), user: profile(user) };
  },
});

route({
  method: 'post', path: '/logout', summary: 'Sign out of this device', auth: 'public',
  handler: async ({ req, res, requestId }) => {
    assertCsrf(req);
    const c = readCookie(req);
    if (c) {
      const s = await Session.findOneAndUpdate({ _id: oid(c.sid), $or: [{ tokenHash: c.hash }, { previousHash: c.hash }], revokedAt: null }, { $set: { revokedAt: new Date(), revokedReason: 'LOGOUT' } }).lean();
      if (s) await audit({ user: { id: s.user.toHexString(), name: (await User.findById(s.user).lean())?.name ?? '' }, action: 'LOGOUT', resource: 'SESSION', resourceId: c.sid, requestId, ip: req.ip ?? '' });
    }
    res.clearCookie(COOKIE, cookieOptions);
    return { done: true };
  },
});

route({ method: 'get', path: '/me', summary: 'Current user', auth: ROLES, allowPasswordPending: true, handler: async ({ user }) => ({ id: user.id, name: user.name, email: user.email, role: user.role, mustChangePassword: user.mustChangePassword }) });

route({
  method: 'post', path: '/change-password', summary: 'Change own password', auth: ROLES, allowPasswordPending: true, body: z.strictObject({ currentPassword: z.string().min(1).max(128), newPassword: passwordSchema }),
  handler: async ({ user, body, requestId, req }) => {
    const u = await User.findById(user.id).select('+passwordHash').lean();
    if (!u || !(await verifyPassword(u.passwordHash, body.currentPassword))) throw new AppError('VALIDATION_ERROR', 'Wrong current password', { where: 'body', issues: [{ path: 'currentPassword', code: 'WRONG_PASSWORD', message: 'WRONG_PASSWORD' }] });
    if (body.currentPassword === body.newPassword) throw new AppError('VALIDATION_ERROR', 'Password unchanged', { where: 'body', issues: [{ path: 'newPassword', code: 'SAME_PASSWORD', message: 'SAME_PASSWORD' }] });
    await User.updateOne({ _id: u._id }, { $set: { passwordHash: await hashPassword(body.newPassword), mustChangePassword: false } });
    await Session.updateMany({ user: u._id, _id: { $ne: oid(user.sessionId) }, revokedAt: null }, { $set: { revokedAt: new Date(), revokedReason: 'PASSWORD_CHANGED' } });
    await audit({ user, action: 'PASSWORD_CHANGED', resource: 'USER', resourceId: user.id, requestId, ip: req.ip ?? '' });
    return { done: true };
  },
});

route({
  method: 'get', path: '/sessions', summary: 'Own active sessions', auth: ROLES,
  handler: async ({ user }) => (await Session.find({ user: user.id, revokedAt: null, expiresAt: { $gt: new Date() } }).select('userAgent ip createdAt rotatedAt').sort({ rotatedAt: -1 }).limit(50).lean()).map((s) => ({ ...s, current: s._id.toHexString() === user.sessionId })),
});
route({
  method: 'delete', path: '/sessions/:id', summary: 'Revoke one own session', auth: ROLES, params: idParams,
  handler: async ({ user, params, requestId }) => {
    const r = await Session.updateOne({ _id: params.id, user: user.id, revokedAt: null }, { $set: { revokedAt: new Date(), revokedReason: 'REVOKED' } });
    if (!r.modifiedCount) throw notFound('session');
    await audit({ user, action: 'SESSION_REVOKED', resource: 'SESSION', resourceId: params.id, requestId });
    return { done: true };
  },
});
export default router;
