import ExcelJS from 'exceljs';
import { inTransaction } from '../../db/connect.js';
import { AppError, duplicateKey, notFound } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { normalizeText, oid } from '../../lib/util.js';
import { BASE_UNITS, PACKAGE_TYPES } from '../../models/constants.js';
import { Category, ImportBatch, Product, Supplier, type IImportBatch, type IImportRow } from '../../models/index.js';
import { audit } from '../audit/service.js';
import type { Actor } from '../inventory/engine.js';
import { getSettings } from '../settings/service.js';
import { createProduct, createProductSchema, reserveProductRefs } from './service.js';

export const MAX_IMPORT_ROWS = 2000;
const HEADERS: Record<string, string[]> = {
  name: ['nom', 'nom du produit', 'produit', 'name', 'product', 'product name'], sku: ['sku', 'reference', 'ref'], barcode: ['code-barres', 'code barres', 'code barre', 'barcode'], category: ['categorie', 'category'], supplier: ['fournisseur', 'supplier'],
  baseUnit: ['unite', 'unit', 'unite de base'], packageType: ['emballage', 'conditionnement', 'package', 'packaging'], unitsPerPackage: ['pieces par emballage', 'unites par emballage', 'units per package', 'pieces per package'],
  initialStock: ['stock initial', 'initial stock', 'quantite', 'quantity'], minStock: ['seuil', 'seuil minimum', 'minimum stock', 'min stock'], currency: ['devise', 'currency'], cost: ['cout', "cout d'achat", 'prix d\'achat', 'cost'], price: ['prix', 'prix de vente', 'price', 'selling price'], description: ['description'],
};
const UNIT_WORDS: Record<string, string> = { piece: 'PIECE', pieces: 'PIECE', pcs: 'PIECE', pc: 'PIECE', bouteille: 'BOTTLE', bottle: 'BOTTLE', sachet: 'BAG', bag: 'BAG', paire: 'PAIR', pair: 'PAIR', rouleau: 'ROLL', roll: 'ROLL', gramme: 'GRAM', g: 'GRAM', kg: 'KILOGRAM', kilogramme: 'KILOGRAM', ml: 'MILLILITER', litre: 'LITER', l: 'LITER', cm: 'CENTIMETER', metre: 'METER', m: 'METER' };
const PACKAGE_WORDS: Record<string, string> = { carton: 'CARTON', boite: 'BOX', box: 'BOX', paquet: 'PACK', pack: 'PACK', casier: 'CRATE', crate: 'CRATE', sac: 'SACK', sack: 'SACK', douzaine: 'DOZEN', dozen: 'DOZEN', palette: 'PALLET', pallet: 'PALLET' };

export function parseCsv(input: string): string[][] {
  const src = input.replace(/^\uFEFF/, '');
  const first = src.slice(0, src.search(/\r?\n|$/));
  const sep = [';', '\t', ','].map((s) => ({ s, n: first.split(s).length })).sort((a, b) => b.n - a.n)[0]?.s ?? ',';
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) { if (ch === '"') { if (src[i + 1] === '"') { cell += '"'; i++; } else quoted = false; } else cell += ch; }
    else if (ch === '"') quoted = true;
    else if (ch === sep) { row.push(cell); cell = ''; }
    else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (ch !== '\r') cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

async function readSheet(buf: Buffer): Promise<string[][]> {
  if (buf[0] !== 0x50 || buf[1] !== 0x4b) {
    if (buf.includes(0)) throw new AppError('UNSUPPORTED_FILE');
    return parseCsv(buf.toString('utf8'));
  }
  const wb = new ExcelJS.Workbook();
  try { await wb.xlsx.load(buf as unknown as Parameters<typeof wb.xlsx.load>[0]); } catch { throw new AppError('UNSUPPORTED_FILE'); }
  const ws = wb.worksheets[0];
  if (!ws) throw new AppError('UNSUPPORTED_FILE');
  if (ws.rowCount > MAX_IMPORT_ROWS + 50) throw new AppError('TOO_MANY_ROWS', undefined, { max: MAX_IMPORT_ROWS });
  const rows: string[][] = [];
  ws.eachRow({ includeEmpty: true }, (r) => { const out: string[] = []; for (let c = 1; c <= Math.min(ws.columnCount, 40); c++) out.push(r.getCell(c).text.trim()); rows.push(out); });
  return rows;
}

const wholeNumber = (s: string) => (/^\d{1,9}$/.test(s.replace(/[\s\u00a0\u202f]/g, '')) ? Number(s.replace(/[\s\u00a0\u202f]/g, '')) : null);
/** "1 250,50" or "1250.5" to minor units, digit by digit, with no floating-point step. */
export function moneyToMinor(s: string): number | null {
  const m = /^(\d{1,12})(?:[.,](\d{1,2}))?$/.exec(s.replace(/[\s\u00a0\u202f]/g, ''));
  return m?.[1] ? Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0')) : null;
}

export async function previewImport(buf: Buffer, fileName: string, actor: Actor): Promise<IImportBatch> {
  const sheet = (await readSheet(buf)).map((cells, i) => ({ row: i + 1, cells })).filter((r) => r.cells.some((c) => c.trim()));
  const header = sheet[0];
  if (!header) throw new AppError('UNSUPPORTED_FILE');
  const columns = new Map<string, number>();
  header.cells.forEach((h, i) => { const k = normalizeText(h.replace('*', '')); for (const [f, names] of Object.entries(HEADERS)) if (names.includes(k) && !columns.has(f)) columns.set(f, i); });
  const missing = ['name', 'category'].filter((c) => !columns.has(c));
  if (missing.length) throw new AppError('VALIDATION_ERROR', 'Missing columns', { where: 'file', issues: missing.map((path) => ({ path, code: 'MISSING_COLUMN', message: 'MISSING_COLUMN' })) });
  const body = sheet.slice(1);
  if (!body.length) throw new AppError('VALIDATION_ERROR', 'Empty file', { where: 'file', issues: [{ path: 'file', code: 'EMPTY_FILE', message: 'EMPTY_FILE' }] });
  if (body.length > MAX_IMPORT_ROWS) throw new AppError('TOO_MANY_ROWS', undefined, { max: MAX_IMPORT_ROWS });

  const settings = await getSettings();
  const seen = { sku: new Set<string>(), barcode: new Set<string>(), name: new Set<string>() };
  const rows: IImportRow[] = body.map(({ row, cells }) => {
    const get = (f: string) => { const i = columns.get(f); return i === undefined ? '' : (cells[i] ?? '').trim(); };
    const errors: IImportRow['errors'] = [];
    const bad = (field: string, code: string) => { errors.push({ field, code }); return undefined; };
    const num = (f: string) => { const v = get(f); return v === '' ? undefined : (wholeNumber(v) ?? bad(f, 'INVALID_NUMBER')); };
    const cash = (f: string) => { const v = get(f); return v === '' ? undefined : (moneyToMinor(v) ?? bad(f, 'INVALID_AMOUNT')); };
    const word = (f: string, words: Record<string, string>, codes: readonly string[]) => { const v = get(f); if (!v) return undefined; const u = codes.includes(v.toUpperCase()) ? v.toUpperCase() : words[normalizeText(v)]; return u ?? bad(f, 'UNKNOWN_VALUE'); };
    const data: Record<string, unknown> = {
      name: get('name'), category: get('category'), supplier: get('supplier') || undefined, sku: get('sku').toUpperCase() || undefined, barcode: get('barcode') || undefined, description: get('description') || undefined,
      baseUnit: word('baseUnit', UNIT_WORDS, BASE_UNITS), packageType: word('packageType', PACKAGE_WORDS, PACKAGE_TYPES), unitsPerPackage: num('unitsPerPackage'), initialPieces: num('initialStock') ?? 0, minStock: num('minStock'),
      costMinor: cash('cost'), priceMinor: cash('price'), currency: get('currency').toUpperCase() || undefined,
    };
    if (!data.category) bad('category', 'REQUIRED');
    if (!data.packageType && data.unitsPerPackage === 1) data.unitsPerPackage = undefined;
    if (data.packageType ? !(Number(data.unitsPerPackage) >= 2) : data.unitsPerPackage !== undefined) bad('unitsPerPackage', 'PACKAGE_SIZE');
    if (data.costMinor !== undefined || data.priceMinor !== undefined || data.currency !== undefined) {
      if (!settings.financeEnabled) bad('currency', 'FINANCE_DISABLED');
      else if (!settings.currencies.some((c) => c === data.currency)) bad('currency', 'CURRENCY_REQUIRED');
    }
    const check = createProductSchema.safeParse({ ...data, category: '0'.repeat(24), supplier: null, ...(data.currency ? {} : { currency: null }) });
    if (!check.success) for (const i of check.error.issues) { const f = String(i.path[0]); if (!errors.some((e) => e.field === f)) bad(f, 'INVALID_VALUE'); }
    for (const f of ['sku', 'barcode', 'name'] as const) { const v = f === 'name' ? normalizeText(get('name')) : data[f]; if (typeof v !== 'string' || !v) continue; if (seen[f].has(v)) bad(f, 'DUPLICATE_IN_FILE'); seen[f].add(v); }
    return { row, data, errors, status: 'VALID', error: null };
  });
  const names = rows.map((r) => String(r.data.name));
  const [skus, barcodes, same] = await Promise.all([
    Product.distinct('sku', { sku: { $in: [...seen.sku] } }), Product.distinct('barcode', { barcode: { $in: [...seen.barcode] } }), Product.distinct('name', { name: { $in: names } }),
  ]);
  for (const r of rows) {
    if (skus.includes(String(r.data.sku))) r.errors.push({ field: 'sku', code: 'ALREADY_EXISTS' });
    if (barcodes.includes(String(r.data.barcode))) r.errors.push({ field: 'barcode', code: 'ALREADY_EXISTS' });
    if (same.includes(String(r.data.name))) r.errors.push({ field: 'name', code: 'ALREADY_EXISTS' });
    if (r.errors.length) r.status = 'INVALID';
  }
  const batch = await ImportBatch.create({ fileName: fileName.slice(0, 120), rows, createdBy: oid(actor.id), expiresAt: new Date(Date.now() + 7 * 86_400_000) });
  return batch.toObject();
}

export async function getImport(id: string, userId: string) {
  const b = await ImportBatch.findOne({ _id: id, createdBy: userId }).lean();
  if (!b) throw notFound('import');
  const count = (s: IImportRow['status']) => b.rows.filter((r) => r.status === s).length;
  const stalled = b.status === 'PROCESSING' && (!b.leaseUntil || b.leaseUntil < new Date());
  return { id: b._id.toHexString(), fileName: b.fileName, status: b.status, stalled, total: b.rows.length, valid: count('VALID'), invalid: count('INVALID'), imported: count('IMPORTED'), failed: count('FAILED'), rows: b.rows };
}

async function nameToId(model: typeof Category | typeof Supplier, name: string): Promise<string> {
  const nameKey = normalizeText(name);
  const m = model as typeof Category; // both share name / nameKey / active
  const doc = await m.findOneAndUpdate({ nameKey }, { $setOnInsert: { name, nameKey } }, { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }).lean();
  return doc._id.toHexString();
}

/**
 * Imports the valid rows one transaction each. A row and its IMPORTED mark commit together, so after a crash the user can
 * press "resume" and nothing is imported twice. The lease stops two workers from running the same batch.
 */
export async function startImport(id: string, actor: Actor): Promise<void> {
  const lease = () => new Date(Date.now() + 30_000);
  const batch = await ImportBatch.findOneAndUpdate({ _id: id, createdBy: actor.id, $or: [{ status: 'PREVIEW' }, { status: 'PROCESSING', leaseUntil: { $lt: new Date() } }] }, { $set: { status: 'PROCESSING', leaseUntil: lease() } }, { returnDocument: 'after' }).lean();
  if (!batch) { await getImport(id, actor.id); throw new AppError('ALREADY_PROCESSED'); }
  const run = async () => {
    for (const [i, r] of batch.rows.entries()) {
      if (r.status !== 'VALID') continue;
      try {
        const { category, supplier, ...rest } = r.data;
        const input = createProductSchema.parse({ ...rest, category: await nameToId(Category, String(category)), supplier: supplier ? await nameToId(Supplier, String(supplier)) : null });
        const refs = await reserveProductRefs(input.sku);
        await inTransaction(async (session) => {
          const mark = await ImportBatch.updateOne({ _id: batch._id, [`rows.${i}.status`]: 'VALID' }, { $set: { [`rows.${i}.status`]: 'IMPORTED', leaseUntil: lease() }, $inc: { processed: 1 } }, { session });
          if (mark.modifiedCount === 1) await createProduct(session, input, actor, refs);
        });
      } catch (err) {
        const code = duplicateKey(err) ? 'ALREADY_EXISTS' : err instanceof AppError ? err.code : 'INTERNAL_ERROR';
        if (code === 'INTERNAL_ERROR') logger.error({ err, batch: id, row: r.row }, 'import row failed');
        await ImportBatch.updateOne({ _id: batch._id }, { $set: { [`rows.${i}.status`]: 'FAILED', [`rows.${i}.error`]: code, leaseUntil: lease() }, $inc: { processed: 1 } });
      }
    }
    await ImportBatch.updateOne({ _id: batch._id }, { $set: { status: 'DONE', leaseUntil: null } });
    await audit({ user: actor, action: 'PRODUCTS_IMPORTED', resource: 'IMPORT', resourceId: id, after: { fileName: batch.fileName, rows: batch.rows.length }, requestId: actor.requestId ?? '' });
  };
  run().catch((err: unknown) => logger.error({ err, batch: id }, 'import stopped'));
}

export async function importTemplate(lang: 'fr' | 'en'): Promise<ExcelJS.Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet(lang === 'fr' ? 'Produits' : 'Products');
  ws.addRow(lang === 'fr'
    ? ['Nom*', 'SKU', 'Code-barres', 'Catégorie*', 'Fournisseur', 'Unité', 'Emballage', 'Pièces par emballage', 'Stock initial', 'Seuil', 'Coût', 'Prix', 'Devise', 'Description']
    : ['Name*', 'SKU', 'Barcode', 'Category*', 'Supplier', 'Unit', 'Package', 'Units per package', 'Initial stock', 'Min stock', 'Cost', 'Price', 'Currency', 'Description']);
  ws.getRow(1).font = { bold: true };
  ws.columns.forEach((c) => { c.width = 20; });
  return wb.xlsx.writeBuffer();
}
