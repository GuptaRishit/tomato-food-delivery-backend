import { PrismaClient } from '@prisma/client';
import { env } from '../../config/env';
import { logger } from '../../common/utils/logger';

const globalForPrisma = globalThis as unknown as {
  prisma?: PrismaClient;
};

export const prisma =
  globalForPrisma.prisma ??
  new PrismaClient({
    log:
      env.NODE_ENV === 'development' && env.LOG_LEVEL === 'debug'
        ? ['query', 'warn', 'error']
        : ['warn', 'error'],
  });

// Reuse singleton across warm serverless invocations and dev hot reloads
globalForPrisma.prisma = prisma;

export async function connectDatabase(): Promise<void> {
  await prisma.$connect();
  logger.info('PostgreSQL connected');
}

export async function disconnectDatabase(): Promise<void> {
  await prisma.$disconnect();
  logger.info('PostgreSQL disconnected');
}

export async function checkDatabaseHealth(): Promise<boolean> {
  try {
    await prisma.$queryRaw`SELECT 1`;
    return true;
  } catch {
    return false;
  }
}
