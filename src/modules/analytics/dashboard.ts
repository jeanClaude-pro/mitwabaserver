import type { PipelineStage } from 'mongoose';
import { z } from 'zod';
import { createModule, objectId } from '../../lib/http.js';
import { addDays, isoDay, PERIODS, resolvePeriod, type ResolvedPeriod } from '../../lib/time.js';
import { READERS } from '../../models/constants.js';
import { Movement, Product } from '../../models/index.js';
import { canSeeCosts, productFilter } from '../products/service.js';
import { getSettings } from '../settings/service.js';
import { compact, financialTotals, incoming, matchMovements, nameLookup, netOut, outgoing, potentialValue, quantityTotals, type MovementFilter } from './definitions.js';

type FacetPipelineStage = PipelineStage.FacetPipelineStage;
interface Scope { categoryId?: string | undefined; supplierId?: string | undefined; productId?: string | undefined }

export function overviewPipeline(scope: Scope, withMoney: boolean): PipelineStage[] {
  const active: FacetPipelineStage = { $match: { status: 'ACTIVE' } };
  const inStock: FacetPipelineStage = { $match: { status: 'ACTIVE', currentStock: { $gt: 0 } } };
  return [
    { $match: productFilter({ ...scope, status: 'ALL' }) as PipelineStage.Match['$match'] },
    { $project: { status: 1, stockStatus: 1, currentStock: 1, baseUnit: 1, category: 1, supplier: 1, currency: 1, stockValueMinor: 1, priceMinor: 1, packagePriceMinor: 1, unitsPerPackage: 1 } },
    { $facet: {
      counts: [{ $group: { _id: null, registered: { $sum: 1 }, active: { $sum: { $cond: [{ $eq: ['$status', 'ACTIVE'] }, 1, 0] } }, ...Object.fromEntries((['IN', 'LOW', 'OUT'] as const).map((s) => [s, { $sum: { $cond: [{ $and: [{ $eq: ['$status', 'ACTIVE'] }, { $eq: ['$stockStatus', s] }] }, 1, 0] } }])) } }] as FacetPipelineStage[],
      stockByUnit: [active, { $group: { _id: '$baseUnit', stock: { $sum: '$currentStock' }, products: { $sum: 1 } } }, { $sort: { products: -1, _id: 1 } }, { $project: { _id: 0, baseUnit: '$_id', stock: 1, products: 1 } }],
      byCategory: [active, { $group: { _id: { ref: '$category', baseUnit: '$baseUnit' }, stock: { $sum: '$currentStock' }, products: { $sum: 1 }, low: { $sum: { $cond: [{ $eq: ['$stockStatus', 'LOW'] }, 1, 0] } }, out: { $sum: { $cond: [{ $eq: ['$stockStatus', 'OUT'] }, 1, 0] } } } }, { $sort: { stock: -1, _id: 1 } }, { $limit: 30 }, { $project: { _id: 0, id: '$_id.ref', baseUnit: '$_id.baseUnit', stock: 1, products: 1, low: 1, out: 1 } }, ...(nameLookup('categories', 'id', 'name') as FacetPipelineStage[])],
      bySupplier: [active, { $match: { supplier: { $ne: null } } }, { $group: { _id: { ref: '$supplier', baseUnit: '$baseUnit' }, stock: { $sum: '$currentStock' }, products: { $sum: 1 } } }, { $sort: { stock: -1, _id: 1 } }, { $limit: 30 }, { $project: { _id: 0, id: '$_id.ref', baseUnit: '$_id.baseUnit', stock: 1, products: 1 } }, ...(nameLookup('suppliers', 'id', 'name') as FacetPipelineStage[])],
      ...(withMoney ? { valuation: [inStock, { $set: { potential: potentialValue('$currentStock') } }, { $group: { _id: '$currency', acquisitionValue: { $sum: { $ifNull: ['$stockValueMinor', 0] } }, potentialSalesValue: { $sum: { $ifNull: ['$potential', 0] } }, withoutCost: { $sum: { $cond: [{ $eq: ['$stockValueMinor', null] }, 1, 0] } }, withoutPrice: { $sum: { $cond: [{ $eq: ['$potential', null] }, 1, 0] } }, products: { $sum: 1 } } }, { $sort: { _id: 1 } }, { $project: { _id: 0, currency: '$_id', acquisitionValue: 1, potentialSalesValue: 1, withoutCost: 1, withoutPrice: 1, products: 1 } }] as FacetPipelineStage[] } : {}),
    } },
    { $set: { counts: { $ifNull: [{ $first: '$counts' }, { registered: 0, active: 0, IN: 0, LOW: 0, OUT: 0 }] } } },
  ];
}

export const totalsByUnitPipeline = (f: MovementFilter): PipelineStage[] => [matchMovements(f), ...compact({ baseUnit: '$baseUnit' }), { $group: { _id: '$baseUnit', ...quantityTotals('$count') } }, { $sort: { movements: -1, _id: 1 } }, { $set: { baseUnit: '$_id' } }, { $unset: '_id' }];
export const moneyByCurrencyPipeline = (f: MovementFilter): PipelineStage[] => [matchMovements(f), { $match: { currency: { $ne: null } } }, { $group: { _id: '$currency', ...financialTotals() } }, { $sort: { _id: 1 } }, { $set: { currency: '$_id' } }, { $unset: '_id' }];
export const trendPipeline = (f: MovementFilter, bucket: ResolvedPeriod['bucket'], tz: string): PipelineStage[] => [
  matchMovements(f), ...compact({ bucket: { $dateTrunc: { date: '$createdAt', unit: bucket, timezone: tz, startOfWeek: 'monday' } }, baseUnit: '$baseUnit' }),
  { $group: { _id: { bucket: { $dateToString: { format: '%Y-%m-%d', timezone: tz, date: '$bucket' } }, baseUnit: '$baseUnit' }, incoming: incoming(), outgoing: outgoing(), sold: netOut('SALE'), losses: netOut('DAMAGE', 'LOSS', 'THEFT') } }, { $sort: { '_id.bucket': 1 } },
  { $project: { _id: 0, bucket: '$_id.bucket', baseUnit: '$_id.baseUnit', incoming: 1, outgoing: 1, sold: 1, losses: 1 } },
];
export const topProductsPipeline = (f: MovementFilter, limit = 8): PipelineStage[] => [
  matchMovements({ ...f, types: ['SALE'] }), { $group: { _id: '$product', name: { $last: '$productName' }, baseUnit: { $last: '$baseUnit' }, sold: netOut('SALE'), sales: { $sum: 1 } } }, { $match: { sold: { $gt: 0 } } }, { $sort: { sold: -1, _id: 1 } }, { $limit: limit },
  { $project: { _id: 0, id: '$_id', name: 1, baseUnit: 1, sold: 1, sales: 1 } },
];

/** Every bucket key of the period, so charts show quiet days as zero instead of skipping them. */
export function bucketKeys(p: Pick<ResolvedPeriod, 'from' | 'to' | 'bucket'>): string[] {
  const keys: string[] = [];
  let d = p.bucket === 'month' ? `${p.from.slice(0, 7)}-01` : p.bucket === 'week' ? addDays(p.from, -((new Date(`${p.from}T00:00:00Z`).getUTCDay() + 6) % 7)) : p.from;
  while (d <= p.to && keys.length < 400) {
    keys.push(d);
    d = p.bucket === 'day' ? addDays(d, 1) : p.bucket === 'week' ? addDays(d, 7) : `${addDays(d, 32).slice(0, 7)}-01`;
  }
  return keys;
}

const { router, route } = createModule('/dashboard');
route({
  method: 'get', path: '/', summary: 'Current stock overview and activity for a period', auth: READERS,
  query: z.strictObject({ period: z.enum(PERIODS).default('month'), from: isoDay.optional(), to: isoDay.optional(), categoryId: objectId.optional(), supplierId: objectId.optional(), productId: objectId.optional() }).refine((q) => !q.from || !q.to || q.from <= q.to, { path: ['from'], message: 'INVALID_RANGE' }),
  handler: async ({ query: q, user }) => {
    const s = await getSettings();
    const p = resolvePeriod(s.timezone, q.period, q.from, q.to);
    const today = resolvePeriod(s.timezone, 'today');
    const scope: Scope = { categoryId: q.categoryId, supplierId: q.supplierId, productId: q.productId };
    const f: MovementFilter = { ...scope, range: p.range };
    const money = s.financeEnabled && canSeeCosts(user.role);
    const [[overview], totals, previous, todayTotals, trend, topProducts, finance, recent, attention] = await Promise.all([
      Product.aggregate(overviewPipeline(scope, money)), Movement.aggregate(totalsByUnitPipeline(f)), Movement.aggregate(totalsByUnitPipeline({ ...scope, range: p.previous })),
      Movement.aggregate(totalsByUnitPipeline({ ...scope, range: today.range })), Movement.aggregate(trendPipeline(f, p.bucket, s.timezone)), Movement.aggregate(topProductsPipeline(f)),
      money ? Movement.aggregate(moneyByCurrencyPipeline(f)) : [],
      Movement.find(matchMovements(scope).$match).select('productName product type effectiveType quantity stockAfter baseUnit userName createdAt reference').sort({ createdAt: -1, _id: -1 }).limit(8).lean(),
      Product.find({ ...productFilter({ ...scope, status: 'ACTIVE' }), stockStatus: { $in: ['OUT', 'LOW'] } }).select('name sku currentStock minStock stockStatus baseUnit packageType unitsPerPackage').sort({ stockStatus: -1, currentStock: 1, _id: 1 }).limit(8).lean(),
    ]);
    return {
      current: { asOf: new Date(), ...overview, attention, recent }, today: { date: today.from, totals: todayTotals },
      period: { from: p.from, to: p.to, days: p.days, bucket: p.bucket, buckets: bucketKeys(p), previousFrom: p.previous.from, previousTo: p.previous.to, totals, previous, trend, topProducts, finance },
    };
  },
});
export default router;
