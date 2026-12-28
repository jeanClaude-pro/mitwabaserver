import { z } from 'zod';
import { createModule, cursorQuery, objectId, Paged } from '../../lib/http.js';
import { isoDay, dayStart, addDays } from '../../lib/time.js';
import { decodeCursor, encodeCursor } from '../../lib/util.js';
import { MOVEMENT_TYPES, READERS } from '../../models/constants.js';
import { Movement, type IMovement } from '../../models/index.js';
import { matchMovements } from '../analytics/definitions.js';
import { getSettings } from '../settings/service.js';

const { router, route } = createModule('/movements');
route({
  method: 'get', path: '/', summary: 'Movement history (cursor pagination)', auth: READERS,
  query: z.strictObject({ ...cursorQuery, type: z.enum(MOVEMENT_TYPES).optional(), productId: objectId.optional(), categoryId: objectId.optional(), supplierId: objectId.optional(), userId: objectId.optional(), from: isoDay.optional(), to: isoDay.optional() }),
  handler: async ({ query: q }) => {
    const tz = (await getSettings()).timezone;
    const base = matchMovements({ productId: q.productId, categoryId: q.categoryId, supplierId: q.supplierId, userId: q.userId, range: { ...(q.from ? { start: dayStart(q.from, tz) } : {}), ...(q.to ? { end: dayStart(addDays(q.to, 1), tz) } : {}) } }).$match;
    const cur = q.cursor ? decodeCursor(q.cursor) : null;
    const rows = await Movement.aggregate<Pick<IMovement, '_id' | 'createdAt'>>([
      { $match: { $and: [base, ...(q.type === 'REVERSAL' ? [{ type: 'REVERSAL' }] : q.type ? [{ effectiveType: q.type, type: q.type }] : []), ...(cur ? [{ $or: [{ createdAt: { $lt: cur.at } }, { createdAt: cur.at, _id: { $lt: cur.id } }] }] : [])] } },
      { $sort: { createdAt: -1, _id: -1 } }, { $limit: q.limit + 1 },
      { $lookup: { from: 'operations', localField: 'operation', foreignField: '_id', pipeline: [{ $project: { reversedBy: 1 } }], as: 'op' } },
      { $project: { operation: 1, reference: 1, product: 1, productName: 1, sku: 1, type: 1, effectiveType: 1, quantity: 1, stockBefore: 1, stockAfter: 1, baseUnit: 1, entered: 1, reason: 1, externalReference: 1, userName: 1, createdAt: 1, reversed: { $ne: [{ $ifNull: [{ $first: '$op.reversedBy' }, null] }, null] } } },
    ]);
    const items = rows.slice(0, q.limit);
    const last = items.at(-1);
    return new Paged(items, { nextCursor: rows.length > q.limit && last ? encodeCursor(last.createdAt, last._id) : null });
  },
});
export default router;
