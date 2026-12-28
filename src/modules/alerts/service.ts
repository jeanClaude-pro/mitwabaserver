import type { ClientSession } from 'mongoose';
import * as webpush from 'web-push';
import { env } from '../../config/env.js';
import { logger } from '../../lib/logger.js';
import { Alert, PushSubscription, type IAlert, type IProduct } from '../../models/index.js';
import { READERS, type AlertType, type Role } from '../../models/constants.js';
import { getSettings } from '../settings/service.js';

interface RaiseInput { type: AlertType; dedupeKey: string; severity: IAlert['severity']; audience: Role[]; product?: IProduct['_id'] | null; resourceId?: string | null; data: Record<string, unknown> }

/** One ACTIVE alert per dedupeKey: repeats update it; it becomes unread again only when its severity changes. */
export async function raiseAlert(a: RaiseInput, session?: ClientSession): Promise<void> {
  const o = session ? { session } : {};
  const now = new Date();
  const existing = await Alert.findOne({ dedupeKey: a.dedupeKey, status: 'ACTIVE' }, null, o).lean();
  if (existing) {
    const escalated = existing.severity !== a.severity;
    await Alert.updateOne({ _id: existing._id }, { $set: { type: a.type, severity: a.severity, audience: a.audience, data: a.data, lastTriggeredAt: now, ...(escalated ? { readBy: [], pushedAt: null } : {}) }, $inc: { occurrences: 1 } }, o);
    return;
  }
  await Alert.create([{ ...a, product: a.product ?? null, resourceId: a.resourceId ?? null, lastTriggeredAt: now }], o);
}

export async function resolveAlert(dedupeKey: string, session?: ClientSession): Promise<void> {
  const { notifications } = await getSettings();
  const now = new Date();
  await Alert.updateOne({ dedupeKey, status: 'ACTIVE' }, { $set: { status: 'RESOLVED', resolvedAt: now, expiresAt: new Date(now.getTime() + notifications.retentionDays * 86_400_000) } }, session ? { session } : {});
}

/** Brings the single stock alert of a product in line with its stock status. */
export async function syncStockAlert(p: Pick<IProduct, '_id' | 'name' | 'sku' | 'currentStock' | 'minStock' | 'stockStatus' | 'status' | 'baseUnit'>, session?: ClientSession): Promise<void> {
  const { notifications } = await getSettings();
  const key = `stock:${p._id.toHexString()}`;
  const wanted = p.status === 'ACTIVE' && ((p.stockStatus === 'LOW' && notifications.lowStock) || (p.stockStatus === 'OUT' && notifications.outOfStock));
  if (!wanted) return resolveAlert(key, session);
  await raiseAlert({
    type: p.stockStatus === 'OUT' ? 'OUT_OF_STOCK' : 'LOW_STOCK', severity: p.stockStatus === 'OUT' ? 'critical' : 'warning', dedupeKey: key, audience: [...READERS], product: p._id,
    data: { productName: p.name, sku: p.sku, stock: p.currentStock, minStock: p.minStock, baseUnit: p.baseUnit },
  }, session);
}

export const pushEnabled = !!(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY && env.VAPID_SUBJECT);
if (pushEnabled) webpush.setVapidDetails(env.VAPID_SUBJECT ?? '', env.VAPID_PUBLIC_KEY ?? '', env.VAPID_PRIVATE_KEY ?? '');

/** Runs after commit; delivery problems never affect stock operations. */
export async function dispatchPush(): Promise<void> {
  if (!pushEnabled) return;
  try {
    if (!(await getSettings()).notifications.push) return;
    for (let i = 0; i < 20; i++) {
      const alert = await Alert.findOneAndUpdate({ status: 'ACTIVE', pushedAt: null }, { $set: { pushedAt: new Date() } }, { returnDocument: 'after' }).lean();
      if (!alert) return;
      // Alerts raised before stock managers lost access to stock figures may still name that role.
      const subs = await PushSubscription.find({ role: { $in: alert.audience.filter((r) => (READERS as readonly Role[]).includes(r)) } }).limit(500).lean();
      await Promise.allSettled(subs.map((s) => webpush.sendNotification({ endpoint: s.endpoint, keys: s.keys }, JSON.stringify({ type: alert.type, data: alert.data }), { TTL: 86_400 }).catch(async (e: unknown) => {
        const status = typeof e === 'object' && e && 'statusCode' in e ? e.statusCode : 0;
        if (status === 404 || status === 410) await PushSubscription.deleteOne({ _id: s._id });
      })));
    }
  } catch (err) {
    logger.warn({ err }, 'push dispatch failed');
  }
}
