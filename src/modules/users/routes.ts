import type { ClientSession } from 'mongoose';
import { z } from 'zod';
import { inTransaction } from '../../db/connect.js';
import { AppError, notFound } from '../../lib/errors.js';
import { createModule, idParams, Paged, pageMeta, pageQuery, requiredText } from '../../lib/http.js';
import { escapeRegex } from '../../lib/util.js';
import { ROLES } from '../../models/constants.js';
import { Counter, PushSubscription, Session, User, type IUser } from '../../models/index.js';
import { resolveAlert } from '../alerts/service.js';
import { audit, diff } from '../audit/service.js';
import { hashPassword, passwordSchema } from '../auth/passwords.js';

const dto = (u: IUser) => ({ id: u._id.toHexString(), name: u.name, email: u.email, role: u.role, active: u.active, pending: u.pending ?? false, mustChangePassword: u.mustChangePassword, lastLoginAt: u.lastLoginAt, createdAt: u.createdAt });
const { router, route } = createModule('/users');
const ADMIN = ['SUPERADMIN'] as const;

/** Touching one shared document makes two simultaneous demotions conflict, so they cannot both see "another admin left". */
async function assertAdminRemains(session: ClientSession) {
  await Counter.updateOne({ _id: 'superadmin-guard' }, { $inc: { value: 1 } }, { session, upsert: true });
  if ((await User.countDocuments({ role: 'SUPERADMIN', active: true }).session(session)) === 0) throw new AppError('LAST_SUPERADMIN');
}

route({
  method: 'get', path: '/', summary: 'List users', auth: ADMIN, query: z.strictObject({ ...pageQuery, search: z.string().trim().max(80).optional() }),
  handler: async ({ query: q }) => {
    const rx = q.search ? new RegExp(escapeRegex(q.search), 'i') : null;
    const f = rx ? { $or: [{ name: rx }, { email: rx }] } : {};
    const [rows, total] = await Promise.all([User.find(f).sort({ pending: -1, name: 1, _id: 1 }).skip((q.page - 1) * q.limit).limit(q.limit).lean(), User.countDocuments(f)]);
    return new Paged(rows.map(dto), pageMeta(q.page, q.limit, total));
  },
});
route({
  method: 'post', path: '/', summary: 'Create a user', auth: ADMIN, status: 201, body: z.strictObject({ name: requiredText(100), email: z.email().max(200).toLowerCase(), role: z.enum(ROLES), password: passwordSchema }),
  handler: async ({ body, user, requestId }) => {
    const u = await User.create({ name: body.name, email: body.email, role: body.role, passwordHash: await hashPassword(body.password), mustChangePassword: true });
    await audit({ user, action: 'USER_CREATED', resource: 'USER', resourceId: u.id as string, after: { name: u.name, email: u.email, role: u.role }, requestId });
    return dto(u);
  },
});
route({
  method: 'patch', path: '/:id', summary: 'Change name, role or activation', auth: ADMIN, params: idParams, body: z.strictObject({ name: requiredText(100).optional(), role: z.enum(ROLES).optional(), active: z.boolean().optional() }),
  handler: async ({ params, body, user, requestId }) => inTransaction(async (session) => {
    const before = await User.findById(params.id).session(session).lean();
    if (!before) throw notFound('user');
    if (before.pending) throw new AppError('INVALID_STATUS', 'Approve or reject this sign-up first');
    const after = await User.findOneAndUpdate({ _id: before._id }, { $set: body }, { session, returnDocument: 'after', runValidators: true }).lean();
    if (!after) throw notFound('user');
    if (before.role === 'SUPERADMIN' && before.active && (after.role !== 'SUPERADMIN' || !after.active)) await assertAdminRemains(session);
    if (!after.active) await Session.updateMany({ user: after._id, revokedAt: null }, { $set: { revokedAt: new Date(), revokedReason: 'DEACTIVATED' } }, { session });
    if (after.role !== before.role) await PushSubscription.deleteMany({ user: after._id }, { session });
    const d = diff(before, after, ['name', 'role', 'active']);
    if (d.changed) await audit({ user, action: before.role !== after.role ? 'USER_ROLE_CHANGED' : before.active !== after.active ? (after.active ? 'USER_ACTIVATED' : 'USER_DEACTIVATED') : 'USER_UPDATED', resource: 'USER', resourceId: params.id, before: d.before, after: d.after, requestId }, session);
    return dto(after);
  }),
});
route({
  method: 'post', path: '/:id/approve', summary: 'Approve a sign-up, confirming or changing the requested role', auth: ADMIN, params: idParams, body: z.strictObject({ role: z.enum(ROLES) }),
  handler: async ({ params, body, user, requestId }) => inTransaction(async (session) => {
    const before = await User.findOneAndUpdate({ _id: params.id, pending: true }, { $set: { pending: false, active: true, role: body.role } }, { session }).lean();
    if (!before) throw new AppError('ALREADY_PROCESSED');
    await resolveAlert(`user:${params.id}`, session);
    await audit({ user, action: 'USER_APPROVED', resource: 'USER', resourceId: params.id, before: { requestedRole: before.role }, after: { email: before.email, role: body.role }, requestId }, session);
    return dto({ ...before, pending: false, active: true, role: body.role });
  }),
});
route({
  method: 'post', path: '/:id/reject', summary: 'Reject and remove a sign-up that was never approved', auth: ADMIN, params: idParams,
  handler: async ({ params, user, requestId }) => inTransaction(async (session) => {
    const gone = await User.findOneAndDelete({ _id: params.id, pending: true }, { session }).lean();
    if (!gone) throw new AppError('ALREADY_PROCESSED');
    await resolveAlert(`user:${params.id}`, session);
    await audit({ user, action: 'USER_REJECTED', resource: 'USER', resourceId: params.id, before: { name: gone.name, email: gone.email, requestedRole: gone.role }, requestId }, session);
    return { done: true };
  }),
});
route({
  method: 'post', path: '/:id/reset-password', summary: 'Set a temporary password', auth: ADMIN, params: idParams, body: z.strictObject({ password: passwordSchema }),
  handler: async ({ params, body, user, requestId }) => {
    const u = await User.findOneAndUpdate({ _id: params.id, pending: { $ne: true } }, { $set: { passwordHash: await hashPassword(body.password), mustChangePassword: true, failedLogins: 0, lockUntil: null } }).lean();
    if (!u) throw notFound('user');
    await Session.updateMany({ user: u._id, revokedAt: null }, { $set: { revokedAt: new Date(), revokedReason: 'PASSWORD_RESET' } });
    await audit({ user, action: 'USER_PASSWORD_RESET', resource: 'USER', resourceId: params.id, requestId });
    return { done: true };
  },
});
export default router;
