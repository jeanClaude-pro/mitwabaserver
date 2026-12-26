import type { ClientSession } from 'mongoose';
import { User } from '../../models/index.js';

/** True only while no account has ever been opened. Requests still waiting for approval do not count. */
export const isFirstAccount = async (session?: ClientSession): Promise<boolean> => !(await User.exists({ pending: { $ne: true } }).session(session ?? null));
