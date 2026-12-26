import { MongoMemoryReplSet } from 'mongodb-memory-server';
import type { TestProject } from 'vitest/node';

declare module 'vitest' { export interface ProvidedContext { mongoUri: string } }

/**
 * A real single-node replica set, because transactions do not exist on a standalone server.
 * Set MONGOMS_SYSTEM_BINARY to use an installed mongod, or TEST_MONGODB_URI to use an existing replica set.
 */
export default async function setup(project: TestProject) {
  if (process.env.TEST_MONGODB_URI) { project.provide('mongoUri', process.env.TEST_MONGODB_URI); return; }
  const rs = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
  project.provide('mongoUri', rs.getUri());
  return async () => { await rs.stop(); };
}
