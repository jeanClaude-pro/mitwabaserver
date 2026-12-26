import type { PipelineStage } from 'mongoose';
import { AppError, notFound } from '../../lib/errors.js';
import type { ResolvedPeriod } from '../../lib/time.js';
import { oid } from '../../lib/util.js';
import type { MovementType, Role, StockStatus } from '../../models/constants.js';
import { Movement, Product, Stocktaking, StocktakingItem, type ISettings } from '../../models/index.js';
import { financialTotals, incoming, matchMovements, nameLookup, netIn, netOut, outgoing, potentialValue, quantityTotals, safeDivide, type MovementFilter } from '../analytics/definitions.js';
import { productFilter } from '../products/service.js';
import type { ColumnKey } from './labels.js';

export type ColumnType = 'text' | 'qty' | 'int' | 'decimal' | 'money' | 'datetime' | 'movement' | 'unit' | 'status' | 'packages' | 'percent';
export interface Column { key: ColumnKey; type: ColumnType; width?: number; sum?: boolean }
export interface ReportQuery { categoryId?: string | undefined; supplierId?: string | undefined; productId?: string | undefined; userId?: string | undefined; sessionId?: string | undefined; search?: string | undefined; movementType?: MovementType | undefined; period: ResolvedPeriod; historical: boolean }
export interface KeyFigure { key: ColumnKey; type: ColumnType; value: number | string | null; baseUnit?: string }
export interface ReportDefinition {
  scope: 'period' | 'snapshot' | 'none'; roles: readonly Role[]; finance?: boolean; model: 'Product' | 'Movement' | 'StocktakingItem';
  columns: (s: ISettings) => Column[]; sorts: Record<string, string>; defaultSort: [string, 1 | -1];
  /** Rows before sort and pagination; the same pipeline feeds the screen, the totals, the PDF and the Excel file. */
  pipeline: (q: ReportQuery, s: ISettings) => PipelineStage[];
  figures?: (q: ReportQuery) => Promise<{ subtitle: string; figures: KeyFigure[] }>;
}
const ALL = ['SUPERADMIN', 'STOCK_MANAGER', 'VIEWER'] as const;
const STAFF = ['SUPERADMIN', 'STOCK_MANAGER'] as const;
const c = (key: ColumnKey, type: ColumnType = 'text', width = 2, sum = false): Column => ({ key, type, width, sum });
const filterOf = (q: ReportQuery, types?: MovementType[]): MovementFilter => ({ range: q.period.range, productId: q.productId, categoryId: q.categoryId, supplierId: q.supplierId, userId: q.userId, types });

/** Products, with stock as of the end of the period when that lies in the past. */
function productBase(q: ReportQuery, statuses?: StockStatus[]): PipelineStage[] {
  const f = productFilter({ search: q.search, categoryId: q.categoryId, supplierId: q.supplierId, productId: q.productId, status: q.historical ? 'ALL' : 'ACTIVE' });
  if (!q.historical) return [{ $match: { ...f, ...(statuses ? { stockStatus: { $in: statuses } } : {}) } as PipelineStage.Match['$match'] }, { $set: { stock: '$currentStock', value: '$stockValueMinor', status: '$stockStatus' } }];
  return [
    { $match: { ...f, createdAt: { $lt: q.period.range.end } } as PipelineStage.Match['$match'] },
    { $lookup: { from: Movement.collection.name, let: { p: '$_id' }, pipeline: [{ $match: { $expr: { $and: [{ $eq: ['$product', '$$p'] }, { $lt: ['$createdAt', q.period.range.end] }] } } }, { $sort: { product: 1, seq: 1 } }, { $group: { _id: null, stock: { $sum: '$quantity' }, value: { $last: '$valueAfterMinor' } } }], as: 'past' } },
    { $set: { archived: { $eq: ['$status', 'ARCHIVED'] }, stock: { $ifNull: [{ $first: '$past.stock' }, 0] }, value: { $ifNull: [{ $first: '$past.value' }, null] } } },
    { $set: { status: { $switch: { branches: [{ case: { $lte: ['$stock', 0] }, then: 'OUT' }, { case: { $lte: ['$stock', '$minStock'] }, then: 'LOW' }], default: 'IN' } } } },
    // A product archived since then still counts if it had stock on that date.
    { $match: { $or: [{ archived: false }, { stock: { $gt: 0 } }], ...(statuses ? { status: { $in: statuses } } : {}) } }, { $unset: 'past' },
  ];
}
const productNames: PipelineStage[] = [...nameLookup('categories', 'category', 'category'), ...nameLookup('suppliers', 'supplier', 'supplier'), { $set: { product: '$name' } }];
const productFields = { product: 1, sku: 1, category: 1, supplier: 1, baseUnit: 1, unit: '$baseUnit', packageType: 1, unitsPerPackage: 1, stock: 1, minStock: 1, status: 1 };

const stockList = (statuses?: StockStatus[]): ReportDefinition => ({
  scope: 'snapshot', roles: ALL, model: 'Product', sorts: { product: 'searchText', sku: 'sku', stock: 'stock', minStock: 'minStock' }, defaultSort: statuses ? ['stock', 1] : ['searchText', 1],
  columns: () => [c('product', 'text', 4), c('sku'), c('category', 'text', 2.4), c('supplier', 'text', 2.4), c('stock', 'qty', 1.5, true), c('unit', 'unit', 1.4), c('packages', 'packages', 2.6), c('minStock', 'qty', 1.3), ...(statuses ? [c('shortage', 'qty', 1.6)] : [c('status', 'status', 2)])],
  pipeline: (q) => [...productBase(q, statuses), ...productNames, { $project: { ...productFields, searchText: 1, shortage: { $max: [0, { $subtract: ['$minStock', '$stock'] }] } } }],
});

const byProduct = (types: MovementType[], direction: 'in' | 'out', money: 'sales' | 'cost' | null): ReportDefinition => ({
  scope: 'period', roles: ALL, model: 'Movement', sorts: { product: 'product', quantity: 'quantity', operations: 'operations' }, defaultSort: ['quantity', -1],
  columns: (s) => [c('product', 'text', 4), c('sku'), ...(types.length > 1 ? [c('type', 'movement', 2.4)] : []), c('quantity', 'qty', 1.6, true), c('unit', 'unit', 1.4), c('operations', 'int', 1.6),
    ...(s.financeEnabled && money ? [c('currency', 'text', 1.2), ...(money === 'sales' ? [c('salesValue', 'money', 2.2, true), c('costOfGoodsSold', 'money', 2.2, true), c('grossProfit', 'money', 2.2, true)] : [c('value', 'money', 2.2, true)])] : [])],
  pipeline: (q) => {
    const ft = financialTotals();
    return [
      matchMovements(filterOf(q, types)),
      { $group: { _id: { product: '$product', type: types.length > 1 ? '$effectiveType' : null, currency: '$currency' }, product: { $last: '$productName' }, sku: { $last: '$sku' }, baseUnit: { $last: '$baseUnit' }, quantity: direction === 'in' ? netIn(...types) : netOut(...types), operations: { $sum: { $cond: [{ $eq: ['$type', 'REVERSAL'] }, 0, 1] } }, salesValue: ft.salesValue, costOfGoodsSold: ft.costOfGoodsSold, grossProfit: ft.grossProfit, value: { $sum: { $ifNull: ['$costValueMinor', 0] } } } },
      { $match: { quantity: { $ne: 0 } } }, { $set: { type: '$_id.type', currency: '$_id.currency', unit: '$baseUnit', value: direction === 'in' ? '$value' : { $subtract: [0, '$value'] } } },
    ];
  },
});

export const movementRowProjection = { date: '$createdAt', reference: 1, type: 1, effectiveType: 1, product: '$productName', productId: '$product', sku: 1, baseUnit: 1, unit: '$baseUnit', description: '$reason', incoming: { $max: ['$quantity', 0] }, outgoing: { $max: [{ $subtract: [0, '$quantity'] }, 0] }, balance: '$stockAfter', user: '$userName', seq: 1, operation: 1 };

/** Opening and closing from the whole ledger, independent of which page is displayed. */
export async function sheetFigures(productId: string, range: { start: Date; end: Date }) {
  const [r] = await Movement.aggregate<{ opening: { stock: number }[]; period: Record<string, number>[] }>([
    matchMovements({ productId, range: { end: range.end } }),
    { $facet: { opening: [{ $match: { createdAt: { $lt: range.start } } }, { $group: { _id: null, stock: { $sum: '$quantity' } } }], period: [{ $match: { createdAt: { $gte: range.start } } }, { $group: { _id: null, ...quantityTotals(), discrepancies: netIn('STOCKTAKING_CORRECTION') } }] } },
  ]);
  const opening = r?.opening[0]?.stock ?? 0;
  const t = r?.period[0] ?? {};
  return { opening, closing: opening + (t.net ?? 0), incoming: t.incoming ?? 0, outgoing: t.outgoing ?? 0, received: t.received ?? 0, sold: t.sold ?? 0, corrections: t.corrections ?? 0, discrepancies: t.discrepancies ?? 0, movements: t.movements ?? 0 };
}
export async function stocktakingFigures(sessionId: string) {
  const [r] = await StocktakingItem.aggregate<{ counted: number; uncounted: number; exact: number; positive: number; negative: number }>([
    { $match: { session: oid(sessionId) } },
    { $group: { _id: null, counted: { $sum: { $cond: [{ $ne: ['$counted', null] }, 1, 0] } }, uncounted: { $sum: { $cond: [{ $eq: ['$counted', null] }, 1, 0] } }, exact: { $sum: { $cond: [{ $eq: ['$difference', 0] }, 1, 0] } }, positive: { $sum: { $cond: [{ $gt: ['$difference', 0] }, 1, 0] } }, negative: { $sum: { $cond: [{ $and: [{ $ne: ['$difference', null] }, { $lt: ['$difference', 0] }] }, 1, 0] } } } },
    { $set: { accuracy: { $multiply: [100, { $ifNull: [safeDivide('$exact', '$counted'), 0] }] } } },
  ]);
  return { counted: 0, uncounted: 0, exact: 0, positive: 0, negative: 0, ...r, accuracy: r && r.counted > 0 ? (r.exact / r.counted) * 100 : null };
}

export const REPORTS = {
  inventory: stockList(), 'low-stock': stockList(['LOW']), 'out-of-stock': stockList(['OUT']),
  movements: {
    scope: 'period', roles: ALL, model: 'Movement', sorts: { date: 'date' }, defaultSort: ['date', -1],
    columns: () => [c('date', 'datetime', 2.4), c('reference', 'text', 1.9), c('type', 'movement', 2.4), c('product', 'text', 3.4), c('incoming', 'qty', 1.3, true), c('outgoing', 'qty', 1.3, true), c('balance', 'qty', 1.3), c('unit', 'unit', 1.3), c('description', 'text', 2.8), c('user', 'text', 2)],
    pipeline: (q) => [matchMovements(filterOf(q, q.movementType ? [q.movementType] : undefined)), { $project: movementRowProjection }],
  },
  sales: byProduct(['SALE'], 'out', 'sales'), receipts: byProduct(['PURCHASE_RECEIPT'], 'in', 'cost'), 'customer-returns': byProduct(['CUSTOMER_RETURN'], 'in', 'cost'), 'supplier-returns': byProduct(['SUPPLIER_RETURN'], 'out', 'cost'), losses: byProduct(['DAMAGE', 'LOSS', 'THEFT'], 'out', 'cost'),
  valuation: {
    scope: 'snapshot', roles: STAFF, finance: true, model: 'Product', sorts: { product: 'searchText', stock: 'stock', acquisitionValue: 'acquisitionValue' }, defaultSort: ['acquisitionValue', -1],
    columns: () => [c('product', 'text', 4), c('sku'), c('category', 'text', 2.4), c('stock', 'qty', 1.5), c('unit', 'unit', 1.4), c('currency', 'text', 1.2), c('averageCost', 'money', 1.8), c('acquisitionValue', 'money', 2.4, true), c('potentialSalesValue', 'money', 2.4, true)],
    pipeline: (q) => [...productBase(q), { $match: { stock: { $gt: 0 }, currency: { $ne: null } } }, ...productNames, { $project: { ...productFields, searchText: 1, currency: 1, acquisitionValue: '$value', potentialSalesValue: potentialValue('$stock'), averageCost: { $cond: [{ $eq: ['$value', null] }, null, { $round: [{ $divide: ['$value', '$stock'] }, 0] }] } } }],
  },
  performance: {
    scope: 'period', roles: ALL, model: 'Product', sorts: { product: 'searchText', sold: 'sold', movements: 'movements', lastActivity: 'lastActivity', daysRemaining: 'daysRemaining' }, defaultSort: ['sold', -1],
    columns: () => [c('product', 'text', 3.6), c('opening', 'qty', 1.5), c('received', 'qty', 1.3, true), c('sold', 'qty', 1.3, true), c('removed', 'qty', 1.4, true), c('net', 'qty', 1.4, true), c('closing', 'qty', 1.5), c('unit', 'unit', 1.3), c('averageDailySales', 'decimal', 1.5), c('daysRemaining', 'decimal', 1.6), c('movements', 'int', 1.5), c('lastActivity', 'datetime', 2.2)],
    pipeline: (q) => {
      const inRange = { $gte: ['$createdAt', q.period.range.start] };
      const only = (acc: { $sum: unknown }) => ({ $sum: { $cond: [inRange, acc.$sum, 0] } });
      return [
        { $match: productFilter({ search: q.search, categoryId: q.categoryId, supplierId: q.supplierId, productId: q.productId, status: 'ACTIVE' }) as PipelineStage.Match['$match'] },
        { $lookup: { from: Movement.collection.name, let: { p: '$_id' }, pipeline: [
          { $match: { $expr: { $and: [{ $eq: ['$product', '$$p'] }, { $lt: ['$createdAt', q.period.range.end] }] } } },
          { $group: { _id: null, closing: { $sum: '$quantity' }, net: only({ $sum: '$quantity' }), received: only(netIn('PURCHASE_RECEIPT')), sold: only(netOut('SALE')), movements: only({ $sum: 1 }), outgoing: only(outgoing()), incoming: only(incoming()), saleDays: { $addToSet: { $cond: [{ $and: [inRange, { $eq: ['$type', 'SALE'] }] }, { $dateTrunc: { date: '$createdAt', unit: 'day' } }, '$$REMOVE'] } } } },
        ], as: 'm' } },
        { $set: { m: { $ifNull: [{ $first: '$m' }, { closing: 0, net: 0, received: 0, sold: 0, movements: 0, outgoing: 0, incoming: 0, saleDays: [] }] } } },
        { $project: { product: '$name', searchText: 1, sku: 1, baseUnit: 1, unit: '$baseUnit', opening: { $subtract: ['$m.closing', '$m.net'] }, closing: '$m.closing', received: '$m.received', sold: '$m.sold', net: '$m.net', movements: '$m.movements', removed: { $subtract: ['$m.outgoing', '$m.sold'] }, lastActivity: '$lastMovementAt', averageDailySales: { $divide: ['$m.sold', q.period.days] },
          // An estimate needs at least three distinct days of sales in the period; otherwise it stays empty.
          daysRemaining: { $cond: [{ $and: [{ $gt: ['$m.sold', 0] }, { $gte: [{ $size: '$m.saleDays' }, 3] }] }, { $divide: ['$currentStock', { $divide: ['$m.sold', q.period.days] }] }, null] } } },
      ];
    },
  },
  'user-activity': {
    scope: 'period', roles: ['SUPERADMIN'], model: 'Movement', sorts: { user: 'user', operations: 'operations' }, defaultSort: ['operations', -1],
    columns: () => [c('user', 'text', 3), c('operations', 'int', 1.5), c('movements', 'int', 1.5), c('sold', 'qty', 1.5, true), c('received', 'qty', 1.5, true), c('unit', 'unit', 1.5), c('lastActivity', 'datetime', 2.4)],
    pipeline: (q) => [matchMovements(filterOf(q)), { $group: { _id: { user: '$user', operation: '$operation', baseUnit: '$baseUnit' }, user: { $last: '$userName' }, movements: { $sum: 1 }, sold: netOut('SALE'), received: netIn('PURCHASE_RECEIPT'), at: { $max: '$createdAt' } } }, { $group: { _id: { user: '$_id.user', baseUnit: '$_id.baseUnit' }, user: { $last: '$user' }, operations: { $sum: 1 }, movements: { $sum: '$movements' }, sold: { $sum: '$sold' }, received: { $sum: '$received' }, lastActivity: { $max: '$at' } } }, { $set: { baseUnit: '$_id.baseUnit', unit: '$_id.baseUnit' } }],
  },
  stocktaking: {
    scope: 'none', roles: ALL, model: 'StocktakingItem', sorts: { product: 'product', difference: 'difference' }, defaultSort: ['product', 1],
    columns: (s) => [c('product', 'text', 4), c('sku'), c('expected', 'qty', 1.5, true), c('counted', 'qty', 1.5, true), c('difference', 'qty', 1.5, true), c('unit', 'unit', 1.4), ...(s.financeEnabled ? [c('currency', 'text', 1.2), c('value', 'money', 2, true)] : []), c('countedBy', 'text', 2.2), c('note', 'text', 2.4)],
    pipeline: (q) => { if (!q.sessionId) throw new AppError('VALIDATION_ERROR', 'sessionId is required'); return [{ $match: { session: oid(q.sessionId) } }, { $project: { product: '$productName', sku: 1, expected: 1, counted: 1, difference: 1, baseUnit: 1, unit: '$baseUnit', currency: 1, value: '$differenceValueMinor', countedBy: '$countedByName', note: 1 } }]; },
    figures: async (q) => {
      const s = q.sessionId ? await Stocktaking.findById(q.sessionId).lean() : null;
      if (!s) throw notFound('stocktaking');
      const f = await stocktakingFigures(s._id.toHexString());
      return { subtitle: `${s.reference} — ${s.title}`, figures: [{ key: 'itemsCounted', type: 'int', value: f.counted }, { key: 'itemsUncounted', type: 'int', value: f.uncounted }, { key: 'positive', type: 'int', value: f.positive }, { key: 'negative', type: 'int', value: f.negative }, { key: 'accuracy', type: 'percent', value: f.accuracy }] };
    },
  },
  'stock-sheet': {
    scope: 'period', roles: ALL, model: 'Movement', sorts: { date: 'seq' }, defaultSort: ['seq', 1],
    columns: () => [c('date', 'datetime', 2.4), c('reference', 'text', 2), c('type', 'movement', 2.6), c('description', 'text', 3.4), c('incoming', 'qty', 1.4, true), c('outgoing', 'qty', 1.4, true), c('balance', 'qty', 1.5), c('user', 'text', 2.4)],
    pipeline: (q) => { if (!q.productId) throw new AppError('VALIDATION_ERROR', 'productId is required'); return [matchMovements({ productId: q.productId, range: q.period.range }), { $project: movementRowProjection }]; },
    figures: async (q) => {
      const p = q.productId ? await Product.findById(q.productId).lean() : null;
      if (!p) throw notFound('product');
      const f = await sheetFigures(p._id.toHexString(), q.period.range);
      const u = { type: 'qty' as const, baseUnit: p.baseUnit };
      return { subtitle: `${p.name} — ${p.sku}${p.barcode ? ` — ${p.barcode}` : ''}`, figures: [{ key: 'opening', value: f.opening, ...u }, { key: 'incoming', value: f.incoming, ...u }, { key: 'outgoing', value: f.outgoing, ...u }, { key: 'closing', value: f.closing, ...u }, { key: 'discrepancies', value: f.discrepancies, ...u }] };
    },
  },
} satisfies Record<string, ReportDefinition>;
export type ReportId = keyof typeof REPORTS;
export const REPORT_IDS = Object.keys(REPORTS) as [ReportId, ...ReportId[]];
