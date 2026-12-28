import mongoose from 'mongoose';
import { createApp } from './app.js';
import { env } from './config/env.js';
import { connectDb } from './db/connect.js';
import { logger } from './lib/logger.js';
import { createIndexes, IntegrityReport } from './models/index.js';
import { runReconciliation } from './modules/integrity/service.js';
import { isFirstAccount } from './modules/users/first-account.js';

const DAY = 86_400_000;
async function dailyCheck() {
  try {
    const last = await IntegrityReport.findOne().sort({ createdAt: -1 }).select('createdAt').lean();
    if (!last || Date.now() - last.createdAt.getTime() > DAY - 60_000) await runReconciliation('SCHEDULED');
  } catch (err) { logger.error({ err }, 'integrity check failed'); }
}

let fresh = false;
try {
  await connectDb();
  // A new database gets its collections and unique indexes before anyone can sign up.
  fresh = await isFirstAccount();
  if (fresh) await createIndexes();
} catch (err) {
  const error = (err ?? {}) as { name?: string; code?: string | number; syscall?: string; message?: string };
  const category = error.code === 18 || /authentication failed|bad auth/i.test(error.message ?? '')
    ? 'authentication failed'
    : error.syscall?.startsWith('query') || ['ENOTFOUND', 'EAI_AGAIN'].includes(String(error.code))
      ? 'MongoDB DNS lookup failed'
      : error.name === 'MongoParseError'
        ? 'invalid MongoDB URI or connection options'
        : error.message?.startsWith('MongoDB must be a replica set')
          ? 'MongoDB replica set required'
          : 'connection or database initialization failed (check cluster status, network and Atlas access list)';
  logger.fatal({ category }, 'cannot start: database unavailable');
  process.exit(1);
}
const server = createApp().listen(env.PORT, () => logger.info({ port: env.PORT }, 'MITWABA API ready'));
// A database already in use gets the collections and indexes added by a new version. Nothing is dropped here, and starting does not wait for it.
if (!fresh) createIndexes().catch((err: unknown) => logger.error({ err }, 'some indexes could not be created: run db:indexes'));
// A client that sends its request very slowly must not hold a connection open.
server.headersTimeout = 20_000; server.requestTimeout = 120_000;
const timers = [setTimeout(dailyCheck, 30_000), setInterval(dailyCheck, 3_600_000)];

let stopping = false;
function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  logger.info({ signal }, 'shutting down');
  timers.forEach((t) => clearTimeout(t));
  setTimeout(() => process.exit(1), 15_000).unref();
  server.close(() => { void mongoose.disconnect().finally(() => process.exit(0)); });
  server.closeIdleConnections();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
