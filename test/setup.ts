import { randomBytes } from 'node:crypto';
import mongoose from 'mongoose';
import { afterAll, beforeAll, inject } from 'vitest';

process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = inject('mongoUri');
process.env.JWT_ACCESS_SECRET = randomBytes(32).toString('hex');
process.env.CORS_ORIGINS = 'http://localhost:5173';

beforeAll(async () => {
  const { assertTransactions } = await import('../src/db/connect.js');
  const { syncIndexes } = await import('../src/models/index.js');
  await mongoose.connect(inject('mongoUri'), { dbName: `t_${randomBytes(6).toString('hex')}` });
  await assertTransactions();
  await syncIndexes();
});
afterAll(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
