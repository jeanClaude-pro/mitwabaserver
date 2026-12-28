import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import console from 'node:console';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import process from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';
import { setTimeout as delay } from 'node:timers/promises';
import { MongoMemoryReplSet } from 'mongodb-memory-server';

const lease = createServer().listen(0, '127.0.0.1');
await once(lease, 'listening');
const { port } = lease.address();
await new Promise((resolve, reject) => lease.close((error) => error ? reject(error) : resolve()));

const replica = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
const commit = 'a'.repeat(40);
const child = spawn(process.execPath, ['dist/server.js'], {
  env: {
    ...process.env,
    NODE_ENV: 'production',
    PORT: String(port),
    MONGODB_URI: replica.getUri('t_startup'),
    MONGODB_DB_NAME: 't_startup',
    JWT_ACCESS_SECRET: randomBytes(48).toString('hex'),
    CORS_ORIGINS: 'https://test.mitwaba.invalid',
    COOKIE_SECURE: 'true',
    VAPID_PUBLIC_KEY: '',
    VAPID_PRIVATE_KEY: '',
    LOG_LEVEL: 'info',
    RENDER_GIT_COMMIT: commit,
  },
  stdio: 'inherit',
});
const exited = once(child, 'exit');
const base = `http://127.0.0.1:${port}`;
const get = (path) => globalThis.fetch(base + path, { signal: globalThis.AbortSignal.timeout(1500) });
try {
  let readiness;
  for (let attempt = 0; attempt < 40; attempt++) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error('The compiled server exited during startup');
    readiness = await get('/health/ready').catch(() => null);
    if (readiness?.ok) break;
    await readiness?.body?.cancel();
    await delay(250);
  }
  assert.ok(readiness?.ok, 'The compiled server did not become ready');
  assert.deepEqual(await readiness.json(), { status: 'ready', commit });
  const live = await get('/health/live');
  assert.equal(live.status, 200);
  assert.deepEqual(await live.json(), { status: 'ok' });
  const settings = await get('/api/v1/settings/public');
  assert.equal(settings.status, 200);
  assert.equal((await settings.json()).success, true);
  console.log('Compiled startup, MongoDB readiness and the public API passed');
} finally {
  child.kill('SIGTERM');
  try {
    await onceWithDeadline();
  } finally {
    await replica.stop();
  }
}

async function onceWithDeadline() {
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
  try {
    await exited;
  } finally {
    clearTimeout(timer);
  }
}
