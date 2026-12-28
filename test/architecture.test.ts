import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { registry } from '../src/lib/http.js';
import { openApiDocument } from '../src/lib/openapi.js';
import { client } from './helpers.js';

const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]));

describe('architecture', () => {
  it('only the inventory engine writes balances and movements', () => {
    const offenders = files('src').filter((f) => !f.replaceAll('\\', '/').endsWith('inventory/engine.ts')).filter((f) => /\$inc: \{ currentStock|\$set: \{ (currentStock|stockValueMinor|stockStatus)|Movement\.(create|insertMany|bulkWrite)|Operation\.(create|insertMany|updateOne)/.test(readFileSync(f, 'utf8')));
    expect(offenders).toEqual([]);
  });
  it('keeps real credentials out of the example file, which is public', () => {
    const example = readFileSync('.env.example', 'utf8');
    expect(/^MONGODB_URI=(.*)$/m.exec(example)?.[1]).toMatch(/^mongodb\+srv:\/\/USER:PASSWORD@/); expect(/^JWT_ACCESS_SECRET=(.*)$/m.exec(example)?.[1]).toBe('');
  });
  it('documents every route', () => {
    const paths = openApiDocument().paths;
    expect(registry.length).toBeGreaterThan(50);
    expect(Object.values(paths).reduce((n, p) => n + Object.keys(p).length, 0)).toBe(registry.length);
  });
  it('opens to stock managers only the routes that never return a stock figure', async () => {
    const open = registry.filter((r) => r.auth !== 'public' && r.auth.includes('STOCK_MANAGER')).map((r) => `${r.method} ${r.path}`).sort();
    expect(open).toEqual(['get /auth/me', 'get /products/options', 'get /products/options/lookup', 'get /settings', 'get /submissions', 'post /auth/activity', 'post /auth/change-password', 'post /submissions']);
    const manager = await client('STOCK_MANAGER');
    const id = 'a'.repeat(24);
    const closed = registry.filter((r) => r.auth !== 'public' && !r.auth.includes('STOCK_MANAGER'));
    expect(closed.length).toBeGreaterThan(40);
    for (const r of closed) {
      const path = r.path.replace(':productId', id).replace(':id', r.path.startsWith('/reports/:id') ? 'inventory' : id);
      expect((await manager.call(r.method as 'get', path)).status, `manager ${r.method} ${path}`).toBe(403);
    }
  });
  it('rejects anonymous callers on every protected route and forbids viewers where not listed', async () => {
    const viewer = await client('VIEWER');
    const id = 'a'.repeat(24);
    for (const r of registry.filter((x) => x.auth !== 'public')) {
      const path = r.path.replace(':productId', id).replace(':id', r.path.startsWith('/reports/:id') ? 'inventory' : id);
      const { default: st } = await import('supertest');
      const { app } = await import('./helpers.js');
      const anon = await st(app)[r.method as 'get'](`/api/v1${path}`);
      expect(anon.status, `anonymous ${r.method} ${path}`).toBe(401);
      if (!r.auth.includes('VIEWER')) expect((await viewer.call(r.method as 'get', path)).status, `viewer ${r.method} ${path}`).toBe(403);
    }
  });
});
