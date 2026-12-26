import { z } from 'zod';
import { AppError, notFound } from '../../lib/errors.js';
import { boolQuery, createModule, idParams, requiredText, text } from '../../lib/http.js';
import { escapeRegex, normalizeText } from '../../lib/util.js';
import { ROLES } from '../../models/constants.js';
import { Category, Product, Supplier } from '../../models/index.js';
import { audit } from '../audit/service.js';

const WRITERS = ['SUPERADMIN', 'STOCK_MANAGER'] as const;
const listQuery = z.strictObject({ search: z.string().trim().max(80).optional(), active: boolQuery.optional() });
const filter = (q: z.output<typeof listQuery>) => ({ ...(q.search ? { nameKey: new RegExp(escapeRegex(normalizeText(q.search))) } : {}), ...(q.active === undefined ? {} : { active: q.active }) });

const categories = createModule('/categories');
const categoryBody = z.strictObject({ name: requiredText(80), description: text(300).optional(), active: z.boolean().optional() });
categories.route({ method: 'get', path: '/', summary: 'List categories', auth: ROLES, query: listQuery, handler: ({ query }) => Category.find(filter(query)).sort({ nameKey: 1 }).limit(500).lean().exec() });
categories.route({
  method: 'post', path: '/', summary: 'Create a category', auth: WRITERS, status: 201, body: categoryBody,
  handler: async ({ body, user, requestId }) => { const c = await Category.create({ ...body, nameKey: normalizeText(body.name) }); await audit({ user, action: 'CATEGORY_CREATED', resource: 'CATEGORY', resourceId: c.id as string, after: { name: c.name }, requestId }); return c.toObject(); },
});
categories.route({
  method: 'patch', path: '/:id', summary: 'Update a category', auth: WRITERS, params: idParams, body: categoryBody.partial(),
  handler: async ({ params, body, user, requestId }) => {
    if (body.active === false && (await Product.exists({ category: params.id, status: 'ACTIVE' }))) throw new AppError('IN_USE');
    const before = await Category.findOneAndUpdate({ _id: params.id }, { $set: { ...body, ...(body.name ? { nameKey: normalizeText(body.name) } : {}) } }).lean();
    if (!before) throw notFound('category');
    await audit({ user, action: 'CATEGORY_UPDATED', resource: 'CATEGORY', resourceId: params.id, before: { name: before.name, active: before.active }, after: body, requestId });
    return Category.findById(params.id).lean();
  },
});

const suppliers = createModule('/suppliers');
const supplierBody = z.strictObject({ name: requiredText(120), phone: text(60).optional(), email: z.union([z.literal(''), z.email().max(200)]).optional(), address: text(300).optional(), active: z.boolean().optional() });
suppliers.route({ method: 'get', path: '/', summary: 'List suppliers', auth: ROLES, query: listQuery, handler: ({ query }) => Supplier.find(filter(query)).sort({ nameKey: 1 }).limit(500).lean().exec() });
suppliers.route({
  method: 'post', path: '/', summary: 'Create a supplier', auth: WRITERS, status: 201, body: supplierBody,
  handler: async ({ body, user, requestId }) => { const s = await Supplier.create({ ...body, nameKey: normalizeText(body.name) }); await audit({ user, action: 'SUPPLIER_CREATED', resource: 'SUPPLIER', resourceId: s.id as string, after: { name: s.name }, requestId }); return s.toObject(); },
});
suppliers.route({
  method: 'patch', path: '/:id', summary: 'Update a supplier', auth: WRITERS, params: idParams, body: supplierBody.partial(),
  handler: async ({ params, body, user, requestId }) => {
    const before = await Supplier.findOneAndUpdate({ _id: params.id }, { $set: { ...body, ...(body.name ? { nameKey: normalizeText(body.name) } : {}) } }).lean();
    if (!before) throw notFound('supplier');
    await audit({ user, action: 'SUPPLIER_UPDATED', resource: 'SUPPLIER', resourceId: params.id, before: { name: before.name, active: before.active }, after: body, requestId });
    return Supplier.findById(params.id).lean();
  },
});
export const categoryRouter = categories.router;
export const supplierRouter = suppliers.router;
