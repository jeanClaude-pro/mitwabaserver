import { z } from 'zod';
import { notFound } from '../../lib/errors.js';
import { boolQuery, createModule, cursorQuery, idParams, objectId, Paged, pageMeta, pageQuery, requiredText, text } from '../../lib/http.js';
import { oid } from '../../lib/util.js';
import { DIRECT_OPERATIONS, MAX_OPERATION_LINES } from '../../models/constants.js';
import { Correction, IntegrityReport, Movement, Operation, Product } from '../../models/index.js';
import { dispatchPush, raiseAlert, resolveAlert } from '../alerts/service.js';
import { audit } from '../audit/service.js';
import { AppError } from '../../lib/errors.js';
import { runReconciliation } from '../integrity/service.js';
import { nextReference, postOperation, postReversal, rebuildBalance, toBaseUnits } from './engine.js';
import { runIdempotent } from './idempotency.js';

const { router, route } = createModule('/stock');
const WRITERS = ['SUPERADMIN', 'STOCK_MANAGER'] as const;
const ADMIN = ['SUPERADMIN'] as const;
const count = z.number().int().min(0).max(100_000_000);
const amount = z.number().int().min(0).max(1_000_000_000_000).nullable().optional();
const reason = z.string().trim().min(3).max(300);

route({
  method: 'post', path: '/operations', summary: 'Record a stock operation on one or more products (atomic)', auth: WRITERS, status: 201, idempotent: true,
  body: z.strictObject({
    type: z.enum(DIRECT_OPERATIONS), reason: text(300).optional(), externalReference: text(80).optional(),
    lines: z.array(z.strictObject({ productId: objectId, packages: count.default(0), pieces: count.default(0), unitAmountMinor: amount, packageAmountMinor: amount }).refine((l) => l.packages + l.pieces > 0, { path: ['quantity'], message: 'QUANTITY_REQUIRED' })).min(1).max(MAX_OPERATION_LINES),
  }),
  handler: async ({ body, user, idempotencyKey, requestId, req, res }) => {
    const reference = await nextReference(body.type);
    const { result, replayed } = await runIdempotent({ userId: user.id, key: idempotencyKey, scope: 'stock.operation', payload: body }, (session) =>
      postOperation(session, { ...body, reference, idempotencyKey, actor: { id: user.id, name: user.name, requestId, ip: req.ip } }));
    if (replayed) res.set('Idempotent-Replay', 'true');
    void dispatchPush();
    return result;
  },
});

route({
  method: 'get', path: '/operations/:id', summary: 'Operation with its movements', auth: ['SUPERADMIN', 'STOCK_MANAGER', 'VIEWER'], params: idParams,
  handler: async ({ params }) => {
    const op = await Operation.findById(params.id).select('-idempotencyKey').lean();
    if (!op) throw notFound('operation');
    const movements = await Movement.find({ operation: op._id }).select('product productName sku quantity stockBefore stockAfter baseUnit entered').sort({ _id: 1 }).limit(1000).lean();
    return { ...op, movements };
  },
});

route({
  method: 'post', path: '/operations/:id/reverse', summary: 'Cancel an operation with compensating movements', auth: ADMIN, status: 201, idempotent: true, params: idParams, body: z.strictObject({ reason }),
  handler: async ({ params, body, user, idempotencyKey, requestId, req }) => {
    const reference = await nextReference('REVERSAL');
    const { result } = await runIdempotent({ userId: user.id, key: idempotencyKey, scope: `stock.reverse.${params.id}`, payload: body }, (session) =>
      postReversal(session, { operationId: params.id, reason: body.reason, reference, idempotencyKey, actor: { id: user.id, name: user.name, requestId, ip: req.ip } }));
    void dispatchPush();
    return result;
  },
});

// ---- Correction requests: requested by managers, decided by a superadmin
route({
  method: 'get', path: '/corrections', summary: 'List correction requests', auth: WRITERS, query: z.strictObject({ ...pageQuery, status: z.enum(['PENDING', 'APPROVED', 'REJECTED']).optional() }),
  handler: async ({ query: q }) => {
    const f = q.status ? { status: q.status } : {};
    const [rows, total] = await Promise.all([Correction.find(f).sort({ createdAt: -1 }).skip((q.page - 1) * q.limit).limit(q.limit).populate('product', 'currentStock baseUnit packageType unitsPerPackage').lean(), Correction.countDocuments(f)]);
    return new Paged(rows, pageMeta(q.page, q.limit, total));
  },
});
route({
  method: 'post', path: '/corrections', summary: 'Request a correction or a cancellation', auth: WRITERS, status: 201, idempotent: true,
  body: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('ADJUSTMENT'), productId: objectId, direction: z.enum(['IN', 'OUT']), packages: count.default(0), pieces: count.default(0), reason }),
    z.strictObject({ kind: z.literal('REVERSAL'), operationId: objectId, reason }),
  ]),
  handler: async ({ body, user, requestId, idempotencyKey }) => {
    const { result } = await runIdempotent({ userId: user.id, key: idempotencyKey, scope: 'correction.request', payload: body }, async (session) => {
      let doc: object;
      let label: string;
      if (body.kind === 'ADJUSTMENT') {
        const p = await Product.findOne({ _id: body.productId, status: 'ACTIVE' }).session(session).lean();
        if (!p) throw notFound('product');
        const quantity = toBaseUnits(body.packages, body.pieces, p.unitsPerPackage);
        if (quantity === 0 || (body.packages > 0 && !p.packageType)) throw new AppError('VALIDATION_ERROR', 'Invalid quantity', { where: 'body', issues: [{ path: 'quantity', code: 'QUANTITY_REQUIRED', message: 'QUANTITY_REQUIRED' }] });
        label = p.name;
        doc = { product: p._id, productName: p.name, quantity: body.direction === 'IN' ? quantity : -quantity, entered: { packages: body.packages, pieces: body.pieces, packageType: p.packageType, unitsPerPackage: p.unitsPerPackage } };
      } else {
        const op = await Operation.findById(body.operationId).session(session).lean();
        if (!op) throw notFound('operation');
        if (op.reversedBy) throw new AppError('ALREADY_REVERSED');
        if (op.type === 'REVERSAL') throw new AppError('NOT_REVERSIBLE');
        label = op.reference;
        doc = { operation: op._id, operationReference: op.reference };
      }
      const [c] = await Correction.create([{ ...doc, kind: body.kind, reason: body.reason, requestedBy: user.id, requestedByName: user.name }], { session });
      const id = String(c?._id);
      await raiseAlert({ type: 'CORRECTION_PENDING', dedupeKey: `correction:${id}`, severity: 'info', audience: ['SUPERADMIN'], resourceId: id, data: { label, requestedBy: user.name } }, session);
      await audit({ user, action: 'CORRECTION_REQUESTED', resource: 'CORRECTION', resourceId: id, after: { kind: body.kind, label, reason: body.reason }, requestId }, session);
      return c?.toObject();
    });
    void dispatchPush();
    return result;
  },
});
route({
  method: 'post', path: '/corrections/:id/decision', summary: 'Approve or reject a correction request', auth: ADMIN, idempotent: true, params: idParams, body: z.strictObject({ decision: z.enum(['APPROVE', 'REJECT']), note: text(300).optional() }),
  handler: async ({ params, body, user, requestId, req, idempotencyKey }) => {
    const pre = await Correction.findById(params.id).lean();
    if (!pre) throw notFound('correction');
    const reference = body.decision === 'APPROVE' ? await nextReference(pre.kind === 'REVERSAL' ? 'REVERSAL' : pre.quantity > 0 ? 'ADJUSTMENT_IN' : 'ADJUSTMENT_OUT') : '';
    const actor = { id: user.id, name: user.name, requestId, ip: req.ip };
    const { result } = await runIdempotent({ userId: user.id, key: idempotencyKey, scope: `correction.decide.${params.id}`, payload: body }, async (session) => {
      const c = await Correction.findOneAndUpdate({ _id: params.id, status: 'PENDING' }, { $set: { status: body.decision === 'APPROVE' ? 'APPROVED' : 'REJECTED', decidedBy: user.id, decidedByName: user.name, decidedAt: new Date(), decisionNote: body.note ?? '' } }, { session, returnDocument: 'after' }).lean();
      if (!c) throw new AppError('ALREADY_PROCESSED');
      await resolveAlert(`correction:${params.id}`, session);
      await audit({ user, action: body.decision === 'APPROVE' ? 'CORRECTION_APPROVED' : 'CORRECTION_REJECTED', resource: 'CORRECTION', resourceId: params.id, after: { note: body.note ?? '' }, requestId }, session);
      if (body.decision === 'REJECT') return { status: c.status, operation: null };
      // The approved quantity in base units is what gets posted, even if packaging was edited since the request.
      const operation = c.kind === 'REVERSAL'
        ? await postReversal(session, { operationId: String(c.operation), reason: c.reason, reference, actor, correctionId: c._id })
        : await postOperation(session, { type: c.quantity > 0 ? 'ADJUSTMENT_IN' : 'ADJUSTMENT_OUT', lines: [{ productId: String(c.product), packages: 0, pieces: Math.abs(c.quantity) }], reason: c.reason, reference, actor, correctionId: c._id });
      await Correction.updateOne({ _id: c._id }, { $set: { resultOperation: oid(operation.operationId) } }, { session });
      return { status: c.status, operation };
    });
    void dispatchPush();
    return result;
  },
});

// ---- Ledger integrity
route({ method: 'get', path: '/integrity', summary: 'Latest integrity reports', auth: ADMIN, query: z.strictObject({ ...cursorQuery, healthy: boolQuery.optional() }), handler: ({ query }) => IntegrityReport.find(query.healthy === undefined ? {} : { healthy: query.healthy }).sort({ createdAt: -1 }).limit(query.limit).lean().exec() });
route({ method: 'post', path: '/integrity/check', summary: 'Reconcile balances with the ledger now', auth: ADMIN, status: 201, handler: ({ user }) => runReconciliation('MANUAL', user) });
route({
  method: 'post', path: '/integrity/repair', summary: 'Rebuild one stored balance from the ledger (technical repair, audited)', auth: ADMIN, body: z.strictObject({ productId: objectId, reason: requiredText(300).min(10) }),
  handler: async ({ body, user, requestId, req }) => {
    const repair = await rebuildBalance(body.productId, body.reason, { id: user.id, name: user.name, requestId, ip: req.ip });
    return { repair, report: await runReconciliation('MANUAL', user) };
  },
});
export default router;
