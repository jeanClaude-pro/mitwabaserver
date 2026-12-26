import type { PipelineStage } from 'mongoose';
import { logger } from '../../lib/logger.js';
import { oid } from '../../lib/util.js';
import { IntegrityReport, Movement, Product, type IIntegrityReport } from '../../models/index.js';
import { dispatchPush, raiseAlert, resolveAlert } from '../alerts/service.js';

type Mismatch = IIntegrityReport['balanceMismatches'][number];

/** Stored balance vs. sum of the ledger, for every product, in one database-side pass. */
export const balanceMismatchPipeline = (): PipelineStage[] => [
  { $project: { name: 1, sku: 1, stored: '$currentStock', ledger: { $literal: 0 } } },
  { $unionWith: { coll: Movement.collection.name, pipeline: [{ $group: { _id: '$product', ledger: { $sum: '$quantity' } } }, { $project: { stored: { $literal: 0 }, ledger: 1 } }] } },
  { $group: { _id: '$_id', name: { $max: '$name' }, sku: { $max: '$sku' }, stored: { $sum: '$stored' }, ledger: { $sum: '$ledger' } } },
  { $match: { $expr: { $ne: ['$stored', '$ledger'] } } },
  { $sort: { _id: 1 } }, { $limit: 500 },
  { $project: { _id: 0, product: '$_id', name: { $ifNull: ['$name', ''] }, sku: { $ifNull: ['$sku', ''] }, stored: 1, ledger: 1, difference: { $subtract: ['$stored', '$ledger'] } } },
];
/** Each movement must start where the previous one of the same product ended. */
export const chainBreakPipeline = (): PipelineStage[] => [
  { $setWindowFields: { partitionBy: '$product', sortBy: { seq: 1 }, output: { previous: { $shift: { output: '$stockAfter', by: -1, default: 0 } } } } },
  { $match: { $expr: { $or: [{ $ne: ['$previous', '$stockBefore'] }, { $ne: [{ $add: ['$stockBefore', '$quantity'] }, '$stockAfter'] }] } } },
  { $limit: 200 }, { $project: { _id: 0, product: 1, seq: 1, expected: '$previous', found: '$stockBefore' } },
];

export async function runReconciliation(trigger: 'SCHEDULED' | 'MANUAL', user?: { id: string }): Promise<IIntegrityReport> {
  // One snapshot, so operations confirmed during the check cannot look like inconsistencies.
  const session = await Product.startSession({ snapshot: true });
  let data;
  try {
    const balanceMismatches = await Product.aggregate<Mismatch>(balanceMismatchPipeline()).session(session);
    const chainBreaks = await Movement.aggregate<IIntegrityReport['chainBreaks'][number]>(chainBreakPipeline()).session(session);
    data = { balanceMismatches, chainBreaks, checkedProducts: await Product.estimatedDocumentCount(), checkedMovements: await Movement.estimatedDocumentCount() };
  } finally { await session.endSession(); }
  const healthy = !data.balanceMismatches.length && !data.chainBreaks.length;
  const report = await IntegrityReport.create({ ...data, healthy, trigger, user: user ? oid(user.id) : null });
  if (healthy) await resolveAlert('integrity');
  else {
    await raiseAlert({ type: 'INTEGRITY', dedupeKey: 'integrity', severity: 'critical', audience: ['SUPERADMIN'], resourceId: String(report._id), data: { mismatches: data.balanceMismatches.length, chainBreaks: data.chainBreaks.length } });
    logger.error({ mismatches: data.balanceMismatches.length, chainBreaks: data.chainBreaks.length }, 'inventory integrity problem');
    void dispatchPush();
  }
  return report.toObject();
}
