import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Alert, AuditLog, Idempotency, Movement, Operation, Product } from '../src/models/index.js';
import * as alerts from '../src/modules/alerts/service.js';
import { category, client, op, product, stockOf, type Client } from './helpers.js';

let admin: Client; let manager: Client; let viewer: Client; let cat: string;
beforeAll(async () => { [admin, manager, viewer] = await Promise.all([client('SUPERADMIN'), client('STOCK_MANAGER'), client('VIEWER')]); cat = await category(); });
const code = (r: { body: { error?: { code: string } } }) => r.body.error?.code;

describe('stock engine', () => {
  it('follows the reference scenario: 100 → 80 → 130 → 125 → 128 → 118', async () => {
    const p = await product(admin, cat, { initialPieces: 100 });
    expect(p.currentStock).toBe(100);
    for (const [type, qty, expected] of [['SALE', 20, 80], ['PURCHASE_RECEIPT', 50, 130], ['DAMAGE', 5, 125], ['CUSTOMER_RETURN', 3, 128], ['SUPPLIER_RETURN', 10, 118]] as const) {
      const r = await op(admin, type, p.id, qty);
      expect(r.status).toBe(201);
      expect(r.body.data.lines[0].stockAfter).toBe(expected);
    }
    expect(await stockOf(admin, p.id)).toBe(118);
    const [sum] = await Movement.aggregate([{ $match: { product: new mongoose.Types.ObjectId(p.id) } }, { $group: { _id: null, q: { $sum: '$quantity' } } }]);
    expect(sum.q).toBe(118);
  });

  it('accounts for lost merchandise independently in the balance and signed ledger', async () => {
    const p = await product(admin, cat, { initialPieces: 12 });
    expect((await op(admin, 'LOSS', p.id, 2)).status).toBe(201);
    const [ledger] = await Movement.aggregate([
      { $match: { product: new mongoose.Types.ObjectId(p.id) } },
      { $group: { _id: null, balance: { $sum: '$quantity' } } },
    ]);
    expect(ledger.balance).toBe(10);
    expect(await stockOf(admin, p.id)).toBe(ledger.balance);
  });
  it('rejects a sale above available stock and says how much is left', async () => {
    const p = await product(admin, cat, { initialPieces: 5 });
    const r = await op(admin, 'SALE', p.id, 6);
    expect(r.status).toBe(409); expect(code(r)).toBe('INSUFFICIENT_STOCK'); expect(r.body.error.details.lines[0]).toMatchObject({ currentStock: 5, requested: 6 });
    expect(await stockOf(admin, p.id)).toBe(5);
  });
  it.each([0, -3, 1.5, '4', null])('rejects quantity %s', async (pieces) => { const p = await product(admin, cat, { initialPieces: 5 }); expect((await admin.post('/stock/operations', { type: 'SALE', lines: [{ productId: p.id, pieces }] })).status).toBe(400); expect(await stockOf(admin, p.id)).toBe(5); });
  it('rejects MongoDB operators and unknown fields', async () => {
    expect((await admin.post('/stock/operations', { type: 'SALE', lines: [{ productId: { $ne: null }, pieces: 1 }] })).status).toBe(400);
    const p = await product(admin, cat, { initialPieces: 5 });
    expect((await admin.patch(`/products/${p.id}`, { currentStock: 999 })).status).toBe(400);
    expect((await admin.get('/products?search[$ne]=x')).status).toBe(400);
  });
  it('rejects unknown and archived products, and viewers', async () => {
    expect((await op(admin, 'SALE', 'a'.repeat(24), 1)).status).toBe(404);
    const p = await product(admin, cat);
    expect((await admin.post(`/products/${p.id}/archive`)).status).toBe(200);
    expect(code(await op(admin, 'PURCHASE_RECEIPT', p.id, 1))).toBe('PRODUCT_ARCHIVED');
    const q = await product(admin, cat, { initialPieces: 3 });
    expect((await op(viewer, 'SALE', q.id, 1)).status).toBe(403);
    expect(code(await admin.post(`/products/${q.id}/archive`))).toBe('PRODUCT_HAS_STOCK');
  });
  it('processes a repeated request once and refuses a reused key', async () => {
    const p = await product(admin, cat, { initialPieces: 50 }); const key = randomUUID();
    const a = await op(admin, 'SALE', p.id, 10, {}, key); const b = await op(admin, 'SALE', p.id, 10, {}, key);
    expect(b.body.data).toEqual(a.body.data); expect(b.headers['idempotent-replay']).toBe('true'); expect(await stockOf(admin, p.id)).toBe(40);
    expect(code(await op(admin, 'SALE', p.id, 11, {}, key))).toBe('IDEMPOTENCY_KEY_REUSED');
  });
  it('processes simultaneous twins once, even when they empty the stock', async () => {
    const p = await product(admin, cat, { initialPieces: 10 }); const key = randomUUID();
    const rs = await Promise.all(Array.from({ length: 6 }, () => op(admin, 'SALE', p.id, 10, {}, key)));
    expect(rs.map((r) => r.status)).toEqual(Array(6).fill(201)); expect(new Set(rs.map((r) => r.body.data.operationId)).size).toBe(1);
    expect(await stockOf(admin, p.id)).toBe(0); expect(await Movement.countDocuments({ product: p.id })).toBe(2);
  });
  it('never goes negative under concurrent sales', async () => {
    const p = await product(admin, cat, { initialPieces: 25 });
    const rs = await Promise.all(Array.from({ length: 12 }, () => op(admin, 'SALE', p.id, 4)));
    const ok = rs.filter((r) => r.status === 201).length;
    expect(ok).toBe(6); expect(rs.filter((r) => r.status !== 201).every((r) => code(r) === 'INSUFFICIENT_STOCK')).toBe(true); expect(await stockOf(admin, p.id)).toBe(1);
    const seqs = await Movement.find({ product: p.id }).sort({ seq: 1 }).lean();
    seqs.forEach((m, i) => { expect(m.seq).toBe(i + 1); expect(m.stockAfter).toBe(m.stockBefore + m.quantity); if (i) expect(m.stockBefore).toBe(seqs[i - 1]?.stockAfter); });
  });
  it('applies bulk operations entirely or not at all', async () => {
    const [a, b] = await Promise.all([product(admin, cat, { initialPieces: 10 }), product(admin, cat, { initialPieces: 1 })]);
    const r = await admin.post('/stock/operations', { type: 'SALE', lines: [{ productId: a.id, pieces: 5 }, { productId: b.id, pieces: 2 }] });
    expect(code(r)).toBe('INSUFFICIENT_STOCK'); expect(await stockOf(admin, a.id)).toBe(10);
    // The same product on two lines shares one balance.
    expect(code(await admin.post('/stock/operations', { type: 'SALE', lines: [{ productId: a.id, pieces: 6 }, { productId: a.id, pieces: 6 }] }))).toBe('INSUFFICIENT_STOCK');
    const ok = await admin.post('/stock/operations', { type: 'SALE', lines: [{ productId: a.id, pieces: 6 }, { productId: a.id, pieces: 4 }] });
    expect(ok.body.data.lines.map((l: { stockAfter: number }) => l.stockAfter)).toEqual([4, 0]);
  });
  it('leaves nothing behind when the transaction fails midway', async () => {
    const p = await product(admin, cat, { initialPieces: 10 });
    const before = await Promise.all([Operation.countDocuments(), Movement.countDocuments(), AuditLog.countDocuments(), Idempotency.countDocuments()]);
    const spy = vi.spyOn(Alert, 'updateOne').mockImplementation(() => { throw new Error('boom'); });
    expect((await op(admin, 'SALE', p.id, 2)).status).toBe(500);
    spy.mockRestore();
    expect(await stockOf(admin, p.id)).toBe(10);
    expect(await Promise.all([Operation.countDocuments(), Movement.countDocuments(), AuditLog.countDocuments(), Idempotency.countDocuments()])).toEqual(before);
    expect(alerts.pushEnabled).toBe(false);
  });
  it('converts cartons and keeps history when packaging changes', async () => {
    const p = await product(admin, cat, { packageType: 'CARTON', unitsPerPackage: 24, initialPackages: 2, initialPieces: 5 });
    expect(p.currentStock).toBe(53);
    expect((await admin.patch(`/products/${p.id}`, { unitsPerPackage: 12 })).status).toBe(200);
    const r = await admin.post('/stock/operations', { type: 'SALE', lines: [{ productId: p.id, packages: 1 }] });
    expect(r.body.data.lines[0].stockAfter).toBe(41);
    const ms = await Movement.find({ product: p.id }).sort({ seq: 1 }).lean();
    expect(ms[0]).toMatchObject({ quantity: 53, entered: { packages: 2, pieces: 5, unitsPerPackage: 24 } }); expect(ms[1]).toMatchObject({ quantity: -12, entered: { packages: 1, unitsPerPackage: 12 } });
    expect(code(await admin.patch(`/products/${p.id}`, { baseUnit: 'BOTTLE' }))).toBe('FIELD_LOCKED');
  });
  it('reverses a sale once and only once', async () => {
    const p = await product(admin, cat, { initialPieces: 30 }); const sale = (await op(admin, 'SALE', p.id, 12)).body.data;
    expect((await manager.post(`/stock/operations/${sale.operationId}/reverse`, { reason: 'Erreur de saisie' })).status).toBe(403);
    const rs = await Promise.all([1, 2, 3].map(() => admin.post(`/stock/operations/${sale.operationId}/reverse`, { reason: 'Erreur de saisie' })));
    expect(rs.filter((r) => r.status === 201)).toHaveLength(1); expect(rs.filter((r) => code(r) === 'ALREADY_REVERSED')).toHaveLength(2);
    expect(await stockOf(admin, p.id)).toBe(30);
    const rev = rs.find((r) => r.status === 201)?.body.data;
    expect(code(await admin.post(`/stock/operations/${rev.operationId}/reverse`, { reason: 'Encore une fois' }))).toBe('NOT_REVERSIBLE');
  });
  it('routes corrections through approval', async () => {
    const p = await product(admin, cat, { initialPieces: 30 });
    const c = (await admin.post('/stock/corrections', { kind: 'ADJUSTMENT', productId: p.id, direction: 'OUT', pieces: 4, reason: 'Erreur de réception' })).body.data;
    expect(await stockOf(admin, p.id)).toBe(30); expect(await Alert.countDocuments({ dedupeKey: `correction:${c._id}`, status: 'ACTIVE' })).toBe(1);
    expect((await manager.post(`/stock/corrections/${c._id}/decision`, { decision: 'APPROVE' })).status).toBe(403);
    expect((await admin.post(`/stock/corrections/${c._id}/decision`, { decision: 'APPROVE' })).status).toBe(200);
    expect(await stockOf(admin, p.id)).toBe(26); expect(code(await admin.post(`/stock/corrections/${c._id}/decision`, { decision: 'APPROVE' }))).toBe('ALREADY_PROCESSED');
    expect(await Alert.countDocuments({ dedupeKey: `correction:${c._id}`, status: 'ACTIVE' })).toBe(0);
  });
  it('keeps the ledger append-only', async () => {
    await expect(Movement.updateOne({}, { $set: { quantity: 1 } })).rejects.toThrow('append-only');
    await expect(Movement.deleteMany({})).rejects.toThrow('append-only');
  });
  it('keeps one alert per product and resolves it when stock recovers', async () => {
    const p = await product(admin, cat, { initialPieces: 20, minStock: 10 }); const key = `stock:${p.id}`;
    await op(admin, 'SALE', p.id, 11); await op(admin, 'SALE', p.id, 1); await op(admin, 'SALE', p.id, 1);
    let list = await Alert.find({ dedupeKey: key }).lean();
    expect(list).toHaveLength(1); expect(list[0]).toMatchObject({ type: 'LOW_STOCK', occurrences: 3, data: { stock: 7 } });
    await admin.post('/notifications/read-all'); await op(admin, 'SALE', p.id, 7);
    list = await Alert.find({ dedupeKey: key }).lean(); expect(list).toHaveLength(1); expect(list[0]).toMatchObject({ type: 'OUT_OF_STOCK', readBy: [] });
    await op(admin, 'PURCHASE_RECEIPT', p.id, 100); expect(await Alert.findOne({ dedupeKey: key }).lean()).toMatchObject({ status: 'RESOLVED' });
    await op(admin, 'SALE', p.id, 95); expect(await Alert.countDocuments({ dedupeKey: key, status: 'ACTIVE' })).toBe(1);
  });
  it('detects a corrupted balance, never fixes it silently, and repairs it on request', async () => {
    const p = await product(admin, cat, { initialPieces: 40 });
    expect((await admin.post('/stock/integrity/check')).body.data.healthy).toBe(true);
    await mongoose.connection.collection('products').updateOne({ _id: new mongoose.Types.ObjectId(p.id) }, { $set: { currentStock: 47 } });
    const bad = (await admin.post('/stock/integrity/check')).body.data;
    expect(bad.healthy).toBe(false); expect(bad.balanceMismatches).toEqual([expect.objectContaining({ product: p.id, stored: 47, ledger: 40, difference: 7 })]);
    expect(await stockOf(admin, p.id)).toBe(47); expect(await Alert.countDocuments({ type: 'INTEGRITY', status: 'ACTIVE' })).toBe(1);
    const n = await Movement.countDocuments({ product: p.id });
    const fix = await admin.post('/stock/integrity/repair', { productId: p.id, reason: 'Solde modifié hors application' });
    expect(fix.body.data.report.healthy).toBe(true); expect(await stockOf(admin, p.id)).toBe(40); expect(await Movement.countDocuments({ product: p.id })).toBe(n);
    expect(await AuditLog.countDocuments({ action: 'INTEGRITY_REPAIR', resourceId: p.id })).toBe(1); expect(await Alert.countDocuments({ type: 'INTEGRITY', status: 'ACTIVE' })).toBe(0);
  });
});

describe('stocktaking', () => {
  async function session(pieces: number) {
    const c = await category(); const p = await product(admin, c, { initialPieces: pieces });
    const s = (await admin.post('/stocktaking', { title: 'Inventaire test', categoryId: c })).body.data;
    const live = async () => (await Product.findById(p.id).lean())?.stockVersion as number;
    return { p, s, live, countAs: async (n: number, v?: number) => admin.put(`/stocktaking/${s._id}/items/${p.id}`, { pieces: n, seenVersion: v ?? (await live()) }) };
  }
  it('posts the difference (150 vs 145 → -5) once', async () => {
    const { p, s, countAs } = await session(150);
    expect((await countAs(145)).body.data).toMatchObject({ expected: 150, counted: 145, difference: -5 });
    await admin.post(`/stocktaking/${s._id}/submit`);
    expect((await manager.post(`/stocktaking/${s._id}/approve`)).status).toBe(403);
    const rs = await Promise.all([1, 2, 3].map(() => admin.post(`/stocktaking/${s._id}/approve`)));
    expect(rs.filter((r) => r.status === 200)).toHaveLength(1); expect(rs.filter((r) => code(r) === 'ALREADY_PROCESSED')).toHaveLength(2);
    expect(await stockOf(admin, p.id)).toBe(145); expect(await Movement.find({ product: p.id, type: 'STOCKTAKING_CORRECTION' }).lean()).toEqual([expect.objectContaining({ quantity: -5, stockBefore: 150, stockAfter: 145 })]);
    expect(rs.find((r) => r.status === 200)?.body.data.figures).toMatchObject({ counted: 1, negative: 1, accuracy: 0 });
  });
  it('refuses an ambiguous count and flags movements after the count', async () => {
    const { p, s, live, countAs } = await session(100); const seen = await live();
    await op(admin, 'SALE', p.id, 10);
    expect(code(await countAs(90, seen))).toBe('COUNT_AMBIGUOUS');
    expect((await countAs(88)).status).toBe(200); // system says 90 now: 2 are missing
    await op(admin, 'SALE', p.id, 20);
    await admin.post(`/stocktaking/${s._id}/submit`);
    expect(code(await admin.post(`/stocktaking/${s._id}/approve`))).toBe('RECOUNT_REVIEW_REQUIRED');
    expect((await admin.post(`/stocktaking/${s._id}/approve`, { acceptMoved: true })).status).toBe(200);
    expect(await stockOf(admin, p.id)).toBe(68); // 100 - 10 - 20 - 2
  });
  it('can be rejected and resumed', async () => {
    const { s, countAs } = await session(10); await countAs(9); await admin.post(`/stocktaking/${s._id}/submit`);
    expect((await admin.post(`/stocktaking/${s._id}/reject`, { note: 'Recompter le rayon' })).body.data.status).toBe('REJECTED');
    expect((await admin.post(`/stocktaking/${s._id}/reopen`)).body.data.status).toBe('IN_PROGRESS'); expect((await countAs(10)).status).toBe(200);
    expect((await admin.post(`/stocktaking/${s._id}/cancel`)).body.data.status).toBe('CANCELLED');
  });
});
