import type { ClientSession, QueryFilter, Types } from 'mongoose';
import { z } from 'zod';
import { AppError, notFound } from '../../lib/errors.js';
import { objectId, requiredText, text } from '../../lib/http.js';
import { CURRENCIES, mulDivRound } from '../../lib/money.js';
import { escapeRegex, normalizeText, oid } from '../../lib/util.js';
import { BASE_UNITS, PACKAGE_TYPES, type Role } from '../../models/constants.js';
import { Category, Product, Supplier, type IProduct } from '../../models/index.js';
import { audit, diff } from '../audit/service.js';
import { applyOpeningValuation, applyThreshold, nextReference, postOperation, type Actor, type OperationResult } from '../inventory/engine.js';
import { getSettings } from '../settings/service.js';

const money = z.number().int().min(0).max(1_000_000_000_000).nullable();
const qty = z.number().int().min(0).max(1_000_000_000);
const fields = {
  sku: z.string().trim().toUpperCase().regex(/^[A-Z0-9][A-Z0-9._/-]{0,39}$/), barcode: z.union([z.literal(''), z.string().trim().regex(/^[A-Za-z0-9._-]{3,64}$/)]), name: requiredText(150), description: text(1000),
  category: objectId, supplier: objectId.nullable(), baseUnit: z.enum(BASE_UNITS), packageType: z.enum(PACKAGE_TYPES).nullable(), unitsPerPackage: z.number().int().min(1).max(100_000), minStock: qty,
  currency: z.enum(CURRENCIES).nullable(), costMinor: money, packageCostMinor: money, priceMinor: money, packagePriceMinor: money,
};
/** Neither schema contains currentStock: balances change only through stock operations. */
export const createProductSchema = z.strictObject({ ...z.object(fields).partial().shape, name: fields.name, category: fields.category, initialPackages: qty.default(0), initialPieces: qty.default(0) });
export const updateProductSchema = z.strictObject(z.object(fields).partial().shape);
export type CreateProduct = z.output<typeof createProductSchema>;
type Fields = z.output<typeof updateProductSchema>;

const MONEY_FIELDS = ['costMinor', 'packageCostMinor', 'priceMinor', 'packagePriceMinor'] as const;
const EDITABLE = ['sku', 'barcode', 'name', 'description', 'category', 'supplier', 'baseUnit', 'packageType', 'unitsPerPackage', 'minStock', 'currency', ...MONEY_FIELDS] as const;

const invalid = (path: string, code: string) => new AppError('VALIDATION_ERROR', code, { where: 'body', issues: [{ path, code, message: code }] });
export const searchTextOf = (p: { name: string; sku: string; barcode?: string | undefined }) => normalizeText(`${p.name} ${p.sku} ${p.barcode ?? ''}`);

function checkPackaging(p: Pick<IProduct, 'packageType' | 'unitsPerPackage'>) {
  if (p.packageType ? p.unitsPerPackage < 2 : p.unitsPerPackage !== 1) throw invalid('unitsPerPackage', 'PACKAGE_SIZE');
}
async function checkRefs(f: Fields, session: ClientSession) {
  if (f.category && !(await Category.exists({ _id: f.category, active: true }).session(session))) throw notFound('category');
  if (f.supplier && !(await Supplier.exists({ _id: f.supplier, active: true }).session(session))) throw notFound('supplier');
}
async function checkFinance(p: Pick<IProduct, 'currency' | (typeof MONEY_FIELDS)[number]>) {
  if (!p.currency) { if (MONEY_FIELDS.some((k) => p[k] !== null)) throw invalid('currency', 'CURRENCY_REQUIRED'); return; }
  const s = await getSettings();
  if (!s.financeEnabled) throw new AppError('FINANCE_DISABLED');
  if (!s.currencies.includes(p.currency)) throw invalid('currency', 'CURRENCY_NOT_ENABLED');
}

export async function createProduct(session: ClientSession, input: CreateProduct, actor: Actor, refs: { sku: string; operation: string }): Promise<{ productId: string; operation: OperationResult | null }> {
  const settings = await getSettings();
  const { initialPackages, initialPieces, barcode, ...f } = input;
  await checkRefs(f, session);
  const packageType = f.packageType ?? null;
  const doc = {
    description: '', supplier: null, currency: null, costMinor: null, packageCostMinor: null, priceMinor: null, packagePriceMinor: null, ...f,
    sku: f.sku ?? refs.sku, ...(barcode ? { barcode } : {}), baseUnit: f.baseUnit ?? settings.defaultUnit, packageType, unitsPerPackage: f.unitsPerPackage ?? 1, minStock: f.minStock ?? settings.defaultMinStock,
  };
  checkPackaging(doc);
  await checkFinance(doc);
  const [p] = await Product.create([{ ...doc, searchText: searchTextOf(doc), createdBy: actor.id, updatedBy: actor.id }], { session });
  if (!p) throw new Error('Product not created');
  const productId = p._id.toHexString();
  await audit({ user: actor, action: 'PRODUCT_CREATED', resource: 'PRODUCT', resourceId: productId, after: { name: p.name, sku: p.sku }, requestId: actor.requestId ?? '' }, session);
  const operation = initialPackages + initialPieces > 0
    ? await postOperation(session, { type: 'INITIAL_STOCK', reference: refs.operation, actor, lines: [{ productId, packages: initialPackages, pieces: initialPieces }] })
    : null;
  return { productId, operation };
}
export const reserveProductRefs = async (sku?: string) => ({ sku: sku ?? (await nextReference('PRD')), operation: await nextReference('INITIAL_STOCK') });

export async function updateProduct(session: ClientSession, id: string, f: Fields, actor: Actor): Promise<void> {
  const before = await Product.findById(id).session(session).lean();
  if (!before) throw notFound('product');
  await checkRefs({ ...(f.category && f.category !== before.category.toHexString() ? { category: f.category } : {}), ...(f.supplier && f.supplier !== before.supplier?.toHexString() ? { supplier: f.supplier } : {}) }, session);
  const { barcode, ...rest } = f;
  const merged = { ...before, ...rest, barcode: barcode === undefined ? before.barcode : barcode || undefined };
  checkPackaging(merged);
  if ((['currency', ...MONEY_FIELDS] as const).some((k) => f[k] !== undefined && f[k] !== before[k])) await checkFinance(merged);
  // The ledger's quantities are in the base unit and its values in the currency, so neither may change under it.
  if (before.stockVersion > 0 && merged.baseUnit !== before.baseUnit) throw new AppError('FIELD_LOCKED', undefined, { field: 'baseUnit' });
  if (before.stockVersion > 0 && before.currency && merged.currency !== before.currency) throw new AppError('FIELD_LOCKED', undefined, { field: 'currency' });
  await Product.updateOne({ _id: before._id }, { $set: { ...rest, searchText: searchTextOf(merged), updatedBy: oid(actor.id), ...(barcode ? { barcode } : {}) }, ...(barcode === '' ? { $unset: { barcode: 1 } } : {}) }, { session, runValidators: true });
  if (merged.minStock !== before.minStock) await applyThreshold(session, before._id);
  if (merged.costMinor !== null || merged.packageCostMinor !== null) await applyOpeningValuation(session, before._id);
  const after = await Product.findById(id).session(session).lean();
  const d = diff(before, after ?? before, EDITABLE);
  if (d.changed) await audit({ user: actor, action: 'PRODUCT_UPDATED', resource: 'PRODUCT', resourceId: id, before: d.before, after: d.after, requestId: actor.requestId ?? '' }, session);
}

export const productFilterShape = { search: z.string().trim().max(80).optional(), categoryId: objectId.optional(), supplierId: objectId.optional(), stockStatus: z.enum(['IN', 'LOW', 'OUT']).optional(), status: z.enum(['ACTIVE', 'ARCHIVED', 'ALL']).default('ACTIVE') };
export function productFilter(q: { search?: string | undefined; categoryId?: string | undefined; supplierId?: string | undefined; stockStatus?: 'IN' | 'LOW' | 'OUT' | undefined; status?: 'ACTIVE' | 'ARCHIVED' | 'ALL' | undefined; productId?: string | undefined }): QueryFilter<IProduct> {
  const f: QueryFilter<IProduct> = {};
  if (q.status && q.status !== 'ALL') f.status = q.status;
  if (q.productId) f._id = oid(q.productId);
  if (q.categoryId) f.category = oid(q.categoryId);
  if (q.supplierId) f.supplier = oid(q.supplierId);
  if (q.stockStatus) f.stockStatus = q.stockStatus;
  if (q.search) { const words = normalizeText(q.search).split(' ').filter(Boolean).slice(0, 6); if (words.length) f.$and = words.map((w) => ({ searchText: new RegExp(escapeRegex(w)) })); }
  return f;
}

type Named = { _id: Types.ObjectId; name: string } | null;
export type PopulatedProduct = Omit<IProduct, 'category' | 'supplier'> & { category: Named; supplier: Named };
export const canSeeCosts = (role: Role) => role !== 'VIEWER';
export function productDto(p: PopulatedProduct, role: Role, financeEnabled: boolean) {
  const costs = financeEnabled && canSeeCosts(role);
  const ref = (n: Named) => (n ? { id: n._id.toHexString(), name: n.name } : null);
  return {
    id: p._id.toHexString(), sku: p.sku, barcode: p.barcode ?? null, name: p.name, description: p.description, category: ref(p.category), supplier: ref(p.supplier), imageKey: p.imageKey, baseUnit: p.baseUnit, packageType: p.packageType, unitsPerPackage: p.unitsPerPackage,
    minStock: p.minStock, currentStock: p.currentStock, stockVersion: p.stockVersion, stockStatus: p.stockStatus, initialStock: p.initialStock, lastMovementAt: p.lastMovementAt, status: p.status, createdAt: p.createdAt, updatedAt: p.updatedAt,
    currency: financeEnabled ? p.currency : null, priceMinor: financeEnabled ? p.priceMinor : null, packagePriceMinor: financeEnabled ? p.packagePriceMinor : null,
    costMinor: costs ? p.costMinor : null, packageCostMinor: costs ? p.packageCostMinor : null, stockValueMinor: costs ? p.stockValueMinor : null,
    averageCostMinor: costs && p.stockValueMinor !== null && p.currentStock > 0 ? mulDivRound(p.stockValueMinor, 1, p.currentStock) : null,
  };
}
