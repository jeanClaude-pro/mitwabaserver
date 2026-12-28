import { createInterface } from 'node:readline/promises';
import mongoose from 'mongoose';
import { z } from 'zod';
import { connectDb } from '../db/connect.js';
import { createIndexes, User } from '../models/index.js';
import { audit } from '../modules/audit/service.js';
import { hashPassword, passwordSchema } from '../modules/auth/passwords.js';

/** First account only. Values come from the prompt or SUPERADMIN_NAME / _EMAIL / _PASSWORD; nothing is hardcoded. */
await connectDb();
try {
  await createIndexes();
  if (await User.exists({ role: 'SUPERADMIN', active: true })) throw new Error('An active superadmin already exists. Create other accounts from the application.');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const ask = async (v: string | undefined, q: string) => v ?? (await rl.question(q));
  const name = await ask(process.env.SUPERADMIN_NAME, 'Name: ');
  const email = await ask(process.env.SUPERADMIN_EMAIL, 'Email: ');
  const password = await ask(process.env.SUPERADMIN_PASSWORD, 'Password (10+ characters, upper and lower case, a digit): ');
  rl.close();
  const v = z.object({ name: z.string().trim().min(1).max(100), email: z.email().toLowerCase(), password: passwordSchema }).safeParse({ name, email, password });
  if (!v.success) throw new Error(v.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
  const u = await User.create({ name: v.data.name, email: v.data.email, role: 'SUPERADMIN', passwordHash: await hashPassword(v.data.password) });
  await audit({ user: { id: u._id.toHexString(), name: u.name }, action: 'SUPERADMIN_BOOTSTRAPPED', resource: 'USER', resourceId: u._id.toHexString() });
  console.log(`Superadmin ${u.email} created.`);
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
} finally {
  await mongoose.disconnect();
}
