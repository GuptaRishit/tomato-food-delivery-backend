import { connectDatabase, disconnectDatabase } from './infrastructure/database/prisma';
import { disconnectRedis } from './infrastructure/redis/client';
import { closeQueues } from './infrastructure/queue/queues';
import { hydrateRedisFromDatabase } from './modules/riders/riders.service';
import { startDispatchWorkers } from './modules/dispatch/dispatch.worker';
import { logger } from './common/utils/logger';

async function main(): Promise<void> {
  await connectDatabase();
  await hydrateRedisFromDatabase().catch((err) => {
    logger.warn('Redis hydration skipped on worker start', {
      err: err instanceof Error ? err.message : String(err),
    });
  });

  const handles = startDispatchWorkers();

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`Worker received ${signal}, shutting down gracefully...`);
    await handles.stop();
    await closeQueues();
    await disconnectRedis();
    await disconnectDatabase();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  logger.error('Fatal worker startup error', { err });
  process.exit(1);
});
