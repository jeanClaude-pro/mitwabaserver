import { randomUUID } from 'node:crypto';
import type { Express } from 'express';
import supertest from 'supertest';
import { createApp } from '../src/app.js';
import type { Role } from '../src/models/constants.js';
import { Category, Settings, User } from '../src/models/index.js';
import { hashPassword } from '../src/modules/auth/passwords.js';
import { clearSettingsCache, getSettings } from '../src/modules/settings/service.js';

export const app: Express = createApp();
export const PASSWORD = 'Bon-Stock-2026';
type Method = 'get' | 'post' | 'patch' | 'put' | 'delete';

export async function makeUser(role: Role, email = `${randomUUID()}@test.cd`) {
  const u = await User.create({ name: `Test ${role}`, email, role, passwordHash: await hashPassword(PASSWORD) });
  return { id: u._id.toHexString(), email };
}
export const login = (email: string, password = PASSWORD) => supertest(app).post('/api/v1/auth/login').set('X-Mitwaba-Client', 'web').send({ email, password });
export async function client(role: Role) {
  const u = await makeUser(role);
  const token = (await login(u.email)).body.data.accessToken as string;
  const call = (method: Method, path: string, body?: object, key: string = randomUUID()) => { const r = supertest(app)[method](`/api/v1${path}`).set('Authorization', `Bearer ${token}`).set('Idempotency-Key', key); return body ? r.send(body) : r; };
  return { ...u, token, call, get: (p: string) => call('get', p), post: (p: string, b: object = {}, k?: string) => call('post', p, b, k), patch: (p: string, b: object) => call('patch', p, b), put: (p: string, b: object) => call('put', p, b) };
}
export type Client = Awaited<ReturnType<typeof client>>;
export async function category(name = `Cat ${randomUUID()}`) { return (await Category.create({ name, nameKey: name.toLowerCase() }))._id.toHexString(); }
export async function settings(patch: object) { await getSettings(); await Settings.updateOne({ _id: 'app' }, { $set: patch }); clearSettingsCache(); }
export async function product(c: Client, categoryId: string, extra: object = {}): Promise<{ id: string; currentStock: number; stockVersion: number; sku: string }> {
  const r = await c.post('/products', { name: `Produit ${randomUUID()}`, category: categoryId, ...extra });
  if (r.status !== 201) throw new Error(JSON.stringify(r.body));
  return r.body.data;
}
export const op = (c: Client, type: string, productId: string, pieces: number, extra: object = {}, key?: string) => c.post('/stock/operations', { type, reason: 'Motif de test', lines: [{ productId, pieces }], ...extra }, key);
export const stockOf = async (c: Client, id: string) => (await c.get(`/products/${id}`)).body.data.currentStock as number;
