import ExcelJS from 'exceljs';
import mongoose from 'mongoose';
import { beforeAll, describe, expect, it } from 'vitest';
import { amountFor, mulDivRound } from '../src/lib/money.js';
import { addDays, dayOf, dayStart, resolvePeriod } from '../src/lib/time.js';
import { Movement, Supplier } from '../src/models/index.js';
import { bucketKeys } from '../src/modules/analytics/dashboard.js';
import { moneyToMinor } from '../src/modules/products/import.js';
import { category, client, op, product, settings, type Client } from './helpers.js';

const TZ = 'Africa/Lubumbashi';
let admin: Client; let manager: Client; let viewer: Client; let cat: string;
beforeAll(async () => { [admin, manager, viewer] = await Promise.all([client('SUPERADMIN'), client('STOCK_MANAGER'), client('VIEWER')]); cat = await category(); });
/** Rewrites history dates through the raw driver; the application itself cannot do this. */
const backdate = async (productId: string, dates: string[]) => { const ms = await Movement.find({ product: productId }).sort({ seq: 1 }).lean(); for (const [i, m] of ms.entries()) if (dates[i]) await mongoose.connection.collection('movements').updateOne({ _id: m._id }, { $set: { createdAt: new Date(dates[i]) } }); };
const binary = (c: Client, p: string) => c.get(p).buffer(true).parse((res, cb) => { const b: Buffer[] = []; res.on('data', (d: Buffer) => b.push(d)); res.on('end', () => cb(null, Buffer.concat(b))); });

describe('dates and money', () => {
  it('uses business-day boundaries in Lubumbashi (UTC+2) and across DST elsewhere', () => {
    expect(dayStart('2026-03-10', TZ).toISOString()).toBe('2026-03-09T22:00:00.000Z');
    expect(dayOf(new Date('2026-03-09T22:30:00Z'), TZ)).toBe('2026-03-10');
    expect(dayStart('2026-03-29', 'Europe/Paris').toISOString()).toBe('2026-03-28T23:00:00.000Z'); expect(dayStart('2026-03-30', 'Europe/Paris').toISOString()).toBe('2026-03-29T22:00:00.000Z');
    const w = resolvePeriod(TZ, 'week', undefined, undefined, new Date('2026-03-15T10:00:00Z')); // a Sunday
    expect([w.from, w.to, w.previous.from, w.previous.to]).toEqual(['2026-03-09', '2026-03-15', '2026-03-02', '2026-03-08']);
    expect(bucketKeys({ from: '2025-12-20', to: '2026-02-03', bucket: 'month' })).toEqual(['2025-12-01', '2026-01-01', '2026-02-01']); expect(addDays('2026-02-28', 1)).toBe('2026-03-01');
  });
  it('computes money without floating-point error', () => {
    expect(moneyToMinor('1 250,50')).toBe(125050); expect(moneyToMinor('0.29')).toBe(29); expect(moneyToMinor('1.005')).toBeNull(); expect(moneyToMinor('-3')).toBeNull();
    expect(mulDivRound(9_007_199_254_740_991, 3, 3)).toBe(9_007_199_254_740_991); expect(mulDivRound(1, 1, 2)).toBe(1);
    expect(amountFor(2, 5, 24, { unit: 100, pack: 2000 })).toBe(4500); expect(amountFor(1, 1, 3, { pack: 100 })).toBe(133); expect(amountFor(1, 1, 3, {})).toBeNull();
  });
});

describe('empty data', () => {
  it('returns zeros, not errors', async () => {
    const empty = await category();
    const d = (await admin.get(`/dashboard?categoryId=${empty}`)).body.data;
    expect(d.current.counts).toMatchObject({ registered: 0, active: 0, OUT: 0 }); expect(d.period.totals).toEqual([]); expect(d.period.topProducts).toEqual([]);
    for (const id of ['inventory', 'movements', 'sales', 'losses', 'performance', 'low-stock']) { const r = await admin.get(`/reports/${id}?categoryId=${empty}`); expect(r.status, id).toBe(200); expect(r.body.data.rows).toEqual([]); expect(r.body.data.pagination.total).toBe(0); }
    for (const f of ['pdf', 'xlsx']) expect((await binary(admin, `/reports/sales/export?format=${f}&categoryId=${empty}`)).status).toBe(200);
  });
});

describe('history', () => {
  it('keeps category and supplier summaries consistent across 750 sales lines and four report periods', async () => {
    const included = await category();
    const otherCategory = await category();
    const supplier = await Supplier.create({ name: 'Report Supplier', nameKey: 'report supplier' });
    const supplierId = supplier._id.toHexString();
    const a = await product(admin, included, { initialPieces: 500, supplier: supplierId });
    const b = await product(admin, included, { initialPieces: 500 });
    const c = await product(admin, otherCategory, { initialPieces: 500, supplier: supplierId });
    const lines = Array.from({ length: 50 }, () => [a, b, c].map(({ id }) => ({ productId: id, pieces: 1 }))).flat();
    const now = new Date();
    const today = dayOf(now, TZ);
    const dates = [0, 3, 15, 45, 200].map((offset) => addDays(today, -offset));
    for (const day of dates) {
      const sale = await admin.post('/stock/operations', { type: 'SALE', lines });
      expect(sale.status).toBe(201);
      await mongoose.connection.collection('movements').updateMany(
        { operation: new mongoose.Types.ObjectId(sale.body.data.operationId) },
        { $set: { createdAt: dayStart(day, TZ) } },
      );
    }
    for (const period of ['today', 'week', 'month', 'year'] as const) {
      const { from } = resolvePeriod(TZ, period, undefined, undefined, now);
      const expected = dates.filter((date) => date >= from).length * 50;
      const query = `period=${period}&categoryId=${included}`;
      const dashboard = (await admin.get(`/dashboard?${query}`)).body.data;
      const sales = (await admin.get(`/reports/sales?${query}`)).body.data;
      const scoped = (await admin.get(`/reports/sales?${query}&supplierId=${supplierId}`)).body.data;
      expect(dashboard.current.byCategory).toEqual([expect.objectContaining({ id: included, stock: 500, products: 2 })]);
      expect(dashboard.current.bySupplier).toEqual([expect.objectContaining({ id: supplierId, stock: 250, products: 1 })]);
      expect(dashboard.period.totals[0].sold).toBe(expected * 2);
      expect(sales.totals.byUnit[0].quantity).toBe(expected * 2);
      expect(scoped.totals.byUnit[0].quantity).toBe(expected);
    }
  });

  it('computes opening and closing stock from the ledger at local midnight, whatever the page', async () => {
    const p = await product(admin, cat, { initialPieces: 100 });
    for (const [t, q] of [['SALE', 20], ['PURCHASE_RECEIPT', 50], ['SALE', 7], ['DAMAGE', 3], ['SALE', 1]] as const) await op(admin, t, p.id, q);
    // 21:59Z is still 31 January in Lubumbashi; 22:00Z is already 1 February.
    await backdate(p.id, ['2026-01-10T08:00:00Z', '2026-01-31T21:59:59Z', '2026-01-31T22:00:00Z', '2026-02-15T12:00:00Z', '2026-02-28T21:59:59Z', '2026-02-28T22:00:00Z']);
    await mongoose.connection.collection('products').updateOne({ _id: new mongoose.Types.ObjectId(p.id) }, { $set: { createdAt: new Date('2026-01-10T08:00:00Z') } });
    const range = 'period=custom&from=2026-02-01&to=2026-02-28';
    const all = (await admin.get(`/reports/sheet/${p.id}?${range}&order=asc`)).body.data;
    expect(all.figures).toMatchObject({ opening: 80, incoming: 50, outgoing: 10, closing: 120, sold: 7, movements: 3 });
    expect(all.rows.map((r: { balance: number }) => r.balance)).toEqual([130, 123, 120]);
    const page2 = (await admin.get(`/reports/sheet/${p.id}?${range}&order=asc&limit=2&page=2`)).body.data;
    expect(page2.figures).toEqual(all.figures); expect(page2.rows.map((r: { balance: number }) => r.balance)).toEqual([120]);
    const inv = (await admin.get(`/reports/inventory?productId=${p.id}&period=custom&from=2026-02-01&to=2026-02-28`)).body.data; expect(inv.rows[0].stock).toBe(120);
    const jan = (await admin.get(`/reports/inventory?productId=${p.id}&period=custom&from=2026-01-01&to=2026-01-31`)).body.data; expect(jan.rows[0].stock).toBe(80);
    const perf = (await admin.get(`/reports/performance?productId=${p.id}&${range}`)).body.data.rows[0]; expect(perf).toMatchObject({ opening: 80, closing: 120, sold: 7, received: 50, removed: 3, net: 40, daysRemaining: null }); expect(perf.averageDailySales).toBeCloseTo(7 / 28);
  });
  it('agrees between dashboard, reports, stock sheet and Excel, with reversals netted out', async () => {
    const c = await category(); const p = await product(admin, c, { initialPieces: 200 });
    const s = (await op(admin, 'SALE', p.id, 30)).body.data; await op(admin, 'SALE', p.id, 25); await op(admin, 'LOSS', p.id, 4); await admin.post(`/stock/operations/${s.operationId}/reverse`, { reason: 'Saisie en double' });
    const dash = (await admin.get(`/dashboard?period=today&categoryId=${c}`)).body.data; const sheet = (await admin.get(`/reports/sheet/${p.id}?period=today`)).body.data; const sales = (await admin.get(`/reports/sales?period=today&categoryId=${c}`)).body.data;
    expect(dash.period.totals[0]).toMatchObject({ sold: 25, incoming: 230, outgoing: 59, lost: 4, net: 171 }); expect(dash.current.stockByUnit[0].stock).toBe(171); expect(dash.period.topProducts[0].sold).toBe(25);
    expect(sheet.figures).toMatchObject({ opening: 0, sold: 25, incoming: 230, outgoing: 59, closing: 171 }); expect(sales.rows[0]).toMatchObject({ quantity: 25, operations: 2 }); expect(sales.totals.byUnit[0].quantity).toBe(25);
    expect(dash.period.trend.reduce((n: number, t: { sold: number }) => n + t.sold, 0)).toBe(25);
    const wb = new ExcelJS.Workbook(); await wb.xlsx.load((await binary(admin, `/reports/sales/export?format=xlsx&period=today&categoryId=${c}`)).body);
    const rows: unknown[][] = []; wb.worksheets[0]?.eachRow((r) => rows.push(r.values as unknown[])); const total = rows.at(-1); expect(total?.[1]).toBe('Total'); expect(total).toContain(25);
    const pdf = await binary(admin, `/reports/stock-sheet/export?format=pdf&productId=${p.id}&period=today&lang=en`); expect(pdf.headers['content-type']).toBe('application/pdf'); expect((pdf.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-'); expect((pdf.body as Buffer).toString('latin1')).toContain('%%EOF');
  });
  it('pages the movement history without gaps or repeats', async () => {
    const p = await product(admin, cat, { initialPieces: 100 }); for (let i = 0; i < 10; i++) await op(admin, 'SALE', p.id, 1);
    await mongoose.connection.collection('movements').updateMany({ product: new mongoose.Types.ObjectId(p.id) }, { $set: { createdAt: new Date('2026-05-05T10:00:00Z') } }); // identical timestamps are the hard case
    const ids: string[] = []; let cursor: string | null = '';
    while (cursor !== null) { const r: { body: { data: { _id: string }[]; meta: { nextCursor: string | null } } } = await admin.get(`/movements?productId=${p.id}&limit=4${cursor ? `&cursor=${cursor}` : ''}`); ids.push(...r.body.data.map((m) => m._id)); cursor = r.body.meta.nextCursor; }
    expect(ids).toHaveLength(11); expect(new Set(ids).size).toBe(11);
  });
  it('gives every report and export to staff, and restricts viewers', async () => {
    for (const id of ['inventory', 'movements', 'sales', 'receipts', 'customer-returns', 'supplier-returns', 'losses', 'low-stock', 'out-of-stock', 'performance', 'user-activity']) for (const s of ['', '/export?format=pdf', '/export?format=xlsx']) expect((await binary(admin, `/reports/${id}${s}`)).status, id + s).toBe(200);
    expect((await viewer.get('/reports/user-activity')).status).toBe(403); expect((await viewer.get('/reports/valuation')).status).toBe(403); expect((await manager.get('/reports/user-activity')).status).toBe(403);
  });
});

describe('finance', () => {
  beforeAll(() => settings({ financeEnabled: true }));
  const fin = { currency: 'USD', costMinor: 100, priceMinor: 150 };
  it('values stock at weighted average cost and reconciles to the cent', async () => {
    const c = await category(); const p = await product(admin, c, { ...fin, initialPieces: 10 }); // 10 @ 1.00
    await op(admin, 'PURCHASE_RECEIPT', p.id, 5, { lines: [{ productId: p.id, pieces: 5, unitAmountMinor: 133 }] }); // 5 @ 1.33 → 16.65 / 15
    const sale = (await op(admin, 'SALE', p.id, 4)).body.data; const m = await Movement.findOne({ operation: sale.operationId }).lean();
    expect(m).toMatchObject({ costValueMinor: -444, revenueMinor: 600, valueAfterMinor: 1221, currency: 'USD' });
    await admin.patch(`/products/${p.id}`, { priceMinor: 999, costMinor: 500 });
    const d = (await admin.get(`/dashboard?period=today&categoryId=${c}`)).body.data; expect(d.period.finance).toEqual([expect.objectContaining({ currency: 'USD', salesValue: 600, costOfGoodsSold: 444, grossProfit: 156 })]); expect(d.current.valuation[0]).toMatchObject({ acquisitionValue: 1221, potentialSalesValue: 11 * 999 });
    await admin.post(`/stock/operations/${sale.operationId}/reverse`, { reason: 'Client revenu' }); const back = (await admin.get(`/products/${p.id}`)).body.data; expect(back.stockValueMinor).toBe(1665);
    await op(admin, 'SALE', p.id, 15); expect((await admin.get(`/products/${p.id}`)).body.data.stockValueMinor).toBe(0);
    const [sum] = await Movement.aggregate([{ $match: { product: new mongoose.Types.ObjectId(p.id) } }, { $group: { _id: null, v: { $sum: '$costValueMinor' } } }]); expect(sum.v).toBe(0);
  });
  it('never mixes currencies and never invents a cost', async () => {
    const c = await category(); await product(admin, c, { ...fin, initialPieces: 10 }); await product(admin, c, { currency: 'CDF', costMinor: 250_000, priceMinor: 300_000, initialPieces: 2 }); const none = await product(admin, c, { initialPieces: 7 });
    const v = (await admin.get(`/reports/valuation?categoryId=${c}`)).body.data; expect(v.totals.byCurrency).toEqual([expect.objectContaining({ currency: 'CDF', acquisitionValue: 500_000 }), expect.objectContaining({ currency: 'USD', acquisitionValue: 1000 })]); expect(v.rows).toHaveLength(2);
    await op(admin, 'SALE', none.id, 1); expect(await Movement.findOne({ product: none.id, type: 'SALE' }).lean()).toMatchObject({ costValueMinor: null, revenueMinor: null, currency: null });
    const priced = await product(admin, c, { currency: 'USD', priceMinor: 500, initialPieces: 5 }); await op(admin, 'SALE', priced.id, 1); const d = (await admin.get(`/dashboard?period=today&productId=${priced.id}`)).body.data; expect(d.period.finance[0]).toMatchObject({ salesValue: 500, grossProfit: 0, incompleteSales: 1 });
  });
  it('hides costs from viewers', async () => {
    const p = await product(admin, cat, { ...fin, initialPieces: 1 }); const seen = (await viewer.get(`/products/${p.id}`)).body.data; expect(seen).toMatchObject({ costMinor: null, stockValueMinor: null, averageCostMinor: null, priceMinor: 150 });
    expect((await viewer.get('/reports/receipts')).body.data.columns.map((c: { key: string }) => c.key)).not.toContain('value'); expect((await viewer.get('/dashboard')).body.data.current.valuation).toBeUndefined();
  });
});

describe('query plans', () => {
  it('serves the main history queries from indexes', async () => {
    const p = await product(admin, cat, { initialPieces: 5 }); const id = new mongoose.Types.ObjectId(p.id);
    const plan = async (q: object, sort: Record<string, 1 | -1>) => { const e = await Movement.find(q).sort(sort).limit(20).explain('executionStats') as unknown as { executionStats: { executionStages: object } }; return JSON.stringify(e.executionStats.executionStages); };
    for (const s of [await plan({ product: id }, { seq: -1 }), await plan({}, { createdAt: -1, _id: -1 }), await plan({ product: id, createdAt: { $gte: new Date(0) } }, { createdAt: 1 }), await plan({ effectiveType: 'SALE' }, { createdAt: -1 })]) { expect(s).toContain('IXSCAN'); expect(s).not.toContain('COLLSCAN'); expect(s).not.toContain('"stage":"SORT"'); }
  });
});
