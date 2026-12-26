import type { ClientSession } from 'mongoose';
import { AuditLog } from '../../models/index.js';

export interface AuditEntry {
  user?: { id: string; name: string } | null; action: string; resource: string; resourceId?: string | null;
  before?: unknown; after?: unknown; outcome?: 'SUCCESS' | 'FAILURE'; requestId?: string; ip?: string;
}

/** Inside a transaction, pass the session so the audit record commits or rolls back with the change it describes. */
export async function audit(e: AuditEntry, session?: ClientSession): Promise<void> {
  await AuditLog.create([{
    user: e.user?.id ?? null, userName: e.user?.name ?? '', action: e.action, resource: e.resource, resourceId: e.resourceId ?? null,
    before: e.before ?? null, after: e.after ?? null, outcome: e.outcome ?? 'SUCCESS', requestId: e.requestId ?? '', ip: e.ip ?? '', createdAt: new Date(),
  }], session ? { session } : {});
}

/** Keeps only the fields that changed. */
export function diff<T extends object>(before: T, after: T, fields: readonly (keyof T)[]) {
  const b: Partial<T> = {};
  const a: Partial<T> = {};
  for (const f of fields) if (JSON.stringify(before[f] ?? null) !== JSON.stringify(after[f] ?? null)) { b[f] = before[f]; a[f] = after[f]; }
  return { before: b, after: a, changed: Object.keys(a).length > 0 };
}
