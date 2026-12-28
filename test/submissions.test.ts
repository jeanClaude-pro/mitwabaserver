import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { Alert, AuditLog, Movement, Operation, Submission } from '../src/models/index.js';
import { category, client, op, product, stockOf, type Client } from './helpers.js';

let admin: Client; let manager: Client; let other: Client; let viewer: Client; let cat: string;
beforeAll(async () => { [admin, manager, other, viewer] = await Promise.all([client('SUPERADMIN'), client('STOCK_MANAGER'), client('STOCK_MANAGER'), client('VIEWER')]); cat = await category(); });
const code = (r: { body: { error?: { code: string } } }) => r.body.error?.code;
const report = (c: Client, type: string, productId: string, pieces: number, extra: object = {}, key?: string) => c.post('/submissions', { type, reason: 'Motif de test', lines: [{ productId, pieces }], ...extra }, key);
const decide = (c: Client, id: string, body: object = { decision: 'APPROVE' }, key?: string) => c.post(`/submissions/${id}/decision`, body, key);
/** Every key that carries a balance anywhere in the API. */
const FIGURES = /currentStock|stockBefore|stockAfter|stockStatus|minStock|stockVersion|initialStock|stockValue|cost|price|available/i;
const isClean = (v: unknown) => expect(JSON.stringify(v)).not.toMatch(FIGURES);

describe('submissions', () => {
  it('changes nothing until a superadmin confirms, then posts once under the name of the manager', async () => {
    const p = await product(admin, cat, { initialPieces: 30 });
    const r = await report(manager, 'SALE', p.id, 4);
    expect(r.status).toBe(201); expect(r.body.data).toMatchObject({ status: 'PENDING', reference: expect.stringMatching(/^SOU-\d{6}$/) }); isClean(r.body);
    const { id } = r.body.data;
    expect(await stockOf(admin, p.id)).toBe(30); expect(await Movement.countDocuments({ product: p.id })).toBe(1); expect(await Alert.countDocuments({ dedupeKey: `submission:${id}`, status: 'ACTIVE' })).toBe(1);
    for (const c of [manager, viewer]) expect((await decide(c, id)).status).toBe(403);
    expect((await admin.get('/submissions?status=PENDING&limit=100')).body.data.find((s: { _id: string }) => s._id === id).lines[0]).toMatchObject({ quantity: 4, currentStock: 30 });
    const ok = await decide(admin, id); expect(ok.status).toBe(200); expect(ok.body.data.operation.lines[0]).toMatchObject({ stockBefore: 30, stockAfter: 26 });
    expect(await stockOf(admin, p.id)).toBe(26); expect(code(await decide(admin, id))).toBe('ALREADY_PROCESSED'); expect(await Alert.countDocuments({ dedupeKey: `submission:${id}`, status: 'ACTIVE' })).toBe(0);
    expect(await Movement.findOne({ product: p.id, type: 'SALE' }).lean()).toMatchObject({ userName: 'Test STOCK_MANAGER', quantity: -4 });
    expect(await AuditLog.findOne({ action: 'SUBMISSION_APPROVED', resourceId: id }).lean()).toMatchObject({ userName: 'Test SUPERADMIN' }); expect((await AuditLog.findOne({ action: 'STOCK_SALE', resourceId: ok.body.data.operation.operationId }).lean())?.user?.toHexString()).toBe(admin.id);
  });
  it('posts once when several confirmations arrive together', async () => {
    const p = await product(admin, cat, { initialPieces: 30 }); const { id } = (await report(manager, 'SALE', p.id, 5)).body.data;
    const rs = await Promise.all(Array.from({ length: 5 }, () => decide(admin, id)));
    expect(rs.filter((r) => r.status === 200)).toHaveLength(1); expect(rs.filter((r) => code(r) === 'ALREADY_PROCESSED')).toHaveLength(4);
    expect(await stockOf(admin, p.id)).toBe(25); expect(await Operation.countDocuments({ submission: id })).toBe(1);
  });
  it('never tells the manager that stock is short; the superadmin learns it and the request stays open', async () => {
    const p = await product(admin, cat, { initialPieces: 3 }); const r = await report(manager, 'SALE', p.id, 10); expect(r.status).toBe(201); isClean(r.body);
    const { id } = r.body.data; const refused = await decide(admin, id); expect(code(refused)).toBe('INSUFFICIENT_STOCK'); expect(refused.body.error.details.lines[0]).toMatchObject({ currentStock: 3, requested: 10 });
    expect(await Submission.findById(id).lean()).toMatchObject({ status: 'PENDING', decidedBy: null }); expect(await stockOf(admin, p.id)).toBe(3); expect(await Alert.countDocuments({ dedupeKey: `submission:${id}`, status: 'ACTIVE' })).toBe(1);
    await op(admin, 'PURCHASE_RECEIPT', p.id, 20); expect((await decide(admin, id)).status).toBe(200); expect(await stockOf(admin, p.id)).toBe(13);
  });
  it('is refused only with an explanation, which its author can read', async () => {
    const p = await product(admin, cat, { initialPieces: 9 }); const { id } = (await report(manager, 'LOSS', p.id, 2)).body.data;
    expect((await decide(admin, id, { decision: 'REJECT' })).status).toBe(400); expect((await decide(admin, id, { decision: 'REJECT', note: 'Quantité à revoir' })).body.data).toEqual({ status: 'REJECTED', operation: null });
    expect(await stockOf(admin, p.id)).toBe(9); expect(code(await decide(admin, id))).toBe('ALREADY_PROCESSED');
    expect((await manager.get('/submissions?status=REJECTED')).body.data.find((s: { _id: string }) => s._id === id)).toMatchObject({ decisionNote: 'Quantité à revoir', decidedByName: 'Test SUPERADMIN' });
  });
  it('shows managers their own reports only, and no stock figure anywhere', async () => {
    const p = await product(admin, cat, { initialPieces: 9 }); const { id } = (await report(other, 'SALE', p.id, 1)).body.data;
    const mine = await manager.get('/submissions?limit=100'); expect(mine.body.data.length).toBeGreaterThan(0); expect(mine.body.data.every((s: { submittedBy: string }) => s.submittedBy === manager.id)).toBe(true); expect(JSON.stringify(mine.body)).not.toContain(id); isClean(mine.body);
    const list = await manager.get('/products/options?limit=100'); expect(list.body.data.length).toBeGreaterThan(0); isClean(list.body);
    const found = await manager.get(`/products/options/lookup?code=${p.sku}`); expect(found.body.data.id).toBe(p.id); isClean(found.body);
    for (const q of ['stockStatus=OUT', 'sort=quantity']) expect((await manager.get(`/products/options?${q}`)).status, q).toBe(400);
    for (const path of ['/products', `/products/${p.id}`, '/dashboard', '/movements', '/reports/inventory', `/reports/sheet/${p.id}`, '/stocktaking', '/notifications']) expect((await manager.get(path)).status, path).toBe(403);
    for (const c of [admin, viewer]) expect((await report(c, 'SALE', p.id, 1)).status).toBe(403); expect((await op(manager, 'SALE', p.id, 1)).status).toBe(403);
  });
  it('records a repeated report once and checks its content', async () => {
    const p = await product(admin, cat, { initialPieces: 9 }); const key = randomUUID(); const a = await report(manager, 'SALE', p.id, 1, {}, key); const b = await report(manager, 'SALE', p.id, 1, {}, key);
    expect(b.body.data).toEqual(a.body.data); expect(await Submission.countDocuments({ 'lines.product': p.id })).toBe(1); expect(code(await report(manager, 'SALE', p.id, 2, {}, key))).toBe('IDEMPOTENCY_KEY_REUSED');
    for (const [type, pieces, extra] of [['SALE', 0, {}], ['SALE', -1, {}], ['ADJUSTMENT_IN', 1, {}], ['DAMAGE', 1, { reason: '' }], ['SALE', 1, { status: 'APPROVED' }], ['SALE', 1, { lines: [{ productId: p.id, packages: 1 }] }]] as const) expect((await report(manager, type, p.id, pieces, extra)).status, JSON.stringify([type, pieces, extra])).toBe(400);
    expect((await report(manager, 'SALE', 'a'.repeat(24), 1)).status).toBe(404); const q = await product(admin, cat); await admin.post(`/products/${q.id}/archive`); expect(code(await report(manager, 'PURCHASE_RECEIPT', q.id, 1))).toBe('PRODUCT_ARCHIVED');
  });
  it('keeps the reported quantity when packaging is edited before confirmation', async () => {
    const pack = { packageType: 'CARTON', unitsPerPackage: 24, initialPackages: 5 }; const [a, b] = await Promise.all([product(admin, cat, pack), product(admin, cat, pack)]);
    const send = async (id: string) => (await manager.post('/submissions', { type: 'SALE', lines: [{ productId: id, packages: 2, pieces: 1 }] })).body.data.id as string; const [sa, sb] = [await send(a.id), await send(b.id)];
    await admin.patch(`/products/${b.id}`, { unitsPerPackage: 12 }); await decide(admin, sa); await decide(admin, sb);
    expect(await Movement.findOne({ product: a.id, type: 'SALE' }).lean()).toMatchObject({ quantity: -49, entered: { packages: 2, pieces: 1 } }); expect(await Movement.findOne({ product: b.id, type: 'SALE' }).lean()).toMatchObject({ quantity: -49, entered: { packages: 0, pieces: 49 } });
  });
  it('confirms several products entirely or not at all', async () => {
    const [a, b] = await Promise.all([product(admin, cat, { initialPieces: 10 }), product(admin, cat, { initialPieces: 1 })]);
    const { id } = (await manager.post('/submissions', { type: 'SALE', lines: [{ productId: a.id, pieces: 5 }, { productId: b.id, pieces: 2 }] })).body.data;
    expect(code(await decide(admin, id))).toBe('INSUFFICIENT_STOCK'); expect(await stockOf(admin, a.id)).toBe(10); expect(await stockOf(admin, b.id)).toBe(1);
  });
});
