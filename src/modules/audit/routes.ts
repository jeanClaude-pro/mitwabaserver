import type { QueryFilter } from 'mongoose';
import { z } from 'zod';
import { createModule, cursorQuery, objectId, Paged } from '../../lib/http.js';
import { dayStart, addDays, isoDay } from '../../lib/time.js';
import { decodeCursor, encodeCursor, escapeRegex, oid } from '../../lib/util.js';
import { AuditLog, type IAudit } from '../../models/index.js';
import { getSettings } from '../settings/service.js';

const { router, route } = createModule('/audit');
route({
  method: 'get', path: '/', summary: 'Search audit logs', auth: ['SUPERADMIN'],
  query: z.strictObject({ ...cursorQuery, action: z.string().regex(/^[A-Z_]{1,60}$/).optional(), resource: z.string().regex(/^[A-Z_]{1,40}$/).optional(), userId: objectId.optional(), search: z.string().trim().max(80).optional(), from: isoDay.optional(), to: isoDay.optional() }),
  handler: async ({ query: q }) => {
    const tz = (await getSettings()).timezone;
    const and: QueryFilter<IAudit>[] = [];
    if (q.action) and.push({ action: q.action });
    if (q.resource) and.push({ resource: q.resource });
    if (q.userId) and.push({ user: oid(q.userId) });
    if (q.from) and.push({ createdAt: { $gte: dayStart(q.from, tz) } });
    if (q.to) and.push({ createdAt: { $lt: dayStart(addDays(q.to, 1), tz) } });
    if (q.search) { const rx = new RegExp(escapeRegex(q.search), 'i'); and.push({ $or: [{ userName: rx }, { action: rx }, { resourceId: q.search }, { requestId: q.search }] }); }
    const cur = q.cursor ? decodeCursor(q.cursor) : null;
    if (cur) and.push({ $or: [{ createdAt: { $lt: cur.at } }, { createdAt: cur.at, _id: { $lt: cur.id } }] });
    const rows = await AuditLog.find(and.length ? { $and: and } : {}).sort({ createdAt: -1, _id: -1 }).limit(q.limit + 1).lean();
    const items = rows.slice(0, q.limit);
    const last = items.at(-1);
    return new Paged(items, { nextCursor: rows.length > q.limit && last ? encodeCursor(last.createdAt, last._id) : null });
  },
});
export default router;
