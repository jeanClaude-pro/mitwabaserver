import { z } from 'zod';
import { ERROR_STATUS } from './errors.js';
import { registry } from './http.js';

/** Generated from the same route definitions that validate requests, so it cannot drift from the code. */
export function openApiDocument() {
  const paths: Record<string, Record<string, unknown>> = {};
  const schema = (s: z.ZodType) => { const { $schema: _s, ...rest } = z.toJSONSchema(s, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>; return rest; };
  for (const r of registry) {
    const params = (where: 'query' | 'path', s?: z.ZodType) => { if (!s) return []; const j = schema(s) as { properties?: Record<string, unknown>; required?: string[] }; return Object.entries(j.properties ?? {}).map(([name, sc]) => ({ name, in: where, required: where === 'path' || !!j.required?.includes(name), schema: sc })); };
    (paths[`/api/v1${r.path.replace(/:(\w+)/g, '{$1}')}`] ??= {})[r.method] = {
      tags: [r.tag], summary: r.summary, description: r.auth === 'public' ? 'Public.' : `Roles: ${r.auth.join(', ')}.`, security: r.auth === 'public' ? [] : [{ bearer: [] }],
      parameters: [...params('path', r.params), ...params('query', r.query), ...(r.idempotent ? [{ name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string' } }] : [])],
      ...(r.body ? { requestBody: { required: true, content: { 'application/json': { schema: schema(r.body) } } } } : {}),
      responses: { 200: { description: r.raw ? 'File' : '{ success: true, data, meta? }' }, default: { description: '{ success: false, error }', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } } },
    };
  }
  return {
    openapi: '3.1.0', info: { title: 'MITWABA API', version: '1.0.0' }, paths,
    components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } }, schemas: { Error: { type: 'object', properties: { success: { const: false }, error: { type: 'object', properties: { code: { enum: Object.keys(ERROR_STATUS) }, message: { type: 'string' }, details: {}, requestId: { type: 'string' } } } } } } },
  };
}
