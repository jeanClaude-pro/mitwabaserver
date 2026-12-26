import mongoose from 'mongoose';
import { connectDb } from '../db/connect.js';
import { syncIndexes } from '../models/index.js';

await connectDb();
await syncIndexes();
console.log('Collections and indexes are up to date.');
await mongoose.disconnect();
