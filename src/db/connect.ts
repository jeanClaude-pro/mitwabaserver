import mongoose, { type ClientSession } from 'mongoose';
import { env } from '../config/env.js';

mongoose.set('strictQuery', 'throw');
mongoose.set('autoIndex', false);
mongoose.set('autoCreate', false);

export async function connectDb(): Promise<void> {
  await mongoose.connect(env.MONGODB_URI, {
    dbName: env.MONGODB_DB_NAME,
    maxPoolSize: env.MONGODB_MAX_POOL,
    serverSelectionTimeoutMS: 10_000,
  });
  await assertTransactions();
}

/** MITWABA never falls back to non-transactional stock writes: refuse to start on a standalone server. */
export async function assertTransactions(): Promise<void> {
  const hello = await mongoose.connection.db?.admin().command({ hello: 1 });
  if (!hello?.setName && hello?.msg !== 'isdbgrid')
    throw new Error('MongoDB must be a replica set (e.g. MongoDB Atlas): transactions are required for stock operations.');
}

/**
 * withTransaction retries TransientTransactionError (the whole callback) and UnknownTransactionCommitResult
 * (the commit only). Callbacks must therefore have no side effects outside the session.
 */
export async function inTransaction<T>(fn: (session: ClientSession) => Promise<T>): Promise<T> {
  const session = await mongoose.startSession();
  try {
    return await session.withTransaction(() => fn(session), {
      readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' }, readPreference: 'primary',
    });
  } finally {
    await session.endSession();
  }
}
