import { Schema, model, type Types } from 'mongoose';
import type { Currency } from '../lib/money.js';
import type { AlertType, BaseUnit, MovementType, PackageType, Role, StockStatus, StocktakingStatus } from './constants.js';
import * as C from './constants.js';

type Id = Types.ObjectId;
const ref = (name: string, required = false) => ({ type: Schema.Types.ObjectId, ref: name, required, ...(required ? {} : { default: null }) });
const int = (extra: object = {}) => ({ type: Number, validate: { validator: (v: number | null) => v === null || Number.isSafeInteger(v), message: '{PATH} must be an integer' }, ...extra });
const opts = { timestamps: true, versionKey: false } as const;
const appendOnly = { timestamps: { createdAt: false, updatedAt: false }, versionKey: false } as const;

// ---------- Users & sessions
export interface IUser {
  _id: Id; name: string; email: string; passwordHash: string; role: Role | null; active: boolean; mustChangePassword: boolean;
  /** Signed up but not reviewed yet: the account has no role until a superadmin gives one, and cannot sign in. */
  pending: boolean;
  failedLogins: number; lockUntil: Date | null; lastLoginAt: Date | null; createdAt: Date; updatedAt: Date;
}
const userSchema = new Schema<IUser>({
  name: { type: String, required: true, trim: true }, email: { type: String, required: true, lowercase: true, trim: true },
  passwordHash: { type: String, required: true, select: false }, role: { type: String, enum: [...C.ROLES, null], default: null, required: function (this: { pending?: boolean }) { return !this.pending; } },
  active: { type: Boolean, default: true }, mustChangePassword: { type: Boolean, default: false }, pending: { type: Boolean, default: false },
  failedLogins: { type: Number, default: 0 }, lockUntil: { type: Date, default: null }, lastLoginAt: { type: Date, default: null },
}, opts);
userSchema.index({ email: 1 }, { unique: true });
export const User = model<IUser>('User', userSchema);

export interface ISession {
  _id: Id; user: Id; tokenHash: string; previousHash: string | null; rotatedAt: Date; userAgent: string; ip: string;
  /** Last action by the person, not by the app's background requests. */
  lastActivityAt: Date | null;
  revokedAt: Date | null; revokedReason: string | null; expiresAt: Date; createdAt: Date;
}
const sessionSchema = new Schema<ISession>({
  user: ref('User', true), tokenHash: { type: String, required: true }, previousHash: { type: String, default: null },
  lastActivityAt: { type: Date, default: null },
  rotatedAt: { type: Date, required: true }, userAgent: { type: String, default: '' }, ip: { type: String, default: '' },
  revokedAt: { type: Date, default: null }, revokedReason: { type: String, default: null }, expiresAt: { type: Date, required: true },
}, opts);
sessionSchema.index({ user: 1, revokedAt: 1 });
sessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const Session = model<ISession>('Session', sessionSchema);

// ---------- Catalogue
export interface ICategory { _id: Id; name: string; nameKey: string; description: string; active: boolean; createdAt: Date; updatedAt: Date }
const categorySchema = new Schema<ICategory>({
  name: { type: String, required: true, trim: true }, nameKey: { type: String, required: true }, description: { type: String, default: '' }, active: { type: Boolean, default: true },
}, opts);
categorySchema.index({ nameKey: 1 }, { unique: true });
export const Category = model<ICategory>('Category', categorySchema);

export interface ISupplier { _id: Id; name: string; nameKey: string; phone: string; email: string; address: string; active: boolean; createdAt: Date; updatedAt: Date }
const supplierSchema = new Schema<ISupplier>({
  name: { type: String, required: true, trim: true }, nameKey: { type: String, required: true }, phone: { type: String, default: '' },
  email: { type: String, default: '' }, address: { type: String, default: '' }, active: { type: Boolean, default: true },
}, opts);
supplierSchema.index({ nameKey: 1 }, { unique: true });
export const Supplier = model<ISupplier>('Supplier', supplierSchema);

export interface IProduct {
  _id: Id; sku: string; barcode?: string | undefined; name: string; searchText: string; description: string; category: Id; supplier: Id | null; imageKey: string | null;
  baseUnit: BaseUnit; packageType: PackageType | null; unitsPerPackage: number; minStock: number;
  currency: Currency | null; costMinor: number | null; packageCostMinor: number | null; priceMinor: number | null; packagePriceMinor: number | null;
  /** Written only by modules/inventory/engine.ts */
  currentStock: number; stockVersion: number; stockValueMinor: number | null; stockStatus: StockStatus; initialStock: number; lastMovementAt: Date | null;
  status: 'ACTIVE' | 'ARCHIVED'; createdBy: Id; updatedBy: Id; createdAt: Date; updatedAt: Date;
}
const productSchema = new Schema<IProduct>({
  sku: { type: String, required: true, uppercase: true, trim: true }, barcode: { type: String, trim: true },
  name: { type: String, required: true, trim: true }, searchText: { type: String, required: true }, description: { type: String, default: '' },
  category: ref('Category', true), supplier: ref('Supplier'), imageKey: { type: String, default: null },
  baseUnit: { type: String, enum: C.BASE_UNITS, required: true }, packageType: { type: String, enum: [...C.PACKAGE_TYPES, null], default: null },
  unitsPerPackage: int({ required: true, min: 1, default: 1 }), minStock: int({ required: true, min: 0, default: 0 }),
  currency: { type: String, enum: ['CDF', 'USD', null], default: null },
  costMinor: int({ default: null, min: 0 }), packageCostMinor: int({ default: null, min: 0 }), priceMinor: int({ default: null, min: 0 }), packagePriceMinor: int({ default: null, min: 0 }),
  currentStock: int({ default: 0, min: 0 }), stockVersion: int({ default: 0 }), stockValueMinor: int({ default: null, min: 0 }),
  stockStatus: { type: String, enum: C.STOCK_STATUS, default: 'OUT' }, initialStock: int({ default: 0, min: 0 }), lastMovementAt: { type: Date, default: null },
  status: { type: String, enum: ['ACTIVE', 'ARCHIVED'], default: 'ACTIVE' }, createdBy: ref('User', true), updatedBy: ref('User', true),
}, opts);
productSchema.index({ sku: 1 }, { unique: true });
productSchema.index({ barcode: 1 }, { unique: true, partialFilterExpression: { barcode: { $type: 'string' } } });
productSchema.index({ status: 1, searchText: 1 });
productSchema.index({ status: 1, category: 1, stockStatus: 1 });
productSchema.index({ status: 1, stockStatus: 1, currentStock: 1 });
productSchema.index({ status: 1, supplier: 1 });
export const Product = model<IProduct>('Product', productSchema);

export interface IImage { _id: Id; key: string; contentType: string; data: Buffer; size: number; createdAt: Date }
const imageSchema = new Schema<IImage>({ key: { type: String, required: true }, contentType: { type: String, required: true }, data: { type: Buffer, required: true }, size: { type: Number, required: true } }, opts);
imageSchema.index({ key: 1 }, { unique: true });
export const Image = model<IImage>('Image', imageSchema);

// ---------- Ledger
export interface IEntered { packages: number; pieces: number; packageType: PackageType | null; unitsPerPackage: number }
export interface IOperation {
  _id: Id; reference: string; type: MovementType; lineCount: number; reason: string; externalReference: string; user: Id; userName: string;
  idempotencyKey: string | null; reversalOf: Id | null; reversedBy: Id | null; stocktaking?: Id | undefined; correction?: Id | undefined; submission?: Id | undefined; createdAt: Date;
}
const operationSchema = new Schema<IOperation>({
  reference: { type: String, required: true }, type: { type: String, enum: C.MOVEMENT_TYPES, required: true }, lineCount: { type: Number, required: true },
  reason: { type: String, default: '' }, externalReference: { type: String, default: '' }, user: ref('User', true), userName: { type: String, required: true },
  idempotencyKey: { type: String, default: null }, reversalOf: ref('Operation'), reversedBy: ref('Operation'),
  stocktaking: { type: Schema.Types.ObjectId, ref: 'Stocktaking' }, correction: { type: Schema.Types.ObjectId, ref: 'Correction' }, submission: { type: Schema.Types.ObjectId, ref: 'Submission' }, createdAt: { type: Date, required: true },
}, appendOnly);
operationSchema.index({ reference: 1 }, { unique: true });
operationSchema.index({ createdAt: -1, _id: -1 });
operationSchema.index({ reversalOf: 1 }, { unique: true, partialFilterExpression: { reversalOf: { $type: 'objectId' } } });
operationSchema.index({ stocktaking: 1 }, { unique: true, partialFilterExpression: { stocktaking: { $type: 'objectId' } } });
operationSchema.index({ correction: 1 }, { unique: true, partialFilterExpression: { correction: { $type: 'objectId' } } });
operationSchema.index({ submission: 1 }, { unique: true, partialFilterExpression: { submission: { $type: 'objectId' } } });
export const Operation = model<IOperation>('Operation', operationSchema);

export interface IMovement {
  _id: Id; operation: Id; reference: string; product: Id; productName: string; sku: string; category: Id; supplier: Id | null;
  type: MovementType;
  /** For a REVERSAL, the type of the movement it cancels; otherwise equal to type. Analytics group on this field. */
  effectiveType: MovementType;
  /** Position in this product's ledger, starting at 1. */
  seq: number; quantity: number; stockBefore: number; stockAfter: number; baseUnit: BaseUnit; entered: IEntered;
  reason: string; externalReference: string; user: Id; userName: string; idempotencyKey: string | null; reversalOf?: Id | undefined;
  currency: Currency | null;
  /** Signed inventory value entering (+) or leaving (-) stock; null when the product has no known cost. */
  costValueMinor: number | null; valueAfterMinor: number | null;
  /** Signed recorded sales value: positive on sale, negative on customer return. */
  revenueMinor: number | null; createdAt: Date;
}
const movementSchema = new Schema<IMovement>({
  operation: ref('Operation', true), reference: { type: String, required: true }, product: ref('Product', true), productName: { type: String, required: true }, sku: { type: String, required: true },
  category: ref('Category', true), supplier: ref('Supplier'), type: { type: String, enum: C.MOVEMENT_TYPES, required: true }, effectiveType: { type: String, enum: C.MOVEMENT_TYPES, required: true },
  seq: int({ required: true, min: 1 }), quantity: int({ required: true }), stockBefore: int({ required: true, min: 0 }), stockAfter: int({ required: true, min: 0 }), baseUnit: { type: String, enum: C.BASE_UNITS, required: true },
  entered: { type: new Schema<IEntered>({ packages: Number, pieces: Number, packageType: { type: String, default: null }, unitsPerPackage: Number }, { _id: false }), required: true },
  reason: { type: String, default: '' }, externalReference: { type: String, default: '' }, user: ref('User', true), userName: { type: String, required: true },
  idempotencyKey: { type: String, default: null }, reversalOf: { type: Schema.Types.ObjectId, ref: 'Movement' },
  currency: { type: String, enum: ['CDF', 'USD', null], default: null }, costValueMinor: int({ default: null }), valueAfterMinor: int({ default: null }), revenueMinor: int({ default: null }),
  createdAt: { type: Date, required: true },
}, appendOnly);
movementSchema.index({ product: 1, seq: 1 }, { unique: true });
movementSchema.index({ product: 1, createdAt: 1, quantity: 1 });
movementSchema.index({ createdAt: -1, _id: -1 });
movementSchema.index({ effectiveType: 1, createdAt: -1 });
// Covers the period totals and trends of the dashboard, which would otherwise read every movement of the range.
movementSchema.index({ createdAt: 1, baseUnit: 1, effectiveType: 1, quantity: 1 });
movementSchema.index({ user: 1, createdAt: -1 });
movementSchema.index({ operation: 1 });
movementSchema.index({ reversalOf: 1 }, { unique: true, partialFilterExpression: { reversalOf: { $type: 'objectId' } } });
const immutable = () => { throw new Error('The stock movement ledger is append-only'); };
movementSchema.pre(['updateOne', 'updateMany', 'findOneAndUpdate', 'findOneAndReplace', 'replaceOne', 'deleteOne', 'deleteMany', 'findOneAndDelete'], immutable);
export const Movement = model<IMovement>('Movement', movementSchema);

export interface ICorrection {
  _id: Id; kind: 'ADJUSTMENT' | 'REVERSAL'; product: Id | null; productName: string; quantity: number; entered: IEntered | null; operation: Id | null; operationReference: string;
  reason: string; status: 'PENDING' | 'APPROVED' | 'REJECTED'; requestedBy: Id; requestedByName: string; decidedBy: Id | null; decidedByName: string; decidedAt: Date | null; decisionNote: string; resultOperation: Id | null; createdAt: Date;
}
const correctionSchema = new Schema<ICorrection>({
  kind: { type: String, enum: ['ADJUSTMENT', 'REVERSAL'], required: true }, product: ref('Product'), productName: { type: String, default: '' }, quantity: int({ default: 0 }),
  entered: { type: new Schema<IEntered>({ packages: Number, pieces: Number, packageType: { type: String, default: null }, unitsPerPackage: Number }, { _id: false }), default: null },
  operation: ref('Operation'), operationReference: { type: String, default: '' }, reason: { type: String, required: true }, status: { type: String, enum: ['PENDING', 'APPROVED', 'REJECTED'], default: 'PENDING' },
  requestedBy: ref('User', true), requestedByName: { type: String, required: true }, decidedBy: ref('User'), decidedByName: { type: String, default: '' }, decidedAt: { type: Date, default: null }, decisionNote: { type: String, default: '' }, resultOperation: ref('Operation'),
}, opts);
correctionSchema.index({ status: 1, createdAt: -1 });
export const Correction = model<ICorrection>('Correction', correctionSchema);

/** An operation reported by a stock manager. It changes nothing until a superadmin confirms it. */
export interface ISubmissionLine { product: Id; productName: string; sku: string; baseUnit: BaseUnit; quantity: number; entered: IEntered }
export interface ISubmission {
  _id: Id; reference: string; type: MovementType; lines: ISubmissionLine[]; reason: string; externalReference: string; status: 'PENDING' | 'APPROVED' | 'REJECTED';
  submittedBy: Id; submittedByName: string; decidedBy: Id | null; decidedByName: string; decidedAt: Date | null; decisionNote: string; resultOperation: Id | null; resultReference: string; createdAt: Date;
}
const submissionSchema = new Schema<ISubmission>({
  reference: { type: String, required: true }, type: { type: String, enum: C.DIRECT_OPERATIONS, required: true }, reason: { type: String, default: '' }, externalReference: { type: String, default: '' }, status: { type: String, enum: ['PENDING', 'APPROVED', 'REJECTED'], default: 'PENDING' },
  lines: { type: [new Schema<ISubmissionLine>({
    product: ref('Product', true), productName: { type: String, required: true }, sku: { type: String, required: true }, baseUnit: { type: String, enum: C.BASE_UNITS, required: true }, quantity: int({ required: true, min: 1 }),
    entered: { type: new Schema<IEntered>({ packages: Number, pieces: Number, packageType: { type: String, default: null }, unitsPerPackage: Number }, { _id: false }), required: true },
  }, { _id: false })], required: true },
  submittedBy: ref('User', true), submittedByName: { type: String, required: true }, decidedBy: ref('User'), decidedByName: { type: String, default: '' }, decidedAt: { type: Date, default: null }, decisionNote: { type: String, default: '' }, resultOperation: ref('Operation'), resultReference: { type: String, default: '' },
}, opts);
submissionSchema.index({ reference: 1 }, { unique: true });
submissionSchema.index({ status: 1, createdAt: -1 });
submissionSchema.index({ submittedBy: 1, createdAt: -1 });
export const Submission = model<ISubmission>('Submission', submissionSchema);

// ---------- Stocktaking
export interface IStocktaking {
  _id: Id; reference: string; title: string; status: StocktakingStatus; scope: 'ALL' | 'CATEGORY'; category: Id | null; categoryName: string; itemCount: number;
  createdBy: Id; createdByName: string; submittedBy: Id | null; submittedAt: Date | null; decidedBy: Id | null; decidedByName: string; decidedAt: Date | null; decisionNote: string; operation: Id | null; createdAt: Date; updatedAt: Date;
}
const stocktakingSchema = new Schema<IStocktaking>({
  reference: { type: String, required: true }, title: { type: String, required: true }, status: { type: String, enum: C.STOCKTAKING_STATUS, default: 'DRAFT' }, scope: { type: String, enum: ['ALL', 'CATEGORY'], required: true },
  category: ref('Category'), categoryName: { type: String, default: '' }, itemCount: { type: Number, default: 0 }, createdBy: ref('User', true), createdByName: { type: String, required: true },
  submittedBy: ref('User'), submittedAt: { type: Date, default: null }, decidedBy: ref('User'), decidedByName: { type: String, default: '' }, decidedAt: { type: Date, default: null }, decisionNote: { type: String, default: '' }, operation: ref('Operation'),
}, opts);
stocktakingSchema.index({ reference: 1 }, { unique: true });
stocktakingSchema.index({ status: 1, createdAt: -1 });
export const Stocktaking = model<IStocktaking>('Stocktaking', stocktakingSchema);

export interface IStocktakingItem {
  _id: Id; session: Id; product: Id; productName: string; sku: string; baseUnit: BaseUnit; packageType: PackageType | null; unitsPerPackage: number;
  expected: number | null; counted: number | null; difference: number | null; stockVersion: number | null; entered: IEntered | null;
  currency: Currency | null; differenceValueMinor: number | null; note: string; countedBy: Id | null; countedByName: string; countedAt: Date | null;
}
const stocktakingItemSchema = new Schema<IStocktakingItem>({
  session: ref('Stocktaking', true), product: ref('Product', true), productName: { type: String, required: true }, sku: { type: String, required: true }, baseUnit: { type: String, required: true }, packageType: { type: String, default: null }, unitsPerPackage: { type: Number, required: true },
  expected: int({ default: null }), counted: int({ default: null, min: 0 }), difference: int({ default: null }), stockVersion: int({ default: null }),
  entered: { type: new Schema<IEntered>({ packages: Number, pieces: Number, packageType: { type: String, default: null }, unitsPerPackage: Number }, { _id: false }), default: null },
  currency: { type: String, default: null }, differenceValueMinor: int({ default: null }), note: { type: String, default: '' }, countedBy: ref('User'), countedByName: { type: String, default: '' }, countedAt: { type: Date, default: null },
}, opts);
stocktakingItemSchema.index({ session: 1, product: 1 }, { unique: true });
stocktakingItemSchema.index({ session: 1, productName: 1 });
export const StocktakingItem = model<IStocktakingItem>('StocktakingItem', stocktakingItemSchema);

// ---------- Alerts, audit, settings, technical collections
export interface IAlert {
  _id: Id; type: AlertType; dedupeKey: string; status: 'ACTIVE' | 'RESOLVED'; severity: 'warning' | 'critical' | 'info'; audience: Role[]; product: Id | null; resourceId: string | null;
  data: Record<string, unknown>; occurrences: number; readBy: Id[]; lastTriggeredAt: Date; resolvedAt: Date | null; pushedAt: Date | null; expiresAt?: Date | undefined; createdAt: Date;
}
const alertSchema = new Schema<IAlert>({
  type: { type: String, enum: C.ALERT_TYPES, required: true }, dedupeKey: { type: String, required: true }, status: { type: String, enum: ['ACTIVE', 'RESOLVED'], default: 'ACTIVE' }, severity: { type: String, required: true },
  audience: [{ type: String, enum: C.ROLES }], product: ref('Product'), resourceId: { type: String, default: null }, data: { type: Schema.Types.Mixed, default: {} }, occurrences: { type: Number, default: 1 },
  readBy: [{ type: Schema.Types.ObjectId, ref: 'User' }], lastTriggeredAt: { type: Date, required: true }, resolvedAt: { type: Date, default: null }, pushedAt: { type: Date, default: null }, expiresAt: { type: Date },
}, { ...opts, minimize: false });
alertSchema.index({ dedupeKey: 1 }, { unique: true, partialFilterExpression: { status: 'ACTIVE' } });
alertSchema.index({ audience: 1, status: 1, lastTriggeredAt: -1 });
alertSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const Alert = model<IAlert>('Alert', alertSchema);

export interface IAudit {
  _id: Id; user: Id | null; userName: string; action: string; resource: string; resourceId: string | null; before: unknown; after: unknown; outcome: 'SUCCESS' | 'FAILURE'; requestId: string; ip: string; createdAt: Date;
}
const auditSchema = new Schema<IAudit>({
  user: ref('User'), userName: { type: String, default: '' }, action: { type: String, required: true }, resource: { type: String, required: true }, resourceId: { type: String, default: null },
  before: { type: Schema.Types.Mixed, default: null }, after: { type: Schema.Types.Mixed, default: null }, outcome: { type: String, enum: ['SUCCESS', 'FAILURE'], default: 'SUCCESS' }, requestId: { type: String, default: '' }, ip: { type: String, default: '' }, createdAt: { type: Date, required: true },
}, appendOnly);
auditSchema.index({ createdAt: -1, _id: -1 });
auditSchema.index({ resource: 1, resourceId: 1, createdAt: -1 });
auditSchema.index({ user: 1, createdAt: -1 });
auditSchema.pre(['updateOne', 'updateMany', 'findOneAndUpdate', 'deleteOne', 'deleteMany', 'findOneAndDelete'], () => { throw new Error('Audit logs are append-only'); });
export const AuditLog = model<IAudit>('AuditLog', auditSchema);

export interface ISettings {
  _id: string; businessName: string; logoKey: string | null; address: string; phone: string; email: string; defaultLanguage: 'fr' | 'en'; timezone: string; defaultUnit: BaseUnit; defaultMinStock: number;
  signupEnabled: boolean; financeEnabled: boolean; currencies: Currency[]; reportFooter: string; notifications: { lowStock: boolean; outOfStock: boolean; push: boolean; retentionDays: number }; updatedAt: Date;
}
const settingsSchema = new Schema<ISettings>({
  _id: { type: String, required: true }, businessName: { type: String, default: 'MITWABA' }, logoKey: { type: String, default: null }, address: { type: String, default: '' }, phone: { type: String, default: '' }, email: { type: String, default: '' },
  defaultLanguage: { type: String, enum: ['fr', 'en'], default: 'fr' }, timezone: { type: String, default: 'Africa/Lubumbashi' }, defaultUnit: { type: String, enum: C.BASE_UNITS, default: 'PIECE' }, defaultMinStock: int({ default: 5, min: 0 }),
  signupEnabled: { type: Boolean, default: true }, financeEnabled: { type: Boolean, default: false }, currencies: { type: [String], default: ['CDF', 'USD'] }, reportFooter: { type: String, default: '' },
  notifications: { lowStock: { type: Boolean, default: true }, outOfStock: { type: Boolean, default: true }, push: { type: Boolean, default: true }, retentionDays: int({ default: 90, min: 7 }) },
}, opts);
export const Settings = model<ISettings>('Settings', settingsSchema);

export interface IIdempotency { _id: Id; user: Id; key: string; scope: string; fingerprint: string; response: unknown; expiresAt: Date; createdAt: Date }
const idempotencySchema = new Schema<IIdempotency>({ user: ref('User', true), key: { type: String, required: true }, scope: { type: String, required: true }, fingerprint: { type: String, required: true }, response: { type: Schema.Types.Mixed, required: true }, expiresAt: { type: Date, required: true } }, opts);
idempotencySchema.index({ user: 1, key: 1 }, { unique: true });
idempotencySchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const Idempotency = model<IIdempotency>('Idempotency', idempotencySchema);

/** Reference numbers and the last-superadmin guard. */
export interface ICounter { _id: string; value: number }
export const Counter = model<ICounter>('Counter', new Schema<ICounter>({ _id: { type: String, required: true }, value: { type: Number, default: 0 } }, { versionKey: false }));

export interface IIntegrityReport {
  _id: Id; checkedProducts: number; checkedMovements: number; balanceMismatches: { product: Id; name: string; sku: string; stored: number; ledger: number; difference: number }[]; chainBreaks: { product: Id; seq: number; expected: number; found: number }[]; healthy: boolean; trigger: 'SCHEDULED' | 'MANUAL'; user: Id | null; createdAt: Date;
}
const integritySchema = new Schema<IIntegrityReport>({ checkedProducts: Number, checkedMovements: Number, balanceMismatches: { type: Schema.Types.Mixed, default: [] }, chainBreaks: { type: Schema.Types.Mixed, default: [] }, healthy: Boolean, trigger: String, user: ref('User') } as never, opts);
integritySchema.index({ createdAt: -1 });
export const IntegrityReport = model<IIntegrityReport>('IntegrityReport', integritySchema);

export interface IImportRow { row: number; data: Record<string, unknown>; errors: { field: string; code: string }[]; status: 'VALID' | 'INVALID' | 'IMPORTED' | 'FAILED'; error: string | null }
export interface IImportBatch { _id: Id; fileName: string; status: 'PREVIEW' | 'PROCESSING' | 'DONE'; rows: IImportRow[]; processed: number; leaseUntil: Date | null; createdBy: Id; expiresAt: Date; createdAt: Date }
const importSchema = new Schema<IImportBatch>({ fileName: String, status: { type: String, default: 'PREVIEW' }, rows: { type: [Schema.Types.Mixed], default: [] }, processed: { type: Number, default: 0 }, leaseUntil: { type: Date, default: null }, createdBy: ref('User', true), expiresAt: { type: Date, required: true } } as never, opts);
importSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const ImportBatch = model<IImportBatch>('ImportBatch', importSchema);

export interface IPushSubscription { _id: Id; user: Id; role: Role; endpoint: string; keys: { p256dh: string; auth: string }; createdAt: Date }
const pushSchema = new Schema<IPushSubscription>({ user: ref('User', true), role: { type: String, required: true }, endpoint: { type: String, required: true }, keys: { p256dh: { type: String, required: true }, auth: { type: String, required: true } } }, opts);
pushSchema.index({ endpoint: 1 }, { unique: true });
export const PushSubscription = model<IPushSubscription>('PushSubscription', pushSchema);

export const ALL_MODELS = [User, Session, Category, Supplier, Product, Image, Operation, Movement, Submission, Correction, Stocktaking, StocktakingItem, Alert, AuditLog, Settings, Idempotency, Counter, IntegrityReport, ImportBatch, PushSubscription] as const;

export async function createIndexes(): Promise<void> {
  for (const model of ALL_MODELS) {
    await model.createCollection();
    await model.createIndexes();
  }
}

export async function syncIndexes(): Promise<void> {
  for (const m of ALL_MODELS) {
    await m.createCollection();
    await m.syncIndexes();
  }
}
