import { z } from 'zod';
import { AppError, notFound } from '../../lib/errors.js';
import { LIMITS } from '../../lib/rate-limit.js';
import { createModule, idParams, objectId, pageMeta, pageQuery } from '../../lib/http.js';
import { dayOf, daysBetween, isoDay, PERIODS, resolvePeriod } from '../../lib/time.js';
import { MOVEMENT_TYPES, READERS } from '../../models/constants.js';
import { Movement, Product, type ISettings } from '../../models/index.js';
import { productDto, type PopulatedProduct } from '../products/service.js';
import { getSettings } from '../settings/service.js';
import { exportPdf, exportXlsx } from './export.js';
import { movementRowProjection, REPORT_IDS, sheetFigures, type ReportQuery } from './registry.js';
import { reportPage, resolveReport } from './service.js';
import { matchMovements } from '../analytics/definitions.js';

const { router, route } = createModule('/reports');
const filters = {
  period: z.enum(PERIODS).default('month'), from: isoDay.optional(), to: isoDay.optional(), categoryId: objectId.optional(), supplierId: objectId.optional(), productId: objectId.optional(), userId: objectId.optional(), sessionId: objectId.optional(),
  search: z.string().trim().max(80).optional(), movementType: z.enum(MOVEMENT_TYPES).optional(), sort: z.string().regex(/^[a-zA-Z]{1,30}$/).optional(), order: z.enum(['asc', 'desc']).optional(),
};
type Filters = z.output<z.ZodObject<typeof filters>>;
function toQuery(f: Filters, s: ISettings): ReportQuery {
  if (f.from && f.to && f.from > f.to) throw new AppError('VALIDATION_ERROR', 'Invalid range', { where: 'query', issues: [{ path: 'from', code: 'INVALID_RANGE', message: 'INVALID_RANGE' }] });
  const period = resolvePeriod(s.timezone, f.period, f.from, f.to);
  if (daysBetween(period.from, period.to) > 3660) throw new AppError('VALIDATION_ERROR', 'Range too long', { where: 'query', issues: [{ path: 'from', code: 'INVALID_RANGE', message: 'INVALID_RANGE' }] });
  return { ...f, period, historical: period.to < dayOf(new Date(), s.timezone) };
}
const params = z.strictObject({ id: z.enum(REPORT_IDS) });
const periodDto = (q: ReportQuery) => ({ from: q.period.from, to: q.period.to, days: q.period.days });

route({
  method: 'get', path: '/sheet/:id', summary: 'Product stock sheet (fiche de stock)', auth: READERS, params: idParams, query: z.strictObject({ ...pageQuery, period: filters.period, from: filters.from, to: filters.to, order: z.enum(['asc', 'desc']).default('desc') }),
  handler: async ({ params: p, query, user }) => {
    const s = await getSettings();
    const q = toQuery(query, s);
    const product = await Product.findById(p.id).populate('category', 'name').populate('supplier', 'name').lean<PopulatedProduct>();
    if (!product) throw notFound('product');
    const [figures, rows] = await Promise.all([
      sheetFigures(p.id, q.period.range),
      Movement.aggregate([matchMovements({ productId: p.id, range: q.period.range }), { $sort: { seq: query.order === 'asc' ? 1 : -1 } }, { $skip: (query.page - 1) * query.limit }, { $limit: query.limit }, { $project: movementRowProjection }]),
    ]);
    return { product: productDto(product, user.role, s.financeEnabled), period: periodDto(q), figures, rows, pagination: pageMeta(query.page, query.limit, figures.movements) };
  },
});
route({
  method: 'get', path: '/:id', summary: 'Run a report', auth: READERS, params, query: z.strictObject({ ...pageQuery, ...filters }),
  handler: async ({ params: p, query, user }) => {
    const { def, columns, settings } = resolveReport(p.id, user.role, await getSettings());
    const q = toQuery(query, settings);
    const [page, info] = await Promise.all([reportPage(def, columns, q, settings, query), def.figures?.(q)]);
    const { count, ...totals } = page.totals;
    return { id: p.id, scope: def.scope, columns: columns.map((c) => ({ ...c, sortable: c.key in def.sorts })), rows: page.rows, totals, period: periodDto(q), info: info ?? null, pagination: pageMeta(query.page, query.limit, count) };
  },
});
route({
  method: 'get', path: '/:id/export', summary: 'Export a report to PDF or Excel', auth: READERS, limit: LIMITS.HEAVY, raw: true, params, query: z.strictObject({ ...filters, format: z.enum(['pdf', 'xlsx']), lang: z.enum(['fr', 'en']).default('fr') }),
  handler: async ({ params: p, query, user, res }) => {
    const { def, columns, settings } = resolveReport(p.id, user.role, await getSettings());
    const input = { id: p.id, def, columns, query: toQuery(query, settings), settings, lang: query.lang, userName: user.name, sort: query.sort, order: query.order };
    await (query.format === 'pdf' ? exportPdf(input, res) : exportXlsx(input, res));
  },
});
export default router;
