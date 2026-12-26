import express from 'express';
import { z } from 'zod';
import { inTransaction } from '../../db/connect.js';
import { AppError, notFound } from '../../lib/errors.js';
import { createModule, idParams, Paged, pageMeta, pageQuery } from '../../lib/http.js';
import { ROLES } from '../../models/constants.js';
import { Product } from '../../models/index.js';
import { dispatchPush, resolveAlert } from '../alerts/service.js';
import { audit } from '../audit/service.js';
import type { AuthUser } from '../auth/guard.js';
import { runIdempotent } from '../inventory/idempotency.js';
import { getSettings } from '../settings/service.js';
import { deleteImage, imageBody, storeImage } from './images.js';
import { getImport, importTemplate, previewImport, startImport } from './import.js';
import { createProduct, createProductSchema, productDto, productFilter, productFilterShape, reserveProductRefs, updateProduct, updateProductSchema, type PopulatedProduct } from './service.js';

const { router, route } = createModule('/products');
const WRITERS = ['SUPERADMIN', 'STOCK_MANAGER'] as const;
const SORTS = { name: 'searchText', quantity: 'currentStock', activity: 'lastMovementAt', created: 'createdAt' } as const;

async function load(id: string, user: AuthUser) {
  const p = await Product.findById(id).populate('category', 'name').populate('supplier', 'name').lean<PopulatedProduct>();
  if (!p) throw notFound('product');
  return productDto(p, user.role, (await getSettings()).financeEnabled);
}

route({
  method: 'get', path: '/', summary: 'Search, filter and sort products', auth: ROLES,
  query: z.strictObject({ ...pageQuery, ...productFilterShape, sort: z.enum(['name', 'quantity', 'activity', 'created']).default('name'), order: z.enum(['asc', 'desc']).default('asc') }),
  handler: async ({ query: q, user }) => {
    const f = productFilter(q);
    const [rows, total, s] = await Promise.all([
      Product.find(f).sort({ [SORTS[q.sort]]: q.order === 'asc' ? 1 : -1, _id: 1 }).skip((q.page - 1) * q.limit).limit(q.limit).populate('category', 'name').populate('supplier', 'name').lean<PopulatedProduct[]>(),
      Product.countDocuments(f), getSettings(),
    ]);
    return new Paged(rows.map((p) => productDto(p, user.role, s.financeEnabled)), pageMeta(q.page, q.limit, total));
  },
});
route({
  method: 'get', path: '/lookup', summary: 'Find an active product by exact barcode or SKU', auth: ROLES, query: z.strictObject({ code: z.string().trim().min(1).max(64) }),
  handler: async ({ query, user }) => {
    const p = await Product.findOne({ status: 'ACTIVE', $or: [{ barcode: query.code }, { sku: query.code.toUpperCase() }] }).select('_id').lean();
    if (!p) throw notFound('product');
    return load(p._id.toHexString(), user);
  },
});
route({
  method: 'get', path: '/import/template', summary: 'Download the import template', auth: WRITERS, raw: true, query: z.strictObject({ lang: z.enum(['fr', 'en']).default('fr') }),
  handler: async ({ query, res }) => { res.set({ 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': 'attachment; filename="mitwaba-import.xlsx"' }).send(Buffer.from(await importTemplate(query.lang))); },
});
router.use('/import/preview', express.raw({ type: () => true, limit: '3mb' }));
route({
  method: 'post', path: '/import/preview', summary: 'Validate an Excel or CSV file without importing it', auth: WRITERS, status: 201, query: z.strictObject({ fileName: z.string().max(200).default('import') }),
  handler: async ({ req, query, user, requestId }) => {
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw new AppError('UNSUPPORTED_FILE');
    const b = await previewImport(req.body, query.fileName, { ...user, requestId });
    return getImport(b._id.toHexString(), user.id);
  },
});
route({ method: 'get', path: '/import/:id', summary: 'Import progress', auth: WRITERS, params: idParams, handler: ({ params, user }) => getImport(params.id, user.id) });
route({ method: 'post', path: '/import/:id/confirm', summary: 'Start or resume an import', auth: WRITERS, status: 202, params: idParams, handler: async ({ params, user, requestId }) => { await startImport(params.id, { ...user, requestId }); return getImport(params.id, user.id); } });

route({
  method: 'post', path: '/', summary: 'Register a product, with its initial stock', auth: WRITERS, status: 201, idempotent: true, body: createProductSchema,
  handler: async ({ body, user, idempotencyKey, requestId }) => {
    const refs = await reserveProductRefs(body.sku);
    const { result } = await runIdempotent({ userId: user.id, key: idempotencyKey, scope: 'product.create', payload: body }, (session) => createProduct(session, body, { ...user, requestId }, refs));
    void dispatchPush();
    return load(result.productId, user);
  },
});
route({ method: 'get', path: '/:id', summary: 'Product details', auth: ROLES, params: idParams, handler: ({ params, user }) => load(params.id, user) });
route({
  method: 'patch', path: '/:id', summary: 'Edit product information (never stock)', auth: WRITERS, params: idParams, body: updateProductSchema,
  handler: async ({ params, body, user, requestId }) => { await inTransaction((session) => updateProduct(session, params.id, body, { ...user, requestId })); return load(params.id, user); },
});
for (const action of ['archive', 'restore'] as const) {
  route({
    method: 'post', path: `/:id/${action}`, summary: `${action} a product`, auth: WRITERS, params: idParams,
    handler: async ({ params, user, requestId }) => {
      await inTransaction(async (session) => {
        const p = await Product.findById(params.id).session(session).lean();
        if (!p) throw notFound('product');
        if (action === 'archive' && p.currentStock > 0) throw new AppError('PRODUCT_HAS_STOCK', undefined, { currentStock: p.currentStock });
        const status = action === 'archive' ? 'ARCHIVED' : 'ACTIVE';
        if (p.status === status) return;
        await Product.updateOne({ _id: p._id }, { $set: { status, updatedBy: user.id } }, { session });
        if (action === 'archive') await resolveAlert(`stock:${params.id}`, session);
        await audit({ user, action: action === 'archive' ? 'PRODUCT_ARCHIVED' : 'PRODUCT_RESTORED', resource: 'PRODUCT', resourceId: params.id, before: { status: p.status }, after: { status }, requestId }, session);
      });
      return load(params.id, user);
    },
  });
}
router.use('/:id/image', imageBody);
route({
  method: 'put', path: '/:id/image', summary: 'Upload the product photo', auth: WRITERS, params: idParams,
  handler: async ({ params, req, user, requestId }) => {
    if (!(await Product.exists({ _id: params.id }))) throw notFound('product');
    const imageKey = await storeImage(req);
    const old = await Product.findOneAndUpdate({ _id: params.id }, { $set: { imageKey, updatedBy: user.id } }).lean();
    await deleteImage(old?.imageKey ?? null);
    await audit({ user, action: 'PRODUCT_IMAGE_CHANGED', resource: 'PRODUCT', resourceId: params.id, requestId });
    return load(params.id, user);
  },
});
route({
  method: 'delete', path: '/:id/image', summary: 'Remove the product photo', auth: WRITERS, params: idParams,
  handler: async ({ params, user, requestId }) => {
    const old = await Product.findOneAndUpdate({ _id: params.id }, { $set: { imageKey: null, updatedBy: user.id } }).lean();
    if (!old) throw notFound('product');
    await deleteImage(old.imageKey);
    await audit({ user, action: 'PRODUCT_IMAGE_REMOVED', resource: 'PRODUCT', resourceId: params.id, requestId });
    return load(params.id, user);
  },
});
export default router;
