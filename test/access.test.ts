import { randomUUID } from 'node:crypto';
import ExcelJS from 'exceljs';
import supertest from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { Alert, AuditLog, Movement, Product, Session, User } from '../src/models/index.js';
import { parseCsv } from '../src/modules/products/import.js';
import { app, category, client, login, makeUser, PASSWORD, type Client } from './helpers.js';

const code = (r: { body: { error?: { code: string } } }) => r.body.error?.code;
const cookieOf = (r: { headers: Record<string, unknown> }) => String((r.headers['set-cookie'] as string[] | undefined)?.[0]).split(';')[0] ?? '';
const refresh = (cookie: string) => supertest(app).post('/api/v1/auth/refresh').set('X-Mitwaba-Client', 'web').set('Cookie', cookie);
let admin: Client; let manager: Client;
beforeAll(async () => { [admin, manager] = await Promise.all([client('SUPERADMIN'), client('STOCK_MANAGER')]); });

describe('authentication', () => {
  it('sets a protected cookie and never returns the hash', async () => {
    const u = await makeUser('VIEWER'); const r = await login(u.email); const raw = String((r.headers['set-cookie'] as unknown as string[])[0]);
    expect(raw).toContain('HttpOnly'); expect(raw).toContain('SameSite=Strict'); expect(JSON.stringify(r.body)).not.toContain('argon2'); expect((await User.findById(u.id).select('+passwordHash').lean())?.passwordHash).toMatch(/^\$argon2id\$/);
  });
  it('gives the same answer for a wrong password and an unknown account, then locks', async () => {
    const u = await makeUser('VIEWER'); expect(code(await login('nobody@test.cd'))).toBe('INVALID_CREDENTIALS');
    for (let i = 0; i < 5; i++) expect(code(await login(u.email, 'Mauvais-mot-1'))).toBe('INVALID_CREDENTIALS');
    expect(code(await login(u.email))).toBe('ACCOUNT_LOCKED');
  });
  it('rotates refresh tokens, tolerates one lost response, and revokes on reuse', async () => {
    const u = await makeUser('VIEWER'); const c1 = cookieOf(await login(u.email)); const r2 = await refresh(c1); const c2 = cookieOf(r2); expect(r2.status).toBe(200); expect(c2).not.toBe(c1);
    expect((await refresh(c1)).status).toBe(200); // the reply carrying c2 was lost: retry within the grace period
    const c3 = cookieOf(await login(u.email)); const c4 = cookieOf(await refresh(c3));
    await Session.updateMany({ user: u.id }, { $set: { rotatedAt: new Date(Date.now() - 60_000) } });
    expect(code(await refresh(c3))).toBe('TOKEN_REUSED'); expect(code(await refresh(c4))).toBe('SESSION_EXPIRED'); expect(await AuditLog.countDocuments({ action: 'REFRESH_TOKEN_REUSE' })).toBe(1);
  });
  it('blocks cross-site use of the cookie', async () => {
    const u = await makeUser('VIEWER'); const c = cookieOf(await login(u.email));
    expect(code(await supertest(app).post('/api/v1/auth/refresh').set('Cookie', c))).toBe('ORIGIN_REJECTED'); expect(code(await refresh(c).set('Origin', 'https://evil.example'))).toBe('ORIGIN_REJECTED');
  });
  it('ends access immediately on revocation, deactivation and logout', async () => {
    const v = await client('VIEWER'); await Session.updateMany({ user: v.id }, { $set: { revokedAt: new Date() } }); expect(code(await v.get('/auth/me'))).toBe('SESSION_EXPIRED');
    const w = await client('VIEWER'); await admin.patch(`/users/${w.id}`, { active: false }); expect((await w.get('/products')).status).toBe(401); expect(code(await login(w.email))).toBe('INVALID_CREDENTIALS');
    const u = await makeUser('VIEWER'); const c = cookieOf(await login(u.email)); await supertest(app).post('/api/v1/auth/logout').set('X-Mitwaba-Client', 'web').set('Cookie', c); expect((await refresh(c)).status).toBe(401);
  });
  it('requires the current password and forces a change after a reset', async () => {
    const v = await client('VIEWER'); expect((await v.post('/auth/change-password', { currentPassword: 'x', newPassword: 'Nouveau-Code-77' })).status).toBe(400); expect((await v.post('/auth/change-password', { currentPassword: PASSWORD, newPassword: 'court' })).status).toBe(400);
    await admin.post(`/users/${v.id}/reset-password`, { password: 'Provisoire-2026' }); const t = (await login(v.email, 'Provisoire-2026')).body.data.accessToken; const call = supertest(app).get('/api/v1/products').set('Authorization', `Bearer ${t}`); expect(code(await call)).toBe('PASSWORD_CHANGE_REQUIRED');
    expect((await supertest(app).post('/api/v1/auth/change-password').set('Authorization', `Bearer ${t}`).send({ currentPassword: 'Provisoire-2026', newPassword: 'Nouveau-Code-77' })).status).toBe(200);
  });
  it('always keeps one active superadmin, even under simultaneous demotions', async () => {
    await User.updateMany({ role: 'SUPERADMIN', _id: { $ne: admin.id } }, { $set: { active: false } }); const other = await client('SUPERADMIN');
    const rs = await Promise.all([admin.patch(`/users/${other.id}`, { role: 'VIEWER' }), other.patch(`/users/${admin.id}`, { role: 'VIEWER' })]);
    expect(rs.filter((r) => r.status === 200)).toHaveLength(1); expect(await User.countDocuments({ role: 'SUPERADMIN', active: true })).toBe(1);
    await User.updateOne({ _id: admin.id }, { $set: { role: 'SUPERADMIN', active: true } }); await User.updateOne({ _id: other.id }, { $set: { active: false } }); expect(code(await admin.patch(`/users/${admin.id}`, { active: false }))).toBe('LAST_SUPERADMIN');
  });
  it('answers preflight requests for the configured site only', async () => {
    const ask = (origin: string) => supertest(app).options('/api/v1/stock/operations').set('Origin', origin).set('Access-Control-Request-Method', 'POST').set('Access-Control-Request-Headers', 'authorization,content-type,idempotency-key,x-mitwaba-client');
    const ok = await ask('http://localhost:5173'); expect(ok.status).toBe(204); expect(ok.headers).toMatchObject({ 'access-control-allow-origin': 'http://localhost:5173', 'access-control-allow-credentials': 'true' }); expect(ok.headers['access-control-allow-headers']).toContain('idempotency-key');
    expect((await ask('https://evil.example')).headers['access-control-allow-origin']).toBeUndefined();
  });
  it('allows only configured origins and hides internals', async () => {
    expect((await supertest(app).get('/health').set('Origin', 'https://evil.example')).headers['access-control-allow-origin']).toBeUndefined(); expect((await supertest(app).get('/health/ready')).status).toBe(200);
    const r = await supertest(app).post('/api/v1/auth/login').set('Content-Type', 'application/json').send('{bad'); expect(r.status).toBe(400); expect(JSON.stringify(r.body)).not.toMatch(/node_modules|at /);
  });
});

describe('sign-up', () => {
  const register = (b: object) => supertest(app).post('/api/v1/auth/register').set('X-Mitwaba-Client', 'web').send(b);
  const form = () => ({ name: 'Nouvelle Personne', email: `${randomUUID()}@test.cd`, password: PASSWORD });
  it('opens no access and holds no role until a superadmin gives one', async () => {
    const f = form(); expect((await register(f)).status).toBe(202); expect(code(await login(f.email))).toBe('ACCOUNT_PENDING'); expect(code(await login(f.email, 'Mauvais-mot-1'))).toBe('INVALID_CREDENTIALS');
    const u = await User.findOne({ email: f.email }).lean(); const id = String(u?._id); expect(u).toMatchObject({ pending: true, active: false, role: null }); expect((await admin.get(`/users?search=${f.email}`)).body.data[0]).toMatchObject({ pending: true, role: null }); expect(code(await admin.post(`/users/${id}/approve`))).toBe('VALIDATION_ERROR'); expect(await Alert.countDocuments({ dedupeKey: `user:${id}`, status: 'ACTIVE' })).toBe(1);
    expect((await manager.post(`/users/${id}/approve`, { role: 'SUPERADMIN' })).status).toBe(403); expect(code(await admin.patch(`/users/${id}`, { active: true }))).toBe('INVALID_STATUS');
    expect((await admin.post(`/users/${id}/approve`, { role: 'VIEWER' })).body.data).toMatchObject({ role: 'VIEWER', active: true, pending: false }); expect((await login(f.email)).body.data.user.role).toBe('VIEWER');
    expect(await Alert.countDocuments({ dedupeKey: `user:${id}`, status: 'ACTIVE' })).toBe(0); expect(code(await admin.post(`/users/${id}/approve`, { role: 'SUPERADMIN' }))).toBe('ALREADY_PROCESSED'); expect(code(await admin.post(`/users/${id}/reject`))).toBe('ALREADY_PROCESSED');
  });
  it('opens only the very first account directly, even when several people race for it', async () => {
    const saved = await User.find().select('+passwordHash').lean(); await User.deleteMany({});
    try {
      const pub = async () => (await supertest(app).get('/api/v1/settings/public')).body.data.firstAccount;
      expect(await pub()).toBe(true);
      const forms = [form(), form(), form(), form()]; const rs = await Promise.all(forms.map(register));
      expect(rs.map((r) => r.body.data?.status).sort()).toEqual(['ACTIVE', 'PENDING', 'PENDING', 'PENDING']); expect(await User.countDocuments({ active: true })).toBe(1);
      const winner = forms[rs.findIndex((r) => r.body.data.status === 'ACTIVE')]; expect((await login(winner?.email ?? '')).body.data.user.role).toBe('SUPERADMIN');
      expect(await pub()).toBe(false); expect((await register(form())).body.data.status).toBe('PENDING');
    } finally { await User.deleteMany({}); await User.insertMany(saved); }
  });
  it('removes a rejected sign-up and never touches an existing account', async () => {
    const f = form(); await register(f); const id = String((await User.findOne({ email: f.email }).lean())?._id); expect((await admin.post(`/users/${id}/reject`)).status).toBe(200); expect(code(await login(f.email))).toBe('INVALID_CREDENTIALS');
    const known = await makeUser('VIEWER'); const r = await register({ ...f, email: known.email, password: 'Autre-Secret-99' }); expect(r.status).toBe(202); expect(r.body.data).toEqual({ status: 'PENDING' }); expect((await login(known.email)).status).toBe(200);
  });
  it('validates the form and can be switched off', async () => {
    for (const role of ['ROOT', 'SUPERADMIN', 'STOCK_MANAGER', 'VIEWER']) { const f = { ...form(), role }; expect((await register(f)).status, role).toBe(400); expect(await User.countDocuments({ email: f.email })).toBe(0); } expect((await register({ ...form(), password: 'court' })).status).toBe(400); expect((await register({ ...form(), active: true })).status).toBe(400);
    await admin.patch('/settings', { signupEnabled: false }); expect(code(await register(form()))).toBe('SIGNUP_DISABLED'); await admin.patch('/settings', { signupEnabled: true });
  });
});

describe('import', () => {
  const upload = (buf: Buffer, name: string) => supertest(app).post(`/api/v1/products/import/preview?fileName=${name}`).set('Authorization', `Bearer ${admin.token}`).set('Content-Type', 'application/octet-stream').send(buf);
  it('parses quoted CSV', () => { expect(parseCsv('\uFEFFa;b\r\n"x;1";"say ""hi"""\n')).toEqual([['a', 'b'], ['x;1', 'say "hi"']]); });
  it('previews with row errors, then imports valid rows once with ledger entries', async () => {
    const tag = randomUUID().slice(0, 8);
    const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('Produits');
    ws.addRows([['Nom*', 'SKU', 'Catégorie*', 'Unité', 'Emballage', 'Pièces par emballage', 'Stock initial', 'Seuil'], [`Savon ${tag}`, `S-${tag}`, `Hygiène ${tag}`, 'pièce', 'carton', 12, 30, 5], [`Huile ${tag}`, '', `Hygiène ${tag}`, 'bouteille', '', '', 0, ''], [`Sel ${tag}`, `S-${tag}`, 'X', '', '', '', 1, 1], ['', '', 'X', '', '', '', -4, 1]]);
    const p = (await upload(Buffer.from(await wb.xlsx.writeBuffer()), 'p.xlsx')).body.data;
    expect(p).toMatchObject({ status: 'PREVIEW', total: 4, valid: 2, invalid: 2 }); expect(p.rows[2].errors).toContainEqual({ field: 'sku', code: 'DUPLICATE_IN_FILE' }); expect(p.rows[3].errors.map((e: { code: string }) => e.code)).toContain('INVALID_NUMBER'); expect(await Product.countDocuments({ sku: `S-${tag}`.toUpperCase() })).toBe(0);
    const rs = await Promise.all([admin.post(`/products/import/${p.id}/confirm`), admin.post(`/products/import/${p.id}/confirm`)]); expect(rs.map((r) => r.status).sort()).toEqual([202, 409]);
    let done; do { await new Promise((r) => setTimeout(r, 100)); done = (await admin.get(`/products/import/${p.id}`)).body.data; } while (done.status !== 'DONE');
    expect(done).toMatchObject({ imported: 2, failed: 0 }); const soap = await Product.findOne({ sku: `S-${tag}`.toUpperCase() }).lean(); expect(soap).toMatchObject({ currentStock: 30, unitsPerPackage: 12 }); expect(await Movement.find({ product: soap?._id }).lean()).toEqual([expect.objectContaining({ type: 'INITIAL_STOCK', quantity: 30 })]);
  });
  it('rejects files that are not spreadsheets or lack columns', async () => { expect(code(await upload(Buffer.from([1, 0, 2, 0]), 'x.xlsx'))).toBe('UNSUPPORTED_FILE'); expect(code(await upload(Buffer.from('PK\u0003\u0004zzz'), 'x.xlsx'))).toBe('UNSUPPORTED_FILE'); expect(code(await upload(Buffer.from('foo;bar\n1;2'), 'x.csv'))).toBe('VALIDATION_ERROR'); });
});

describe('products', () => {
  it('enforces unique SKU and barcode, finds by accent-free words, and logs changes', async () => {
    const cat = await category(); const b = randomUUID().slice(0, 12); const a = await admin.post('/products', { name: `Café Moulu ${b}`, category: cat, barcode: b }); expect(a.body.data.sku).toMatch(/^PRD-\d{6}$/);
    expect((await admin.post('/products', { name: 'Autre', category: cat, barcode: b })).body.error).toMatchObject({ code: 'DUPLICATE_VALUE', details: { field: 'barcode' } });
    expect((await admin.get(`/products?search=${encodeURIComponent(`moulu cafe ${b}`)}`)).body.data).toHaveLength(1); expect((await admin.get(`/products/lookup?code=${b}`)).body.data.id).toBe(a.body.data.id);
    await admin.patch(`/products/${a.body.data.id}`, { name: 'Café Doux' }); expect(await AuditLog.findOne({ action: 'PRODUCT_UPDATED', resourceId: a.body.data.id }).lean()).toMatchObject({ before: { name: `Café Moulu ${b}` }, after: { name: 'Café Doux' } });
  });
  it('accepts only real images', async () => {
    const cat = await category(); const p = (await admin.post('/products', { name: 'Photo', category: cat })).body.data; const put = (b: Buffer) => supertest(app).put(`/api/v1/products/${p.id}/image`).set('Authorization', `Bearer ${admin.token}`).set('Content-Type', 'image/png').send(b);
    expect(code(await put(Buffer.from('<svg onload=alert(1)>')))).toBe('UNSUPPORTED_FILE'); expect(code(await put(Buffer.alloc(500_000)))).toBe('PAYLOAD_TOO_LARGE');
    const ok = await put(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')); expect(ok.status).toBe(200); expect((await supertest(app).get(`/api/v1/images/${ok.body.data.imageKey}`)).headers['content-type']).toBe('image/png');
  });
});
