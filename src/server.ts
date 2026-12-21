import { app } from './app';
import { env } from './config/env';
import { connectDatabase, disconnectDatabase } from './infrastructure/database/prisma';
import { disconnectRedis } from './infrastructure/redis/client';
import { closeQueues } from './infrastructure/queue/queues';
import { hydrateRedisFromDatabase } from './modules/riders/riders.service';
import { logger } from './common/utils/logger';

async function bootstrap(): Promise<void> {
  await connectDatabase();
  await hydrateRedisFromDatabase().catch((err) => {
    logger.warn('Initial Redis hydration skipped', {
      err: err instanceof Error ? err.message : String(err),
    });
  });

  const server = app.listen(env.PORT, () => {
    logger.info('Tomato API server started', {
      port: env.PORT,
      env: env.NODE_ENV,
      docsUrl: `http://localhost:${env.PORT}/docs`,
      evalEndpoints: env.ENABLE_EVAL_ENDPOINTS,
    });
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`API server received ${signal}, shutting down...`);
    server.close(async () => {
      await closeQueues();
      await disconnectRedis();
      await disconnectDatabase();
      process.exit(0);
    });
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

bootstrap().catch((err) => {
  logger.error('Fatal API startup error', { err });
  process.exit(1);
});
