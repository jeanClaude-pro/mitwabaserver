import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import supertest from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { registry } from '../src/lib/http.js';
import { rateLimits } from '../src/lib/rate-limit.js';
import { Session } from '../src/models/index.js';
import { app, client, login, makeUser } from './helpers.js';

const code = (r: { body: { error?: { code: string } } }) => r.body.error?.code;
const cookieOf = (r: { headers: Record<string, unknown> }) => String((r.headers['set-cookie'] as string[])[0]).split(';')[0] ?? '';
const refresh = (cookie: string) => supertest(app).post('/api/v1/auth/refresh').set('X-Mitwaba-Client', 'web').set('Cookie', cookie);
const me = (token: string) => supertest(app).get('/api/v1/auth/me').set('Authorization', `Bearer ${token}`);
const quietFor = (user: string, minutes: number) => Session.updateMany({ user }, { $set: { lastActivityAt: new Date(Date.now() - minutes * 60_000) } });

describe('one session per account', () => {
  it('closes the previous device when the account signs in elsewhere, and says why', async () => {
    const u = await makeUser('VIEWER'); const first = await login(u.email); const second = await login(u.email);
    expect(code(await me(first.body.data.accessToken))).toBe('SESSION_REPLACED'); expect(code(await refresh(cookieOf(first)))).toBe('SESSION_REPLACED');
    expect((await me(second.body.data.accessToken)).status).toBe(200); expect((await refresh(cookieOf(second))).status).toBe(200);
  });
  it('leaves exactly one session open after simultaneous sign-ins', async () => {
    const u = await makeUser('VIEWER'); const all = await Promise.all(Array.from({ length: 5 }, () => login(u.email)));
    expect(all.every((r) => r.status === 200)).toBe(true); expect(await Session.countDocuments({ user: u.id, revokedAt: null })).toBe(1);
  });
  it('does not touch the open session when a sign-in fails', async () => {
    const c = await client('VIEWER'); await login(c.email, 'Mauvais-Mot-1'); expect((await c.get('/auth/me')).status).toBe(200);
  });
});

describe('five minutes without activity', () => {
  it('refuses both requests and refreshes, and cannot be revived', async () => {
    const u = await makeUser('VIEWER'); const r = await login(u.email); const token = r.body.data.accessToken as string; await quietFor(u.id, 5);
    expect(code(await me(token))).toBe('SESSION_IDLE');
    expect(code(await supertest(app).post('/api/v1/auth/activity').set('Authorization', `Bearer ${token}`))).toBe('SESSION_IDLE');
    expect(code(await refresh(cookieOf(r)))).toBe('SESSION_IDLE');
  });
  it('counts reported activity, never background requests or refreshes', async () => {
    const u = await makeUser('VIEWER'); const r = await login(u.email); const token = r.body.data.accessToken as string; await quietFor(u.id, 4);
    const last = async () => (await Session.findOne({ user: u.id, revokedAt: null }).lean())?.lastActivityAt?.getTime() ?? 0; const before = await last();
    expect((await me(token)).status).toBe(200); expect((await refresh(cookieOf(r))).status).toBe(200); expect(await last()).toBe(before);
    expect((await supertest(app).post('/api/v1/auth/activity').set('Authorization', `Bearer ${token}`)).status).toBe(200); expect(await last()).toBeGreaterThan(Date.now() - 10_000);
  });
  it('closes sessions opened before this rule existed', async () => {
    const c = await client('VIEWER'); await Session.updateMany({ user: c.id }, { $unset: { lastActivityAt: 1 } }); expect(code(await c.get('/auth/me'))).toBe('SESSION_IDLE');
  });
});

describe('uploads and API map', () => {
  it('checks the caller before reading a file', async () => {
    const big = Buffer.alloc(4_000_000); const viewer = await client('VIEWER'); const admin = await client('SUPERADMIN');
    // A server that stays open, like the real one: the answer must reach the sender although the file was not read.
    const server = app.listen(0); await once(server, 'listening'); const { port } = server.address() as AddressInfo;
    const send = async (token?: string) => (await fetch(`http://127.0.0.1:${port}/api/v1/products/import/preview`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', ...(token && { Authorization: `Bearer ${token}` }) }, body: big })).status;
    try { expect(await send()).toBe(401); expect(await send(viewer.token)).toBe(403); expect(await send(admin.token)).toBe(413); } finally { server.closeAllConnections(); server.close(); }
  });
  it('shows the API description to superadmins only', async () => {
    expect((await supertest(app).get('/api/v1/openapi.json')).status).toBe(401); expect((await (await client('VIEWER')).get('/openapi.json')).status).toBe(403); expect((await (await client('SUPERADMIN')).get('/openapi.json')).status).toBe(200);
  });
});

describe('rate limits', () => {
  afterEach(() => { rateLimits.enforced = false; });
  const path = (p: string) => p.replace(':productId', 'a'.repeat(24)).replace(':id', p.startsWith('/reports/:id') ? 'inventory' : 'a'.repeat(24));
  it('gives every registered endpoint its own limit', async () => {
    rateLimits.enforced = true;
    for (const r of registry) {
      const res = await supertest(app)[r.method as 'get'](`/api/v1${path(r.path)}`).set('X-Mitwaba-Client', 'web');
      expect(String(res.headers['ratelimit-policy']), `${r.method} ${r.path}`).toContain(`q=${r.limit.max}; w=${r.limit.minutes * 60}`);
    }
  });
  it('answers 429 with the waiting time, per person', async () => {
    const a = await client('SUPERADMIN'); const b = await client('SUPERADMIN'); rateLimits.enforced = true;
    for (let i = 0; i < 10; i++) expect((await a.get('/products/import/template')).status).toBe(200);
    const stopped = await a.get('/products/import/template');
    expect(stopped.status).toBe(429); expect(code(stopped)).toBe('RATE_LIMITED'); expect(Number(stopped.headers['retry-after'])).toBeGreaterThan(0); expect(stopped.body.error.details.retryAfter).toBeGreaterThan(0);
    expect((await a.get('/products')).status).toBe(200); expect((await b.get('/products/import/template')).status).toBe(200);
  });
  it('covers the addresses outside the route registry', async () => {
    rateLimits.enforced = true;
    for (const p of ['/health', '/health/ready', '/api/v1/openapi.json', `/api/v1/images/${'x'.repeat(32)}`, '/api/v1/nowhere']) expect((await supertest(app).get(p)).headers['ratelimit-policy'], p).toBeTruthy();
  });
});
