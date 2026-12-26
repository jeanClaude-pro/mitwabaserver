import mongoose from 'mongoose';
import { createApp } from './app.js';
import { env } from './config/env.js';
import { connectDb } from './db/connect.js';
import { logger } from './lib/logger.js';
import { IntegrityReport, syncIndexes } from './models/index.js';
import { runReconciliation } from './modules/integrity/service.js';
import { isFirstAccount } from './modules/users/first-account.js';

const DAY = 86_400_000;
async function dailyCheck() {
  try {
    const last = await IntegrityReport.findOne().sort({ createdAt: -1 }).select('createdAt').lean();
    if (!last || Date.now() - last.createdAt.getTime() > DAY - 60_000) await runReconciliation('SCHEDULED');
  } catch (err) { logger.error({ err }, 'integrity check failed'); }
}

try {
  await connectDb();
  // A new database gets its collections and unique indexes before anyone can sign up. Later changes go through db:indexes.
  if (await isFirstAccount()) await syncIndexes();
} catch (err) {
  logger.fatal({ err }, 'cannot start: database unavailable');
  process.exit(1);
}
const server = createApp().listen(env.PORT, () => logger.info({ port: env.PORT }, 'MITWABA API ready'));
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
