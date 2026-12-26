/**
 * Single source for every stock calculation. Dashboard, stock sheet, reports and exports all import from here,
 * so a figure has one definition wherever it is shown.
 *
 *  - incoming / outgoing: gross ledger quantities by sign (reversals included), so opening + incoming - outgoing = closing.
 *  - sold, received, damaged...: net of reversals, because a cancelled sale is not a sale. They group on effectiveType.
 *  - quantities are grouped by base unit and money by currency; unlike units or currencies are never added together.
 */
import type { PipelineStage } from 'mongoose';
import type { DateRange } from '../../lib/time.js';
import { oid } from '../../lib/util.js';
import type { MovementType } from '../../models/constants.js';

export interface MovementFilter { range?: Partial<DateRange> | undefined; productId?: string | undefined; categoryId?: string | undefined; supplierId?: string | undefined; types?: readonly MovementType[] | undefined; userId?: string | undefined }

/** Category and supplier are matched on the movement's own snapshot: history stays where it was recorded. */
export function matchMovements(f: MovementFilter): PipelineStage.Match {
  const m: Record<string, unknown> = {};
  if (f.productId) m.product = oid(f.productId);
  if (f.types?.length) m.effectiveType = f.types.length === 1 ? f.types[0] : { $in: [...f.types] };
  if (f.categoryId) m.category = oid(f.categoryId);
  if (f.supplierId) m.supplier = oid(f.supplierId);
  if (f.userId) m.user = oid(f.userId);
  if (f.range?.start || f.range?.end) m.createdAt = { ...(f.range.start ? { $gte: f.range.start } : {}), ...(f.range.end ? { $lt: f.range.end } : {}) };
  return { $match: m };
}

type Expr = Record<string, unknown>;
type Sum = { $sum: Record<string, never> };
const when = (cond: Expr, value: unknown): Sum => ({ $sum: { $cond: [cond, value, 0] } } as unknown as Sum);
const isType = (...types: MovementType[]): Expr => ({ $in: ['$effectiveType', types] });
const negated = (field: string): Expr => ({ $subtract: [0, { $ifNull: [field, 0] }] });

export const incoming = (): Sum => when({ $gt: ['$quantity', 0] }, '$quantity');
export const outgoing = (): Sum => when({ $lt: ['$quantity', 0] }, negated('$quantity'));
export const netIn = (...t: MovementType[]): Sum => when(isType(...t), '$quantity');
export const netOut = (...t: MovementType[]): Sum => when(isType(...t), negated('$quantity'));

/**
 * First pass for wide ranges: collapses movements to one row per (keys, effectiveType, direction) with a single plain sum,
 * so the conditional accumulators below run over a handful of rows instead of every movement. Same result, less work.
 */
export const compact = (keys: Record<string, unknown>): PipelineStage[] => [
  { $group: { _id: { ...keys, effectiveType: '$effectiveType', positive: { $gt: ['$quantity', 0] } }, quantity: { $sum: '$quantity' }, count: { $sum: 1 } } },
  { $replaceWith: { $mergeObjects: ['$_id', { quantity: '$quantity', count: '$count' }] } },
];

/** Accumulators for a $group over movements; pass '$count' after compact(). */
export const quantityTotals = (count: 1 | '$count' = 1) => ({
  incoming: incoming(), outgoing: outgoing(), net: { $sum: '$quantity' }, movements: { $sum: count },
  initial: netIn('INITIAL_STOCK'), received: netIn('PURCHASE_RECEIPT'), sold: netOut('SALE'), customerReturned: netIn('CUSTOMER_RETURN'), supplierReturned: netOut('SUPPLIER_RETURN'),
  damaged: netOut('DAMAGE'), lost: netOut('LOSS'), stolen: netOut('THEFT'), consumed: netOut('INTERNAL_CONSUMPTION'), corrections: netIn('ADJUSTMENT_IN', 'ADJUSTMENT_OUT', 'STOCKTAKING_CORRECTION'),
});
const hasBoth = { $and: [isType('SALE', 'CUSTOMER_RETURN'), { $ne: ['$revenueMinor', null] }, { $ne: ['$costValueMinor', null] }] };
/** Profit counts only movements where both price and cost were recorded; the rest are reported as incomplete. */
export const financialTotals = () => ({
  salesValue: { $sum: { $ifNull: ['$revenueMinor', 0] } }, costOfGoodsSold: when(isType('SALE', 'CUSTOMER_RETURN'), negated('$costValueMinor')),
  grossProfit: { $sum: { $cond: [hasBoth, { $add: ['$revenueMinor', '$costValueMinor'] }, 0] } },
  incompleteSales: { $sum: { $cond: [{ $and: [isType('SALE'), { $or: [{ $eq: ['$revenueMinor', null] }, { $eq: ['$costValueMinor', null] }] }] }, 1, 0] } },
  lossValue: when(isType('DAMAGE', 'LOSS', 'THEFT'), negated('$costValueMinor')), receivedValue: when(isType('PURCHASE_RECEIPT'), { $ifNull: ['$costValueMinor', 0] }),
});

/** Selling value of the stock on hand at current prices; null when no price is recorded. Mirrors lib/money.amountFor. */
export const potentialValue = (stock: string): Expr => ({
  $switch: {
    branches: [
      { case: { $and: [{ $eq: [{ $ifNull: ['$priceMinor', null] }, null] }, { $eq: [{ $ifNull: ['$packagePriceMinor', null] }, null] }] }, then: null },
      { case: { $eq: [{ $ifNull: ['$packagePriceMinor', null] }, null] }, then: { $multiply: [stock, '$priceMinor'] } },
    ],
    default: { $add: [
      { $multiply: [{ $floor: { $divide: [stock, '$unitsPerPackage'] } }, '$packagePriceMinor'] },
      { $cond: [{ $eq: [{ $ifNull: ['$priceMinor', null] }, null] }, { $round: [{ $divide: [{ $multiply: [{ $mod: [stock, '$unitsPerPackage'] }, '$packagePriceMinor'] }, '$unitsPerPackage'] }, 0] }, { $multiply: [{ $mod: [stock, '$unitsPerPackage'] }, '$priceMinor'] }] },
    ] },
  },
});

export const safeDivide = (a: unknown, b: unknown): Expr => ({ $cond: [{ $gt: [b, 0] }, { $divide: [a, b] }, null] });
export const nameLookup = (from: 'categories' | 'suppliers', localField: string, as: string): PipelineStage[] => [
  { $lookup: { from, localField, foreignField: '_id', pipeline: [{ $project: { name: 1 } }], as } }, { $set: { [as]: { $ifNull: [{ $first: `$${as}.name` }, ''] } } },
];
