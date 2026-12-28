import { randomBytes } from 'node:crypto';
import mongoose from 'mongoose';
import { afterAll, beforeAll, inject } from 'vitest';

process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = inject('mongoUri');
process.env.JWT_ACCESS_SECRET = randomBytes(32).toString('hex');
process.env.CORS_ORIGINS = 'http://localhost:5173';
const testDatabase = `t_${randomBytes(6).toString('hex')}`;

beforeAll(async () => {
  const { assertTransactions } = await import('../src/db/connect.js');
  const { syncIndexes } = await import('../src/models/index.js');
  await mongoose.connect(inject('mongoUri'), { dbName: testDatabase });
  await assertTransactions();
  if (mongoose.connection.name !== testDatabase) throw new Error('Refusing to initialize a non-test database');
  await syncIndexes();
});
afterAll(async () => {
  try {
    if (mongoose.connection.readyState === 1) {
      if (mongoose.connection.name !== testDatabase) throw new Error('Refusing to drop a non-test database');
      await mongoose.connection.dropDatabase();
    }
  } finally {
    await mongoose.disconnect();
  }
});
