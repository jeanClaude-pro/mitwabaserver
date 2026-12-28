import { randomUUID } from 'node:crypto';
import compression from 'compression';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import express, { type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import mongoose from 'mongoose';
import { pinoHttp } from 'pino-http';
import { env } from './config/env.js';
import { AppError, duplicateKey } from './lib/errors.js';
import { logger } from './lib/logger.js';
import { openApiDocument } from './lib/openapi.js';
import { limiter, LIMITS } from './lib/rate-limit.js';
import alertRoutes from './modules/alerts/routes.js';
import dashboardRoutes from './modules/analytics/dashboard.js';
import auditRoutes from './modules/audit/routes.js';
import { authenticate } from './modules/auth/guard.js';
import authRoutes from './modules/auth/routes.js';
import { categoryRouter, supplierRouter } from './modules/catalog/routes.js';
import stockRoutes from './modules/inventory/routes.js';
import movementRoutes from './modules/movements/routes.js';
import { imageRouter } from './modules/products/images.js';
import productRoutes from './modules/products/routes.js';
import reportRoutes from './modules/reports/routes.js';
import settingsRoutes from './modules/settings/routes.js';
import stocktakingRoutes from './modules/stocktaking/routes.js';
import submissionRoutes from './modules/submissions/routes.js';
import userRoutes from './modules/users/routes.js';

function toAppError(err: unknown): AppError {
  if (err instanceof AppError) return err;
  const dup = duplicateKey(err);
  if (dup) return new AppError('DUPLICATE_VALUE', undefined, { field: Object.keys(dup).map((k) => (k === 'nameKey' ? 'name' : k))[0] ?? null });
  if (err instanceof mongoose.Error.ValidationError) return new AppError('VALIDATION_ERROR', 'Invalid data', { where: 'body', issues: Object.values(err.errors).map((e) => ({ path: e.path, code: e.kind, message: 'invalid' })) });
  if (typeof err === 'object' && err && 'type' in err) {
    if (err.type === 'entity.too.large') return new AppError('PAYLOAD_TOO_LARGE');
    if (err.type === 'entity.parse.failed') return new AppError('VALIDATION_ERROR', 'Malformed JSON');
  }
  if (err instanceof Error && ['MongoServerSelectionError', 'MongoNetworkError', 'MongooseServerSelectionError', 'MongoNotConnectedError'].includes(err.name)) return new AppError('SERVICE_UNAVAILABLE');
  return new AppError('INTERNAL_ERROR');
}

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', env.TRUST_PROXY);
  app.use(pinoHttp({
    logger, genReqId: (req, res) => { const given = req.headers['x-request-id']; const id = typeof given === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(given) ? given : randomUUID(); res.setHeader('X-Request-Id', id); return id; },
    autoLogging: { ignore: (req) => req.url?.startsWith('/health') ?? false }, serializers: { req: (r: { id: string; method: string; url: string }) => ({ id: r.id, method: r.method, url: r.url }), res: (r: { statusCode: number }) => ({ statusCode: r.statusCode }) },
  }));
  app.use(helmet({ contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } } }));
  app.use(cors({ origin: env.CORS_ORIGINS, credentials: true, exposedHeaders: ['Content-Disposition', 'Retry-After', 'X-Request-Id', 'Idempotent-Replay'], maxAge: 600 }));

  app.use('/health', limiter(LIMITS.READ));
  app.get(['/health', '/health/live'], (_req, res) => { res.set('Cache-Control', 'no-store').json({ status: 'ok' }); });
  app.get('/health/ready', async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const db = mongoose.connection.db;
      if (!db || mongoose.connection.readyState !== 1) {
        res.status(503).json({ status: 'unavailable' });
        return;
      }
      await db.command({ ping: 1 }, { timeoutMS: 1500 });
      const commit = process.env.RENDER_GIT_COMMIT ?? '';
      res.json({ status: 'ready', ...(/^[a-f0-9]{40}$/.test(commit) && { commit }) });
    } catch {
      res.status(503).json({ status: 'unavailable' });
    }
  });

  // Before any body is read. Photos have their own, higher limit: one product list can show a hundred.
  app.use('/api', limiter(LIMITS.OVERALL, { skip: (req) => req.path.startsWith('/v1/images/') }));
  app.use(compression());
  app.use(cookieParser());
  app.use(express.json({ limit: '200kb' }));
  app.use('/api', (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

  const v1 = express.Router();
  v1.use('/auth', authRoutes); v1.use('/users', userRoutes); v1.use('/products', productRoutes); v1.use('/categories', categoryRouter); v1.use('/suppliers', supplierRouter);
  v1.use('/stock', stockRoutes); v1.use('/submissions', submissionRoutes); v1.use('/movements', movementRoutes); v1.use('/stocktaking', stocktakingRoutes); v1.use('/dashboard', dashboardRoutes); v1.use('/reports', reportRoutes);
  v1.use('/notifications', alertRoutes); v1.use('/audit', auditRoutes); v1.use('/settings', settingsRoutes); v1.use('/images', imageRouter);
  // The full map of the API helps an attacker more than a visitor.
  v1.get('/openapi.json', limiter(LIMITS.HEAVY), async (req, res) => { if ((await authenticate(req)).role !== 'SUPERADMIN') throw new AppError('FORBIDDEN'); res.json(openApiDocument()); });
  app.use('/api/v1', v1);

  app.use((_req, _res, next) => next(new AppError('NOT_FOUND')));
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    const e = toAppError(err);
    if (e.status >= 500) req.log.error({ err }, 'request failed');
    if (res.headersSent) { res.destroy(); return; }
    res.removeHeader('Content-Disposition');
    res.status(e.status).json({ success: false, error: { code: e.code, message: e.message, details: e.details ?? null, requestId: String(req.id) } });
  });
  return app;
}
