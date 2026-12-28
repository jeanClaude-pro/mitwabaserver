import { z } from 'zod';
import { notFound } from '../../lib/errors.js';
import { createModule, idParams, Paged, pageMeta, pageQuery } from '../../lib/http.js';
import { oid } from '../../lib/util.js';
import { READERS } from '../../models/constants.js';
import { Alert, PushSubscription } from '../../models/index.js';

const { router, route } = createModule('/notifications');
route({
  method: 'get', path: '/', summary: 'Notifications for the current role', auth: READERS, query: z.strictObject({ ...pageQuery, status: z.enum(['ACTIVE', 'RESOLVED', 'ALL']).default('ACTIVE'), unread: z.enum(['true']).optional() }),
  handler: async ({ query: q, user }) => {
    const f = { audience: user.role, ...(q.status === 'ALL' ? {} : { status: q.status }), ...(q.unread ? { readBy: { $ne: oid(user.id) } } : {}) };
    const [rows, total] = await Promise.all([Alert.find(f).sort({ lastTriggeredAt: -1, _id: -1 }).skip((q.page - 1) * q.limit).limit(q.limit).lean(), Alert.countDocuments(f)]);
    return new Paged(rows.map(({ readBy, dedupeKey: _d, pushedAt: _p, ...a }) => ({ ...a, read: readBy.some((r) => r.toHexString() === user.id) })), pageMeta(q.page, q.limit, total));
  },
});
route({ method: 'get', path: '/unread-count', summary: 'Badge count', auth: READERS, handler: async ({ user }) => ({ count: await Alert.countDocuments({ audience: user.role, status: 'ACTIVE', readBy: { $ne: oid(user.id) } }) }) });
route({ method: 'post', path: '/read-all', summary: 'Mark all as read', auth: READERS, handler: async ({ user }) => ({ updated: (await Alert.updateMany({ audience: user.role, readBy: { $ne: oid(user.id) } }, { $addToSet: { readBy: oid(user.id) } })).modifiedCount }) });
route({
  method: 'post', path: '/:id/read', summary: 'Mark one as read', auth: READERS, params: idParams,
  handler: async ({ params, user }) => { const r = await Alert.updateOne({ _id: params.id, audience: user.role }, { $addToSet: { readBy: oid(user.id) } }); if (!r.matchedCount) throw notFound('notification'); return { done: true }; },
});
route({
  method: 'put', path: '/push', summary: 'Enable push on this device', auth: READERS,
  body: z.strictObject({ endpoint: z.url({ protocol: /^https$/, hostname: /(^|\.)(googleapis\.com|mozilla\.com|windows\.com|apple\.com)$/ }).max(1000), keys: z.strictObject({ p256dh: z.string().max(200), auth: z.string().max(100) }) }),
  handler: async ({ body, user }) => { await PushSubscription.updateOne({ endpoint: body.endpoint }, { $set: { user: oid(user.id), role: user.role, keys: body.keys } }, { upsert: true }); return { done: true }; },
});
route({ method: 'delete', path: '/push', summary: 'Disable push on this device', auth: READERS, body: z.strictObject({ endpoint: z.string().max(1000) }), handler: async ({ body, user }) => { await PushSubscription.deleteOne({ endpoint: body.endpoint, user: user.id }); return { done: true }; } });
export default router;
