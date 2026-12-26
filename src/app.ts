import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import swaggerUi from 'swagger-ui-express';
import { openApiSpec } from './config/openapi';
import { requestContext } from './common/middleware/requestId';
import { apiRateLimiter } from './common/middleware/rateLimit';
import { authenticate, authorize } from './common/middleware/auth';
import { errorHandler, notFoundHandler } from './common/middleware/errorHandler';
import { asyncHandler } from './common/utils/asyncHandler';
import { checkDatabaseHealth } from './infrastructure/database/prisma';
import { checkRedisHealth } from './infrastructure/redis/client';
import { authRouter } from './modules/auth/auth.routes';
import { usersRouter } from './modules/users/users.routes';
import { restaurantsRouter } from './modules/restaurants/restaurants.routes';
import { ordersRouter } from './modules/orders/orders.routes';
import { ridersRouter } from './modules/riders/riders.routes';
import { paymentsRouter } from './modules/payments/payments.routes';
import { trackingRouter } from './modules/tracking/tracking.routes';
import { supportRouter } from './modules/support/support.routes';
import { evalRouter } from './modules/evaluation/eval.routes';
import { getDispatchMetrics } from './modules/dispatch/dispatch.metrics';

export function createApp() {
  const app = express();

  app.set('trust proxy', 1);
  app.use(helmet({ contentSecurityPolicy: false }));
  app.use(cors());
  app.use(requestContext);

  // Capture exact raw request bytes for HMAC-SHA256 payment webhook verification
  app.use(
    express.json({
      limit: '2mb',
      verify: (req, _res, buf) => {
        (req as express.Request).rawBody = Buffer.from(buf);
      },
    }),
  );

  // Rate limiting for API routes
  app.use('/api', apiRateLimiter);

  // Root info endpoint
  app.get('/', (_req, res) => {
    res.status(200).json({
      service: 'tomato-backend',
      status: 'ok',
      docs: '/docs',
      health: '/health',
    });
  });

  // Health check
  app.get(
    '/health',
    asyncHandler(async (_req, res) => {
      const [dbOk, redisOk] = await Promise.all([
        checkDatabaseHealth(),
        checkRedisHealth(),
      ]);
      const healthy = dbOk && redisOk;
      res.status(healthy ? 200 : 503).json({
        status: healthy ? 'ok' : 'degraded',
        service: 'tomato-backend',
        checks: {
          postgres: dbOk ? 'up' : 'down',
          redis: redisOk ? 'up' : 'down',
        },
        timestamp: new Date().toISOString(),
      });
    }),
  );

  // Bonus: Dispatch metrics endpoint (ADMIN)
  app.get(
    '/metrics',
    authenticate,
    authorize('ADMIN'),
    asyncHandler(async (_req, res) => {
      const metrics = await getDispatchMetrics();
      res.status(200).json(metrics);
    }),
  );

  // OpenAPI / Swagger documentation
  app.get('/docs.json', (_req, res) => {
    res.status(200).json(openApiSpec);
  });
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openApiSpec));

  // Core modular routes
  app.use('/api/auth', authRouter);
  app.use('/api/users', usersRouter);
  app.use('/api/restaurants', restaurantsRouter);
  // Tracking route mounted before/alongside orders router on /api/orders/:id/track
  app.use('/api/orders', trackingRouter);
  app.use('/api/orders', ordersRouter);
  app.use('/api/riders', ridersRouter);
  app.use('/api/payments', paymentsRouter);
  app.use('/api/support', supportRouter);
  app.use('/api/eval', evalRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

export const app = createApp();
export default app;