import { Worker, Job } from 'bullmq';
import { createBullMQConnection } from '../../infrastructure/redis/client';
import {
  DispatchOrderJobData,
  OfferExpiryJobData,
  QUEUE_NAMES,
} from '../../infrastructure/queue/queues';
import { env } from '../../config/env';
import { logger } from '../../common/utils/logger';
import {
  flushDirtyRiderLocations,
  sweepInactiveRiders,
} from '../riders/riders.service';
import { dispatchOrder, expireDeliveryOffer } from './dispatch.service';

export interface DispatchWorkerHandles {
  dispatchWorker: Worker<DispatchOrderJobData>;
  expiryWorker: Worker<OfferExpiryJobData>;
  stop: () => Promise<void>;
}

export function startDispatchWorkers(): DispatchWorkerHandles {
  const dispatchWorker = new Worker<DispatchOrderJobData>(
    QUEUE_NAMES.DISPATCH_ORDER,
    async (job: Job<DispatchOrderJobData>) => {
      const { orderId, attempt, radiusKm, reason } = job.data;
      logger.info('Processing dispatch job', {
        jobId: job.id,
        orderId,
        attempt,
        radiusKm,
        reason,
      });
      return dispatchOrder(orderId, attempt, radiusKm, true);
    },
    {
      connection: createBullMQConnection(),
      concurrency: env.DISPATCH_WORKER_CONCURRENCY,
    },
  );

  const expiryWorker = new Worker<OfferExpiryJobData>(
    QUEUE_NAMES.OFFER_EXPIRY,
    async (job: Job<OfferExpiryJobData>) => {
      const { offerId, orderId, riderId, attempt, nextRadiusKm } = job.data;
      logger.info('Processing offer expiry job', {
        jobId: job.id,
        offerId,
        orderId,
        riderId,
        attempt,
      });
      return expireDeliveryOffer(offerId, orderId, riderId, attempt, nextRadiusKm, true);
    },
    {
      connection: createBullMQConnection(),
      concurrency: env.DISPATCH_WORKER_CONCURRENCY,
    },
  );

  dispatchWorker.on('failed', (job, err) => {
    logger.error('Dispatch job failed', {
      jobId: job?.id,
      orderId: job?.data?.orderId,
      err: err.message,
    });
  });

  expiryWorker.on('failed', (job, err) => {
    logger.error('Offer expiry job failed', {
      jobId: job?.id,
      offerId: job?.data?.offerId,
      err: err.message,
    });
  });

  // Periodic background sweep: mark riders inactive for >60s as OFFLINE
  const sweepTimer = setInterval(() => {
    void sweepInactiveRiders().catch((err) => {
      logger.error('Inactivity sweep failed', {
        err: err instanceof Error ? err.message : String(err),
      });
    });
  }, env.RIDER_INACTIVITY_SWEEP_INTERVAL_MS);

  // Periodic background batch flush: persist dirty Redis rider locations to PostgreSQL
  const flushTimer = setInterval(() => {
    void flushDirtyRiderLocations(200).catch((err) => {
      logger.error('Location flush failed', {
        err: err instanceof Error ? err.message : String(err),
      });
    });
  }, env.RIDER_LOCATION_FLUSH_INTERVAL_MS);

  sweepTimer.unref?.();
  flushTimer.unref?.();

  logger.info('Dispatch & expiry workers started', {
    concurrency: env.DISPATCH_WORKER_CONCURRENCY,
    offerTtlSeconds: env.DISPATCH_OFFER_TTL_SECONDS,
    heartbeatTtlSeconds: env.RIDER_HEARTBEAT_TTL_SECONDS,
  });

  return {
    dispatchWorker,
    expiryWorker,
    stop: async () => {
      clearInterval(sweepTimer);
      clearInterval(flushTimer);
      await Promise.allSettled([dispatchWorker.close(), expiryWorker.close()]);
      // Best-effort final flush before exit
      await flushDirtyRiderLocations(500).catch(() => undefined);
    },
  };
}
