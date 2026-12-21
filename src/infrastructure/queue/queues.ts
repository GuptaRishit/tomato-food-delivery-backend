import { Queue } from 'bullmq';
import { createBullMQConnection } from '../redis/client';
import { env } from '../../config/env';

export const QUEUE_NAMES = {
  DISPATCH_ORDER: 'dispatch-order',
  OFFER_EXPIRY: 'offer-expiry',
} as const;

export interface DispatchOrderJobData {
  orderId: string;
  attempt: number;
  radiusKm: number;
  reason?: string;
  enqueuedAtMs: number;
}

export interface OfferExpiryJobData {
  offerId: string;
  orderId: string;
  riderId: string;
  attempt: number;
  nextRadiusKm: number;
}

let dispatchQueueInstance: Queue<DispatchOrderJobData> | null = null;
let offerExpiryQueueInstance: Queue<OfferExpiryJobData> | null = null;

export function getDispatchQueue(): Queue<DispatchOrderJobData> {
  if (!dispatchQueueInstance) {
    dispatchQueueInstance = new Queue<DispatchOrderJobData>(QUEUE_NAMES.DISPATCH_ORDER, {
      connection: createBullMQConnection(),
      defaultJobOptions: {
        attempts: 5,
        backoff: {
          type: 'exponential',
          delay: 1000,
        },
        removeOnComplete: 1000,
        removeOnFail: 2000,
      },
    });
  }
  return dispatchQueueInstance;
}

export function getOfferExpiryQueue(): Queue<OfferExpiryJobData> {
  if (!offerExpiryQueueInstance) {
    offerExpiryQueueInstance = new Queue<OfferExpiryJobData>(QUEUE_NAMES.OFFER_EXPIRY, {
      connection: createBullMQConnection(),
      defaultJobOptions: {
        attempts: 3,
        backoff: {
          type: 'exponential',
          delay: 500,
        },
        removeOnComplete: 1000,
        removeOnFail: 2000,
      },
    });
  }
  return offerExpiryQueueInstance;
}

export async function enqueueDispatchJob(
  orderId: string,
  attempt = 1,
  radiusKm = env.DISPATCH_INITIAL_RADIUS_KM,
  reason = 'order_ready',
  delayMs = 0,
): Promise<void> {
  const queue = getDispatchQueue();
  await queue.add(
    'assign-rider',
    {
      orderId,
      attempt,
      radiusKm,
      reason,
      enqueuedAtMs: Date.now(),
    },
    {
      // Deterministic jobId per order+attempt prevents duplicate concurrent enqueue races
      jobId: `dispatch-${orderId}-a${attempt}`,
      delay: delayMs,
    },
  );
}

export async function enqueueOfferExpiryJob(
  data: OfferExpiryJobData,
  ttlSeconds = env.DISPATCH_OFFER_TTL_SECONDS,
): Promise<void> {
  const queue = getOfferExpiryQueue();
  await queue.add('expire-offer', data, {
    jobId: `expire-${data.offerId}`,
    delay: ttlSeconds * 1000,
  });
}

export async function cancelOfferExpiryJob(offerId: string): Promise<void> {
  try {
    const queue = getOfferExpiryQueue();
    const job = await queue.getJob(`expire-${offerId}`);
    if (job) {
      await job.remove();
    }
  } catch {
    // Non-fatal: expiry handler also checks DB offer status idempotently
  }
}

export async function closeQueues(): Promise<void> {
  const queues = [dispatchQueueInstance, offerExpiryQueueInstance];
  dispatchQueueInstance = null;
  offerExpiryQueueInstance = null;
  await Promise.allSettled(queues.filter(Boolean).map((q) => q!.close()));
}
