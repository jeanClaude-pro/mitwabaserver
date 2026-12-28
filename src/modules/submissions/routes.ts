import { z } from 'zod';
import { AppError, notFound } from '../../lib/errors.js';
import { createModule, idParams, objectId, Paged, pageMeta, pageQuery, text } from '../../lib/http.js';
import { oid } from '../../lib/util.js';
import { ADMIN, DIRECT_OPERATIONS, MAX_OPERATION_LINES, OPERATORS, REASON_REQUIRED } from '../../models/constants.js';
import { Product, Submission, type ISubmission } from '../../models/index.js';
import { dispatchPush, raiseAlert, resolveAlert } from '../alerts/service.js';
import { audit } from '../audit/service.js';
import { nextReference, postOperation, toBaseUnits } from '../inventory/engine.js';
import { runIdempotent } from '../inventory/idempotency.js';

/**
 * A stock manager reports what happened; stock moves only when a superadmin confirms it. Nothing sent back to the manager
 * may reveal a stock figure, so a shortage is reported to the superadmin at confirmation and never at submission.
 */
const { router, route } = createModule('/submissions');
const count = z.number().int().min(0).max(100_000_000);
const invalid = (path: string, code: string) => new AppError('VALIDATION_ERROR', code, { where: 'body', issues: [{ path, code, message: code }] });

route({
  method: 'post', path: '/', summary: 'Report an operation for a superadmin to confirm', auth: ['STOCK_MANAGER'], status: 201, idempotent: true,
  body: z.strictObject({
    type: z.enum(DIRECT_OPERATIONS), reason: text(300).optional(), externalReference: text(80).optional(),
    lines: z.array(z.strictObject({ productId: objectId, packages: count.default(0), pieces: count.default(0) }).refine((l) => l.packages + l.pieces > 0, { path: ['quantity'], message: 'QUANTITY_REQUIRED' })).min(1).max(MAX_OPERATION_LINES),
  }),
  handler: async ({ body, user, idempotencyKey, requestId, req, res }) => {
    const reason = body.reason ?? '';
    if (REASON_REQUIRED.includes(body.type) && reason.length < 3) throw invalid('reason', 'required');
    const reference = await nextReference('SOU');
    const { result, replayed } = await runIdempotent({ userId: user.id, key: idempotencyKey, scope: 'submission.create', payload: body }, async (session) => {
      const products = new Map((await Product.find({ _id: { $in: [...new Set(body.lines.map((l) => l.productId))] } }).select('name sku status baseUnit packageType unitsPerPackage').session(session).lean()).map((p) => [p._id.toHexString(), p]));
      const lines = body.lines.map((l) => {
        const p = products.get(l.productId.toLowerCase());
        if (!p) throw notFound('product');
        if (p.status !== 'ACTIVE') throw new AppError('PRODUCT_ARCHIVED', undefined, { products: [{ productId: p._id, productName: p.name }] });
        const quantity = toBaseUnits(l.packages, l.pieces, p.unitsPerPackage);
        if (!Number.isSafeInteger(quantity) || (l.packages > 0 && !p.packageType)) throw invalid('quantity', 'QUANTITY_REQUIRED');
        return { product: p._id, productName: p.name, sku: p.sku, baseUnit: p.baseUnit, quantity, entered: { packages: l.packages, pieces: l.pieces, packageType: p.packageType, unitsPerPackage: p.unitsPerPackage } };
      });
      const [s] = await Submission.create([{ reference, type: body.type, lines, reason, externalReference: body.externalReference ?? '', submittedBy: user.id, submittedByName: user.name }], { session });
      if (!s) throw new Error('Submission not created');
      const id = s._id.toHexString();
      await raiseAlert({ type: 'SUBMISSION_PENDING', dedupeKey: `submission:${id}`, severity: 'info', audience: [...ADMIN], resourceId: id, data: { label: reference, requestedBy: user.name } }, session);
      await audit({ user, action: 'SUBMISSION_CREATED', resource: 'SUBMISSION', resourceId: id, after: { reference, type: body.type, reason, lines: lines.slice(0, 50).map((l) => ({ product: l.productName, quantity: l.quantity })), lineCount: lines.length }, requestId, ip: req.ip ?? '' }, session);
      return { id, reference, type: s.type, status: s.status, createdAt: s.createdAt };
    });
    if (replayed) res.set('Idempotent-Replay', 'true');
    void dispatchPush();
    return result;
  },
});

route({
  method: 'get', path: '/', summary: 'Reported operations: a stock manager sees only their own, without stock figures', auth: OPERATORS, query: z.strictObject({ ...pageQuery, status: z.enum(['PENDING', 'APPROVED', 'REJECTED']).optional() }),
  handler: async ({ query: q, user }) => {
    const admin = user.role === 'SUPERADMIN';
    const f = { ...(q.status ? { status: q.status } : {}), ...(admin ? {} : { submittedBy: oid(user.id) }) };
    // Waiting operations are confirmed in the order they happened, so a receipt comes before the sale that needs it.
    const order = admin && q.status === 'PENDING' ? 1 : -1;
    const [rows, total] = await Promise.all([Submission.find(f).sort({ createdAt: order, _id: order }).skip((q.page - 1) * q.limit).limit(q.limit).select('-decidedBy -resultOperation -updatedAt').lean(), Submission.countDocuments(f)]);
    const meta = pageMeta(q.page, q.limit, total);
    if (!admin) return new Paged(rows, meta);
    const ids = rows.filter((r) => r.status === 'PENDING').flatMap((r) => r.lines.map((l) => l.product));
    const stock = new Map((await Product.find({ _id: { $in: ids } }).select('currentStock').lean()).map((p) => [p._id.toHexString(), p.currentStock]));
    return new Paged(rows.map((r) => ({ ...r, lines: r.lines.map((l) => ({ ...l, currentStock: stock.get(l.product.toHexString()) ?? null })) })), meta);
  },
});

/** Posts exactly what was reported. When the packaging was edited meanwhile, the base-unit quantity is what counts. */
async function linesToPost(s: ISubmission, find: (ids: ISubmission['_id'][]) => Promise<{ _id: ISubmission['_id']; baseUnit: string; packageType: string | null; unitsPerPackage: number }[]>) {
  const products = new Map((await find(s.lines.map((l) => l.product))).map((p) => [p._id.toHexString(), p]));
  return s.lines.map((l) => {
    const productId = l.product.toHexString();
    const p = products.get(productId);
    if (p && p.baseUnit !== l.baseUnit) throw new AppError('INVALID_STATUS', 'The unit of this product changed since the operation was reported', { productId });
    const same = p?.packageType === l.entered.packageType && p?.unitsPerPackage === l.entered.unitsPerPackage;
    return { productId, packages: same ? l.entered.packages : 0, pieces: same ? l.entered.pieces : l.quantity };
  });
}

route({
  method: 'post', path: '/:id/decision', summary: 'Confirm a reported operation, which changes stock, or refuse it', auth: ADMIN, idempotent: true, params: idParams,
  body: z.discriminatedUnion('decision', [z.strictObject({ decision: z.literal('APPROVE'), note: text(300).optional() }), z.strictObject({ decision: z.literal('REJECT'), note: z.string().trim().min(3).max(300) })]),
  handler: async ({ params, body, user, requestId, req, idempotencyKey }) => {
    const pre = await Submission.findById(params.id).select('type').lean();
    if (!pre) throw notFound('submission');
    const approve = body.decision === 'APPROVE';
    const reference = approve ? await nextReference(pre.type) : '';
    const { result } = await runIdempotent({ userId: user.id, key: idempotencyKey, scope: `submission.decide.${params.id}`, payload: body }, async (session) => {
      const s = await Submission.findOneAndUpdate({ _id: params.id, status: 'PENDING' }, { $set: { status: approve ? 'APPROVED' : 'REJECTED', decidedBy: user.id, decidedByName: user.name, decidedAt: new Date(), decisionNote: body.note ?? '' } }, { session, returnDocument: 'after' }).lean();
      if (!s) throw new AppError('ALREADY_PROCESSED');
      await resolveAlert(`submission:${params.id}`, session);
      await audit({ user, action: approve ? 'SUBMISSION_APPROVED' : 'SUBMISSION_REJECTED', resource: 'SUBMISSION', resourceId: params.id, after: { reference: s.reference, submittedBy: s.submittedByName, note: body.note ?? '' }, requestId, ip: req.ip ?? '' }, session);
      if (!approve) return { status: s.status, operation: null };
      const operation = await postOperation(session, {
        type: s.type as (typeof DIRECT_OPERATIONS)[number], reason: s.reason, externalReference: s.externalReference, reference, actor: { id: user.id, name: user.name, requestId, ip: req.ip },
        lines: await linesToPost(s, (ids) => Product.find({ _id: { $in: ids } }).select('baseUnit packageType unitsPerPackage').session(session).lean().exec()),
        submission: { id: s._id, by: { id: s.submittedBy.toHexString(), name: s.submittedByName } },
      });
      await Submission.updateOne({ _id: s._id }, { $set: { resultOperation: oid(operation.operationId), resultReference: operation.reference } }, { session });
      return { status: s.status, operation };
    });
    void dispatchPush();
    return result;
  },
});
export default router;
