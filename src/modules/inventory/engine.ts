/**
 * The inventory engine: the only file in the server that writes product balances or ledger movements
 * (enforced by test/architecture.test.ts). Costing policy: perpetual weighted average, see README "Costing".
 */
import type { ClientSession, Types } from 'mongoose';
import { inTransaction } from '../../db/connect.js';
import { AppError, notFound } from '../../lib/errors.js';
import { amountFor, mulDivRound } from '../../lib/money.js';
import { oid } from '../../lib/util.js';
import { DIRECTION, MAX_OPERATION_LINES, MAX_STOCKTAKING_CORRECTIONS, REASON_REQUIRED, stockStatusOf, type BaseUnit, type MovementType, type PackageType, type StockStatus } from '../../models/constants.js';
import { Counter, Movement, Operation, Product, type IEntered, type IMovement, type IOperation, type IProduct } from '../../models/index.js';
import { syncStockAlert } from '../alerts/service.js';
import { audit } from '../audit/service.js';
import { getSettings } from '../settings/service.js';

export interface Actor { id: string; name: string; requestId?: string | undefined; ip?: string | undefined }
export interface OperationLine {
  productId: string;
  /** Always non-negative: direction comes from the movement type. */
  packages: number; pieces: number;
  /** Cost (incoming) or selling price (sale / customer return), per piece and/or per package, in minor units. */
  unitAmountMinor?: number | null | undefined; packageAmountMinor?: number | null | undefined;
}
export interface OperationInput {
  type: keyof typeof DIRECTION; lines: OperationLine[]; reason?: string | undefined; externalReference?: string | undefined;
  actor: Actor; reference: string; idempotencyKey?: string | null; correctionId?: Types.ObjectId | undefined;
  /** A confirmed submission: the ledger names the person who did the operation, the audit log also names who confirmed it. */
  submission?: { id: Types.ObjectId; by: { id: string; name: string } } | undefined;
}
export interface OperationResultLine {
  movementId: string; productId: string; productName: string; sku: string; quantity: number; stockBefore: number; stockAfter: number; stockStatus: StockStatus;
  baseUnit: BaseUnit; packageType: PackageType | null; unitsPerPackage: number;
}
export interface OperationResult { operationId: string; reference: string; type: MovementType; createdAt: string; lines: OperationResultLine[] }

const PREFIX: Record<MovementType, string> = {
  INITIAL_STOCK: 'INI', PURCHASE_RECEIPT: 'REC', SALE: 'VTE', CUSTOMER_RETURN: 'RCL', SUPPLIER_RETURN: 'RFO', DAMAGE: 'DOM', LOSS: 'PER', THEFT: 'VOL',
  INTERNAL_CONSUMPTION: 'CIN', ADJUSTMENT_IN: 'AJP', ADJUSTMENT_OUT: 'AJM', STOCKTAKING_CORRECTION: 'INV', REVERSAL: 'ANN',
};

/** Reserved outside the stock transaction so unrelated operations never contend on the counter. Gaps are harmless. */
export async function nextReference(prefix: MovementType | string): Promise<string> {
  const p = PREFIX[prefix as MovementType] ?? prefix;
  const c = await Counter.findOneAndUpdate({ _id: `ref:${p}` }, { $inc: { value: 1 } }, { upsert: true, returnDocument: 'after' }).lean();
  return `${p}-${String(c?.value ?? 1).padStart(6, '0')}`;
}

interface Plan {
  delta: number; type: MovementType; effectiveType: MovementType; entered: IEntered;
  /** Absolute inventory value of this quantity when it is known from outside (entered cost, reversed movement). */
  knownCost: number | null;
  revenue: number | null; reversalOf?: Types.ObjectId;
}

/** Weighted-average valuation of one movement. `after` is null while some stock on hand has no known cost. */
export function valueMovement(p: Pick<IProduct, 'currentStock' | 'stockValueMinor' | 'currency' | 'costMinor' | 'packageCostMinor' | 'unitsPerPackage'>, delta: number, type: MovementType, knownCost: number | null): { cost: number | null; after: number | null } {
  if (!p.currency) return { cost: null, after: null };
  const { currentStock: stock, stockValueMinor: value } = p;
  if (delta > 0) {
    const average = stock > 0 && value !== null ? mulDivRound(value, delta, stock) : null;
    const standard = amountFor(0, delta, p.unitsPerPackage, { unit: p.costMinor, pack: p.packageCostMinor });
    const cost = knownCost ?? (type === 'PURCHASE_RECEIPT' || type === 'INITIAL_STOCK' ? (standard ?? average) : (average ?? standard));
    const base = stock === 0 ? 0 : value;
    return { cost, after: base === null || cost === null ? null : base + cost };
  }
  const remaining = stock + delta;
  if (value === null) return { cost: null, after: remaining === 0 ? 0 : null };
  const out = remaining === 0 ? value : Math.min(knownCost ?? mulDivRound(value, -delta, stock), value);
  return { cost: 0 - out, after: value - out };
}

async function loadProducts(ids: string[], session: ClientSession): Promise<Map<string, IProduct>> {
  const rows = await Product.find({ _id: { $in: [...new Set(ids)] } }).session(session).lean();
  return new Map(rows.map((p) => [p._id.toHexString(), p]));
}

interface PostOptions { type: MovementType; reference: string; reason: string; externalReference: string; actor: Actor; idempotencyKey: string | null; reversalOf?: Types.ObjectId; stocktaking?: Types.ObjectId; correction?: Types.ObjectId | undefined; submission?: OperationInput['submission'] }

/** Applies the planned lines atomically within the caller's transaction. */
async function post(session: ClientSession, opt: PostOptions, plans: { productId: string; plan: (p: IProduct) => Plan }[]): Promise<OperationResult> {
  const products = await loadProducts(plans.map((l) => l.productId), session);
  const missing = plans.filter((l) => !products.has(l.productId));
  if (missing.length) throw new AppError('NOT_FOUND', 'Unknown product', { resource: 'product', productIds: missing.map((m) => m.productId) });
  const archived = [...products.values()].filter((p) => p.status !== 'ACTIVE');
  if (archived.length) throw new AppError('PRODUCT_ARCHIVED', undefined, { products: archived.map((p) => ({ productId: p._id, productName: p.name })) });

  // Report every line that lacks stock at once instead of failing on the first.
  const running = new Map([...products].map(([id, p]) => [id, p.currentStock]));
  const lacking: object[] = [];
  const steps = plans.map((l) => {
    const p = products.get(l.productId) as IProduct;
    const plan = l.plan(p);
    if (!Number.isSafeInteger(plan.delta) || plan.delta === 0) throw new AppError('VALIDATION_ERROR', 'Quantity must be a positive whole number', { where: 'body', issues: [{ path: 'quantity', code: 'invalid', message: 'invalid' }] });
    const available = running.get(l.productId) ?? 0;
    if (available + plan.delta < 0) lacking.push({ productId: l.productId, productName: p.name, currentStock: available, requested: -plan.delta, baseUnit: p.baseUnit, unitsPerPackage: p.unitsPerPackage, packageType: p.packageType });
    running.set(l.productId, available + plan.delta);
    return { id: l.productId, plan };
  });
  if (lacking.length) throw new AppError('INSUFFICIENT_STOCK', undefined, { lines: lacking });

  const latest = [...products.values()].reduce((m, p) => Math.max(m, p.lastMovementAt?.getTime() ?? 0), 0);
  const now = new Date(Math.max(Date.now(), latest)); // ledger time never runs backwards for a product
  const operationId = new Movement()._id;
  const author = opt.submission?.by ?? opt.actor;
  const movements: Omit<IMovement, '_id'>[] = [];
  for (const { id, plan } of steps) {
    const p = products.get(id) as IProduct;
    const { cost, after } = valueMovement(p, plan.delta, plan.effectiveType, plan.knownCost);
    const stockAfter = p.currentStock + plan.delta;
    // The filter re-checks stock and version at write time; a lost race aborts and the transaction is retried.
    const updated = await Product.findOneAndUpdate(
      { _id: p._id, status: 'ACTIVE', stockVersion: p.stockVersion, currentStock: { $gte: Math.max(0, -plan.delta) } },
      { $inc: { currentStock: plan.delta, stockVersion: 1 }, $set: { stockValueMinor: after, stockStatus: stockStatusOf(stockAfter, p.minStock), lastMovementAt: now, ...(plan.type === 'INITIAL_STOCK' ? { initialStock: plan.delta } : {}) } },
      { session, returnDocument: 'after' },
    ).lean();
    if (!updated) throw new AppError('STOCK_CHANGED', undefined, { productId: id });
    products.set(id, updated);
    movements.push({
      operation: operationId, reference: opt.reference, product: p._id, productName: p.name, sku: p.sku, category: p.category, supplier: p.supplier,
      type: plan.type, effectiveType: plan.effectiveType, seq: updated.stockVersion, quantity: plan.delta, stockBefore: p.currentStock, stockAfter: updated.currentStock, baseUnit: p.baseUnit, entered: plan.entered,
      reason: opt.reason, externalReference: opt.externalReference, user: oid(author.id), userName: author.name, idempotencyKey: opt.idempotencyKey, ...(plan.reversalOf ? { reversalOf: plan.reversalOf } : {}),
      currency: cost !== null || plan.revenue !== null ? p.currency : null, costValueMinor: cost, valueAfterMinor: after, revenueMinor: plan.revenue, createdAt: now,
    });
  }
  const operation: Omit<IOperation, '_id'> & { _id: Types.ObjectId } = {
    _id: operationId, reference: opt.reference, type: opt.type, lineCount: movements.length, reason: opt.reason, externalReference: opt.externalReference, user: oid(author.id), userName: author.name,
    idempotencyKey: opt.idempotencyKey, reversalOf: opt.reversalOf ?? null, reversedBy: null, ...(opt.stocktaking ? { stocktaking: opt.stocktaking } : {}), ...(opt.correction ? { correction: opt.correction } : {}), ...(opt.submission ? { submission: opt.submission.id } : {}), createdAt: now,
  };
  await Operation.create([operation], { session });
  const saved = await Movement.insertMany(movements, { session });
  for (const p of products.values()) await syncStockAlert(p, session);
  await audit({
    user: opt.actor, action: `STOCK_${opt.type}`, resource: 'OPERATION', resourceId: operationId.toHexString(), requestId: opt.actor.requestId ?? '', ip: opt.actor.ip ?? '',
    after: { reference: opt.reference, reason: opt.reason, ...(opt.submission ? { submittedBy: opt.submission.by.name } : {}), lines: movements.slice(0, 50).map((m) => ({ product: m.productName, quantity: m.quantity, stockBefore: m.stockBefore, stockAfter: m.stockAfter })), lineCount: movements.length },
  }, session);
  return {
    operationId: operationId.toHexString(), reference: opt.reference, type: opt.type, createdAt: now.toISOString(),
    lines: saved.map((m) => {
      const p = products.get(m.product.toHexString()) as IProduct;
      return { movementId: m._id.toHexString(), productId: m.product.toHexString(), productName: m.productName, sku: m.sku, quantity: m.quantity, stockBefore: m.stockBefore, stockAfter: m.stockAfter, stockStatus: p.stockStatus, baseUnit: p.baseUnit, packageType: p.packageType, unitsPerPackage: p.unitsPerPackage };
    }),
  };
}

export const toBaseUnits = (packages: number, pieces: number, unitsPerPackage: number) => packages * unitsPerPackage + pieces;

/** Typed operations: the caller chooses what happened, the engine decides direction, conversion and value. */
export async function postOperation(session: ClientSession, input: OperationInput): Promise<OperationResult> {
  const reason = input.reason?.trim() ?? '';
  if (!input.lines.length || input.lines.length > MAX_OPERATION_LINES) throw new AppError('VALIDATION_ERROR', 'Invalid number of lines');
  if (REASON_REQUIRED.includes(input.type) && reason.length < 3) throw new AppError('VALIDATION_ERROR', 'A reason is required', { where: 'body', issues: [{ path: 'reason', code: 'required', message: 'required' }] });
  const { financeEnabled } = await getSettings();
  const sign = DIRECTION[input.type];
  return post(session, {
    type: input.type, reference: input.reference, reason, externalReference: input.externalReference ?? '', actor: input.actor, idempotencyKey: input.idempotencyKey ?? null, correction: input.correctionId, submission: input.submission,
  }, input.lines.map((l) => ({
    productId: l.productId,
    plan: (p) => {
      if (![l.packages, l.pieces].every((n) => Number.isSafeInteger(n) && n >= 0) || (l.packages > 0 && !p.packageType)) throw new AppError('VALIDATION_ERROR', 'Invalid quantity', { where: 'body', issues: [{ path: 'quantity', code: 'invalid', message: 'invalid' }], productId: l.productId });
      const entered: IEntered = { packages: l.packages, pieces: l.pieces, packageType: p.packageType, unitsPerPackage: p.unitsPerPackage };
      const amounts = { unit: l.unitAmountMinor, pack: l.packageAmountMinor };
      const explicit = financeEnabled && p.currency ? amountFor(l.packages, l.pieces, p.unitsPerPackage, amounts) : null;
      const selling = input.type === 'SALE' || input.type === 'CUSTOMER_RETURN';
      const price = selling && financeEnabled && p.currency ? (explicit ?? amountFor(l.packages, l.pieces, p.unitsPerPackage, { unit: p.priceMinor, pack: p.packagePriceMinor })) : null;
      return {
        delta: sign * toBaseUnits(l.packages, l.pieces, p.unitsPerPackage), type: input.type, effectiveType: input.type, entered,
        knownCost: (input.type === 'PURCHASE_RECEIPT' || input.type === 'INITIAL_STOCK') ? explicit : null,
        revenue: price === null ? null : input.type === 'SALE' ? price : 0 - price,
      };
    },
  })));
}

/** Signed deltas coming from an approved stocktaking session. */
export async function postStocktaking(session: ClientSession, input: { stocktakingId: Types.ObjectId; reference: string; reason: string; actor: Actor; lines: { productId: string; difference: number; unitsPerPackage: number; packageType: PackageType | null }[] }): Promise<OperationResult> {
  if (input.lines.length > MAX_STOCKTAKING_CORRECTIONS) throw new AppError('TOO_MANY_ROWS', undefined, { max: MAX_STOCKTAKING_CORRECTIONS });
  return post(session, { type: 'STOCKTAKING_CORRECTION', reference: input.reference, reason: input.reason, externalReference: '', actor: input.actor, idempotencyKey: null, stocktaking: input.stocktakingId },
    input.lines.map((l) => ({
      productId: l.productId,
      plan: () => ({ delta: l.difference, type: 'STOCKTAKING_CORRECTION', effectiveType: 'STOCKTAKING_CORRECTION', entered: { packages: 0, pieces: Math.abs(l.difference), packageType: l.packageType, unitsPerPackage: l.unitsPerPackage }, knownCost: null, revenue: null }),
    })));
}

/** Cancels a whole operation with compensating movements at the original cost. An operation can be reversed once. */
export async function postReversal(session: ClientSession, input: { operationId: string; reference: string; reason: string; actor: Actor; idempotencyKey?: string | null; correctionId?: Types.ObjectId }): Promise<OperationResult> {
  if (input.reason.trim().length < 3) throw new AppError('VALIDATION_ERROR', 'A reason is required', { where: 'body', issues: [{ path: 'reason', code: 'required', message: 'required' }] });
  const op = await Operation.findById(input.operationId).session(session).lean();
  if (!op) throw notFound('operation');
  if (op.type === 'REVERSAL') throw new AppError('NOT_REVERSIBLE');
  if (op.reversedBy) throw new AppError('ALREADY_REVERSED');
  const originals = await Movement.find({ operation: op._id }).sort({ _id: -1 }).session(session).lean();
  const result = await post(session, { type: 'REVERSAL', reference: input.reference, reason: input.reason.trim(), externalReference: op.reference, actor: input.actor, idempotencyKey: input.idempotencyKey ?? null, reversalOf: op._id, correction: input.correctionId },
    originals.map((m) => ({
      productId: m.product.toHexString(),
      plan: () => ({ delta: 0 - m.quantity, type: 'REVERSAL', effectiveType: m.type, entered: m.entered, knownCost: m.costValueMinor === null ? null : Math.abs(m.costValueMinor), revenue: m.revenueMinor === null ? null : 0 - m.revenueMinor, reversalOf: m._id }),
    })));
  const claimed = await Operation.updateOne({ _id: op._id, reversedBy: null }, { $set: { reversedBy: oid(result.operationId) } }, { session });
  if (claimed.modifiedCount !== 1) throw new AppError('ALREADY_REVERSED');
  return result;
}

/**
 * Technical repair of a corrupted balance: rebuilds the materialized stock from the ledger. It creates no movement because
 * no goods moved; physical differences must go through stocktaking or a correction instead.
 */
export async function rebuildBalance(productId: string, reason: string, actor: Actor): Promise<{ before: number; after: number }> {
  return inTransaction(async (session) => {
    const p = await Product.findById(productId).session(session).lean();
    if (!p) throw notFound('product');
    const [ledger] = await Movement.aggregate<{ stock: number; seq: number; value: number | null }>([
      { $match: { product: p._id } }, { $sort: { product: 1, seq: 1 } }, { $group: { _id: null, stock: { $sum: '$quantity' }, seq: { $last: '$seq' }, value: { $last: '$valueAfterMinor' } } },
    ]).session(session);
    const stock = ledger?.stock ?? 0;
    if (stock === p.currentStock) throw new AppError('BALANCE_ALREADY_CONSISTENT');
    if (stock < 0) throw new AppError('INVALID_STATUS', 'The ledger itself sums to a negative stock');
    const updated = await Product.findOneAndUpdate({ _id: p._id, stockVersion: p.stockVersion }, { $set: { currentStock: stock, stockVersion: ledger?.seq ?? 0, stockValueMinor: ledger?.value ?? null, stockStatus: stockStatusOf(stock, p.minStock) } }, { session, returnDocument: 'after' }).lean();
    if (!updated) throw new AppError('STOCK_CHANGED');
    await syncStockAlert(updated, session);
    await audit({ user: actor, action: 'INTEGRITY_REPAIR', resource: 'PRODUCT', resourceId: productId, before: { currentStock: p.currentStock }, after: { currentStock: stock, reason, nature: 'TECHNICAL_BALANCE_REBUILD' }, requestId: actor.requestId ?? '', ip: actor.ip ?? '' }, session);
    return { before: p.currentStock, after: stock };
  });
}

/** Threshold changes affect stock status, so they go through the engine too. */
export async function applyThreshold(session: ClientSession, productId: Types.ObjectId): Promise<void> {
  const p = await Product.findById(productId).session(session).lean();
  if (!p) throw notFound('product');
  const stockStatus = stockStatusOf(p.currentStock, p.minStock);
  if (stockStatus !== p.stockStatus) await Product.updateOne({ _id: p._id }, { $set: { stockStatus } }, { session });
  if (p.lastMovementAt) await syncStockAlert({ ...p, stockStatus }, session);
}

/** First valuation of stock that was received before any cost was known. Audited by the caller; writes no movement. */
export async function applyOpeningValuation(session: ClientSession, productId: Types.ObjectId): Promise<void> {
  const p = await Product.findById(productId).session(session).lean();
  if (!p?.currency || p.stockValueMinor !== null || p.currentStock === 0) return;
  const value = amountFor(0, p.currentStock, p.unitsPerPackage, { unit: p.costMinor, pack: p.packageCostMinor });
  if (value !== null) await Product.updateOne({ _id: p._id, stockValueMinor: null }, { $set: { stockValueMinor: value } }, { session });
}
