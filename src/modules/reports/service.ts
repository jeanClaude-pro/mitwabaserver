import type { PipelineStage } from 'mongoose';
import { AppError } from '../../lib/errors.js';
import { Movement, Product, StocktakingItem, type ISettings } from '../../models/index.js';
import type { Role } from '../../models/constants.js';
import { canSeeCosts } from '../products/service.js';
import { REPORTS, type Column, type ReportDefinition, type ReportId, type ReportQuery } from './registry.js';

type FacetPipelineStage = PipelineStage.FacetPipelineStage;
export type Row = Record<string, unknown> & { baseUnit?: string; currency?: string | null };
export interface Totals { byUnit: ({ baseUnit: string } & Record<string, number>)[]; byCurrency: ({ currency: string } & Record<string, number>)[] }

export function resolveReport(id: ReportId, role: Role, s: ISettings): { def: ReportDefinition; columns: Column[]; settings: ISettings } {
  const def: ReportDefinition = REPORTS[id];
  if (!def.roles.includes(role)) throw new AppError('FORBIDDEN');
  if (def.finance && !s.financeEnabled) throw new AppError('FINANCE_DISABLED');
  const settings = canSeeCosts(role) ? s : { ...s, financeEnabled: false };
  return { def, columns: def.columns(settings), settings };
}
const run = (def: ReportDefinition, p: PipelineStage[]) => (def.model === 'Product' ? Product.aggregate<Row>(p) : def.model === 'Movement' ? Movement.aggregate<Row>(p) : StocktakingItem.aggregate<Row>(p));

const sums = (cols: Column[]) => Object.fromEntries(cols.map((c) => [c.key, { $sum: { $ifNull: [`$${c.key}`, 0] } }]));
function totalsFacets(columns: Column[]): Record<string, FacetPipelineStage[]> {
  const q = columns.filter((c) => c.sum && c.type === 'qty');
  const m = columns.filter((c) => c.sum && c.type === 'money');
  return {
    byUnit: q.length ? [{ $group: { _id: '$baseUnit', ...sums(q) } }, { $sort: { _id: 1 } }, { $set: { baseUnit: '$_id' } }, { $unset: '_id' }] : [{ $limit: 1 }, { $match: { _id: { $exists: false } } }],
    byCurrency: m.length ? [{ $match: { currency: { $ne: null } } }, { $group: { _id: '$currency', ...sums(m) } }, { $sort: { _id: 1 } }, { $set: { currency: '$_id' } }, { $unset: '_id' }] : [{ $limit: 1 }, { $match: { _id: { $exists: false } } }],
  };
}
const sortStage = (def: ReportDefinition, sort?: string, order?: 'asc' | 'desc'): PipelineStage.Sort => {
  const field = sort ? def.sorts[sort] : undefined;
  if (sort && !field) throw new AppError('VALIDATION_ERROR', 'Unknown sort');
  const [f, d] = field ? [field, order === 'desc' ? -1 : 1] as const : def.defaultSort;
  return { $sort: { [f]: d, ...(f === '_id' ? {} : { _id: d }) } };
};
const visible = (columns: Column[]) => ({ $project: Object.fromEntries([...columns.filter((c) => c.type !== 'packages').map((c) => c.key as string), 'baseUnit', 'packageType', 'unitsPerPackage', 'stock', 'productId', 'operation', 'effectiveType'].map((k) => [k, 1])) });

export async function reportTotals(def: ReportDefinition, columns: Column[], q: ReportQuery, s: ISettings): Promise<Totals & { count: number }> {
  const [r] = await run(def, [...def.pipeline(q, s), { $facet: { count: [{ $count: 'n' }], ...totalsFacets(columns) } }]) as unknown as [{ count: { n: number }[] } & Totals];
  return { count: r.count[0]?.n ?? 0, byUnit: r.byUnit, byCurrency: r.byCurrency };
}
export async function reportPage(def: ReportDefinition, columns: Column[], q: ReportQuery, s: ISettings, page: { page: number; limit: number; sort?: string | undefined; order?: 'asc' | 'desc' | undefined }) {
  const [rows, totals] = await Promise.all([
    run(def, [...def.pipeline(q, s), sortStage(def, page.sort, page.order), { $skip: (page.page - 1) * page.limit }, { $limit: page.limit }, visible(columns)]),
    reportTotals(def, columns, q, s),
  ]);
  return { rows, totals };
}
export const reportCursor = (def: ReportDefinition, columns: Column[], q: ReportQuery, s: ISettings, max: number, sort?: string, order?: 'asc' | 'desc') =>
  run(def, [...def.pipeline(q, s), sortStage(def, sort, order), { $limit: max }, visible(columns)]).cursor<Row>({ batchSize: 500 });
