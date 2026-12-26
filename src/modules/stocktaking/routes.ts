import { z } from 'zod';
import { inTransaction } from '../../db/connect.js';
import { AppError, notFound } from '../../lib/errors.js';
import { createModule, idParams, objectId, Paged, pageMeta, pageQuery, requiredText, text } from '../../lib/http.js';
import { mulDivRound } from '../../lib/money.js';
import { escapeRegex, oid } from '../../lib/util.js';
import { ROLES, STOCKTAKING_STATUS, type StocktakingStatus } from '../../models/constants.js';
import { Category, Product, Stocktaking, StocktakingItem } from '../../models/index.js';
import { dispatchPush, raiseAlert, resolveAlert } from '../alerts/service.js';
import { audit } from '../audit/service.js';
import type { AuthUser } from '../auth/guard.js';
import { nextReference, postStocktaking, toBaseUnits } from '../inventory/engine.js';
import { stocktakingFigures } from '../reports/registry.js';

/**
 * Cutoff strategy: each line is reconciled at the instant it is counted. The server records the system stock and the
 * product's stockVersion at that moment, so the difference stays valid when goods move later. The client sends the version
 * it saw when counting started; if stock moved while the person was counting, the count is ambiguous and must be redone.
 * Products that moved between count and approval are listed for review and need an explicit confirmation.
 */
const { router, route } = createModule('/stocktaking');
const WRITERS = ['SUPERADMIN', 'STOCK_MANAGER'] as const;
const count = z.number().int().min(0).max(100_000_000);

const movedSinceCount = (id: string) => StocktakingItem.aggregate<{ product: string; productName: string }>([
  { $match: { session: oid(id), counted: { $ne: null } } }, { $lookup: { from: 'products', localField: 'product', foreignField: '_id', pipeline: [{ $project: { stockVersion: 1, currentStock: 1 } }], as: 'p' } }, { $set: { p: { $first: '$p' } } },
  { $match: { $expr: { $ne: ['$p.stockVersion', '$stockVersion'] } } }, { $project: { _id: 0, product: 1, productName: 1, difference: 1, currentStock: '$p.currentStock' } }, { $sort: { productName: 1 } }, { $limit: 200 },
]);
async function details(id: string) {
  const s = await Stocktaking.findById(id).lean();
  if (!s) throw notFound('stocktaking');
  const [figures, moved] = await Promise.all([stocktakingFigures(id), ['IN_PROGRESS', 'PENDING_APPROVAL'].includes(s.status) ? movedSinceCount(id) : []]);
  return { ...s, figures, moved };
}
async function transition(id: string, from: StocktakingStatus[], set: object, user: AuthUser, action: string, requestId: string, note = '') {
  const s = await Stocktaking.findOneAndUpdate({ _id: id, status: { $in: from } }, { $set: set }, { returnDocument: 'after' }).lean();
  if (!s) { const now = await Stocktaking.findById(id).lean(); if (!now) throw notFound('stocktaking'); throw new AppError('INVALID_STATUS', undefined, { status: now.status }); }
  await audit({ user, action, resource: 'STOCKTAKING', resourceId: id, after: { reference: s.reference, status: s.status, note }, requestId });
  return s;
}

route({
  method: 'get', path: '/', summary: 'List stocktaking sessions', auth: ROLES, query: z.strictObject({ ...pageQuery, status: z.enum(STOCKTAKING_STATUS).optional() }),
  handler: async ({ query: q }) => { const f = q.status ? { status: q.status } : {}; const [rows, total] = await Promise.all([Stocktaking.find(f).sort({ createdAt: -1 }).skip((q.page - 1) * q.limit).limit(q.limit).lean(), Stocktaking.countDocuments(f)]); return new Paged(rows, pageMeta(q.page, q.limit, total)); },
});
route({
  method: 'post', path: '/', summary: 'Create a session for all products or one category', auth: WRITERS, status: 201, body: z.strictObject({ title: requiredText(120), categoryId: objectId.nullable().default(null) }),
  handler: async ({ body, user, requestId }) => {
    const category = body.categoryId ? await Category.findById(body.categoryId).lean() : null;
    if (body.categoryId && !category) throw notFound('category');
    const reference = await nextReference('STK');
    const s = await inTransaction(async (session) => {
      const products = await Product.find({ status: 'ACTIVE', ...(category ? { category: category._id } : {}) }).select('name sku baseUnit packageType unitsPerPackage currency').session(session).lean();
      if (!products.length) throw notFound('product');
      const [doc] = await Stocktaking.create([{ reference, title: body.title, scope: category ? 'CATEGORY' : 'ALL', category: category?._id ?? null, categoryName: category?.name ?? '', itemCount: products.length, createdBy: user.id, createdByName: user.name }], { session });
      if (!doc) throw new Error('Session not created');
      await StocktakingItem.insertMany(products.map((p) => ({ session: doc._id, product: p._id, productName: p.name, sku: p.sku, baseUnit: p.baseUnit, packageType: p.packageType, unitsPerPackage: p.unitsPerPackage, currency: p.currency })), { session });
      await audit({ user, action: 'STOCKTAKING_CREATED', resource: 'STOCKTAKING', resourceId: doc._id.toHexString(), after: { reference, products: products.length }, requestId }, session);
      return doc;
    });
    return details(s._id.toHexString());
  },
});
route({ method: 'get', path: '/:id', summary: 'Session summary', auth: ROLES, params: idParams, handler: ({ params }) => details(params.id) });
route({
  method: 'get', path: '/:id/items', summary: 'Items to count or review', auth: ROLES, params: idParams, query: z.strictObject({ ...pageQuery, search: z.string().trim().max(80).optional(), filter: z.enum(['ALL', 'UNCOUNTED', 'COUNTED', 'DIFFERENT']).default('ALL'), productId: objectId.optional() }),
  handler: async ({ params, query: q }) => {
    const rx = q.search ? new RegExp(escapeRegex(q.search), 'i') : null;
    const match = { session: oid(params.id), ...(q.productId ? { product: oid(q.productId) } : {}), ...(rx ? { $or: [{ productName: rx }, { sku: rx }] } : {}), ...(q.filter === 'UNCOUNTED' ? { counted: null } : q.filter === 'COUNTED' ? { counted: { $ne: null } } : q.filter === 'DIFFERENT' ? { difference: { $nin: [0, null] } } : {}) };
    const [rows, total] = await Promise.all([
      StocktakingItem.aggregate([{ $match: match }, { $sort: { productName: 1, _id: 1 } }, { $skip: (q.page - 1) * q.limit }, { $limit: q.limit }, { $lookup: { from: 'products', localField: 'product', foreignField: '_id', pipeline: [{ $project: { stockVersion: 1, barcode: 1 } }], as: 'p' } }, { $set: { liveVersion: { $first: '$p.stockVersion' }, barcode: { $first: '$p.barcode' } } }, { $unset: 'p' }]),
      StocktakingItem.countDocuments(match),
    ]);
    return new Paged(rows, pageMeta(q.page, q.limit, total));
  },
});
route({
  method: 'put', path: '/:id/items/:productId', summary: 'Save a physical count', auth: WRITERS, params: z.strictObject({ id: objectId, productId: objectId }), body: z.strictObject({ packages: count.default(0), pieces: count.default(0), seenVersion: z.number().int().min(0), note: text(200).optional() }),
  handler: async ({ params, body, user }) => inTransaction(async (session) => {
    const s = await Stocktaking.findOneAndUpdate({ _id: params.id, status: { $in: ['DRAFT', 'IN_PROGRESS'] } }, { $set: { status: 'IN_PROGRESS' } }, { session, returnDocument: 'after' }).lean();
    if (!s) throw new AppError('INVALID_STATUS');
    const p = await Product.findById(params.productId).session(session).lean();
    if (!p) throw notFound('product');
    if (p.stockVersion !== body.seenVersion) throw new AppError('COUNT_AMBIGUOUS', undefined, { liveVersion: p.stockVersion });
    if (body.packages > 0 && !p.packageType) throw new AppError('VALIDATION_ERROR', 'Invalid quantity');
    const counted = toBaseUnits(body.packages, body.pieces, p.unitsPerPackage);
    const difference = counted - p.currentStock;
    const differenceValueMinor = p.stockValueMinor !== null && p.currentStock > 0 ? Math.sign(difference) * mulDivRound(p.stockValueMinor, Math.abs(difference), p.currentStock) : null;
    const item = await StocktakingItem.findOneAndUpdate({ session: s._id, product: p._id }, { $set: { expected: p.currentStock, counted, difference, stockVersion: p.stockVersion, unitsPerPackage: p.unitsPerPackage, packageType: p.packageType, entered: { packages: body.packages, pieces: body.pieces, packageType: p.packageType, unitsPerPackage: p.unitsPerPackage }, currency: p.currency, differenceValueMinor, note: body.note ?? '', countedBy: user.id, countedByName: user.name, countedAt: new Date() } }, { session, returnDocument: 'after' }).lean();
    if (!item) throw notFound('product');
    return { ...item, liveVersion: p.stockVersion };
  }),
});
route({
  method: 'post', path: '/:id/submit', summary: 'Submit for approval', auth: WRITERS, params: idParams,
  handler: async ({ params, user, requestId }) => {
    if (!(await StocktakingItem.exists({ session: params.id, counted: { $ne: null } }))) throw new AppError('INVALID_STATUS', 'Nothing was counted');
    const s = await transition(params.id, ['IN_PROGRESS'], { status: 'PENDING_APPROVAL', submittedBy: user.id, submittedAt: new Date() }, user, 'STOCKTAKING_SUBMITTED', requestId);
    await raiseAlert({ type: 'STOCKTAKING_PENDING', dedupeKey: `stocktaking:${params.id}`, severity: 'info', audience: ['SUPERADMIN'], resourceId: params.id, data: { label: `${s.reference} — ${s.title}`, requestedBy: user.name } });
    void dispatchPush();
    return details(params.id);
  },
});
route({
  method: 'post', path: '/:id/approve', summary: 'Approve and post the corrections', auth: ['SUPERADMIN'], params: idParams, body: z.strictObject({ note: text(300).optional(), acceptMoved: z.boolean().default(false) }),
  handler: async ({ params, body, user, requestId, req }) => {
    const reference = await nextReference('STOCKTAKING_CORRECTION');
    await inTransaction(async (session) => {
      const s = await Stocktaking.findOneAndUpdate({ _id: params.id, status: 'PENDING_APPROVAL' }, { $set: { status: 'APPROVED', decidedBy: user.id, decidedByName: user.name, decidedAt: new Date(), decisionNote: body.note ?? '' } }, { session, returnDocument: 'after' }).lean();
      if (!s) { const now = await Stocktaking.findById(params.id).session(session).lean(); if (!now) throw notFound('stocktaking'); throw new AppError(now.status === 'APPROVED' ? 'ALREADY_PROCESSED' : 'INVALID_STATUS', undefined, { status: now.status }); }
      const moved = await movedSinceCount(params.id).session(session);
      if (moved.length && !body.acceptMoved) throw new AppError('RECOUNT_REVIEW_REQUIRED', undefined, { products: moved });
      const items = await StocktakingItem.find({ session: s._id, difference: { $nin: [0, null] } }).sort({ product: 1 }).session(session).lean();
      let operation = null;
      if (items.length) operation = await postStocktaking(session, { stocktakingId: s._id, reference, reason: `${s.reference} — ${s.title}`, actor: { id: user.id, name: user.name, requestId, ip: req.ip }, lines: items.map((i) => ({ productId: i.product.toHexString(), difference: i.difference ?? 0, unitsPerPackage: i.unitsPerPackage, packageType: i.packageType })) });
      if (operation) await Stocktaking.updateOne({ _id: s._id }, { $set: { operation: oid(operation.operationId) } }, { session });
      await resolveAlert(`stocktaking:${params.id}`, session);
      await audit({ user, action: 'STOCKTAKING_APPROVED', resource: 'STOCKTAKING', resourceId: params.id, after: { reference: s.reference, corrections: items.length, acceptedMoved: moved.length }, requestId }, session);
    });
    void dispatchPush();
    return details(params.id);
  },
});
route({
  method: 'post', path: '/:id/reject', summary: 'Reject the count', auth: ['SUPERADMIN'], params: idParams, body: z.strictObject({ note: requiredText(300) }),
  handler: async ({ params, body, user, requestId }) => { await transition(params.id, ['PENDING_APPROVAL'], { status: 'REJECTED', decidedBy: user.id, decidedByName: user.name, decidedAt: new Date(), decisionNote: body.note }, user, 'STOCKTAKING_REJECTED', requestId, body.note); await resolveAlert(`stocktaking:${params.id}`); return details(params.id); },
});
route({ method: 'post', path: '/:id/reopen', summary: 'Resume counting after a rejection', auth: WRITERS, params: idParams, handler: async ({ params, user, requestId }) => { await transition(params.id, ['REJECTED'], { status: 'IN_PROGRESS' }, user, 'STOCKTAKING_REOPENED', requestId); return details(params.id); } });
route({ method: 'post', path: '/:id/cancel', summary: 'Cancel the session', auth: WRITERS, params: idParams, handler: async ({ params, user, requestId }) => { await transition(params.id, ['DRAFT', 'IN_PROGRESS', 'REJECTED'], { status: 'CANCELLED' }, user, 'STOCKTAKING_CANCELLED', requestId); return details(params.id); } });
export default router;
