import crypto from 'crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '../../infrastructure/database/prisma';
import {
  acquireRedisLock,
  getRedisClient,
  releaseRedisLock,
} from '../../infrastructure/redis/client';
import { REDIS_KEYS } from '../../infrastructure/redis/keys';
import {
  cancelOfferExpiryJob,
  enqueueDispatchJob,
  enqueueOfferExpiryJob,
} from '../../infrastructure/queue/queues';
import { env } from '../../config/env';
import { AppError } from '../../common/errors/AppError';
import { AuthUser } from '../../common/middleware/auth';
import { logger } from '../../common/utils/logger';
import { publishOrderTrackingEvent } from '../tracking/tracking.service';
import { incrementMetric, recordDispatchLatencyMs } from './dispatch.metrics';

interface GeoCandidate {
  riderId: string;
  distanceKm: number;
}

/**
 * Searches Redis GEO for the nearest active riders around a restaurant.
 * Supports Redis 6.2+ GEOSEARCH with safe fallback to GEORADIUS.
 */
export async function findNearestRiderCandidates(
  lat: number,
  lng: number,
  radiusKm: number,
  limit = 30,
): Promise<GeoCandidate[]> {
  const client = getRedisClient();
  let raw: unknown;

  try {
    raw = await client.call(
      'GEOSEARCH',
      REDIS_KEYS.ridersGeo,
      'FROMLONLAT',
      String(lng),
      String(lat),
      'BYRADIUS',
      String(radiusKm),
      'km',
      'ASC',
      'COUNT',
      String(limit),
      'WITHDIST',
    );
  } catch {
    raw = await client.call(
      'GEORADIUS',
      REDIS_KEYS.ridersGeo,
      String(lng),
      String(lat),
      String(radiusKm),
      'km',
      'WITHDIST',
      'ASC',
      'COUNT',
      String(limit),
    );
  }

  if (!Array.isArray(raw)) return [];

  const candidates: GeoCandidate[] = [];
  for (const entry of raw) {
    if (Array.isArray(entry) && entry.length >= 2) {
      const riderId = String(entry[0]);
      const dist = Number(entry[1]);
      if (riderId && Number.isFinite(dist)) {
        candidates.push({ riderId, distanceKm: Math.round(dist * 100) / 100 });
      }
    }
  }
  return candidates;
}

export interface DispatchOutcome {
  action:
    | 'OFFER_CREATED'
    | 'ALREADY_ASSIGNED'
    | 'OFFER_ALREADY_PENDING'
    | 'NOT_READY'
    | 'LOCKED'
    | 'EXPANDED_RADIUS'
    | 'EXHAUSTED';
  orderId: string;
  offerId?: string;
  riderId?: string;
  radiusKm?: number;
}

/**
 * Core asynchronous dispatch routine executed by BullMQ worker (and directly
 * callable from concurrency integration tests).
 *
 * Protected by:
 *   1. Redis distributed lock per order (SET NX PX)
 *   2. PostgreSQL transaction with row-level lock (SELECT ... FOR UPDATE)
 *   3. Partial unique index on delivery_offers(order_id) WHERE status = 'PENDING'
 *   4. Heartbeat freshness verification (60s window)
 *   5. Capacity check (activeOrderCount < capacity)
 */
export async function dispatchOrder(
  orderId: string,
  attempt = 1,
  radiusKm = env.DISPATCH_INITIAL_RADIUS_KM,
  scheduleJobs = true,
): Promise<DispatchOutcome> {
  const lockKey = REDIS_KEYS.dispatchOrderLock(orderId);
  const lockToken = crypto.randomUUID();
  const acquired = await acquireRedisLock(lockKey, lockToken, 10_000);

  if (!acquired) {
    return { action: 'LOCKED', orderId };
  }

  void incrementMetric('dispatch_jobs_processed');

  try {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: {
        restaurant: { select: { id: true, lat: true, lng: true } },
      },
    });

    if (!order) {
      return { action: 'NOT_READY', orderId };
    }
    if (order.riderId) {
      return { action: 'ALREADY_ASSIGNED', orderId };
    }
    if (order.status !== 'READY') {
      return { action: 'NOT_READY', orderId };
    }

    // Check if an active non-expired offer already exists
    const existingOffer = await prisma.deliveryOffer.findFirst({
      where: {
        orderId,
        status: 'PENDING',
        expiresAt: { gt: new Date() },
      },
      select: { id: true, riderId: true },
    });
    if (existingOffer) {
      return {
        action: 'OFFER_ALREADY_PENDING',
        orderId,
        offerId: existingOffer.id,
        riderId: existingOffer.riderId,
      };
    }

    const client = getRedisClient();
    const excludedKey = REDIS_KEYS.dispatchExcludedRiders(orderId);

    // Search Redis GEO near restaurant
    const geoCandidates = await findNearestRiderCandidates(
      order.restaurant.lat,
      order.restaurant.lng,
      radiusKm,
      40,
    );

    const excludedSet = new Set(await client.smembers(excludedKey));
    const filtered = geoCandidates.filter((c) => !excludedSet.has(c.riderId));

    // Check volatile 60s heartbeat keys in a single Redis pipeline so inactive riders
    // are excluded immediately even between periodic inactivity sweeps.
    let liveCandidates: GeoCandidate[] = [];
    if (filtered.length > 0) {
      const hbPipeline = client.pipeline();
      for (const c of filtered) {
        hbPipeline.exists(REDIS_KEYS.riderHeartbeat(c.riderId));
      }
      const hbResults = await hbPipeline.exec();
      liveCandidates = filtered.filter((_, idx) => {
        const res = hbResults?.[idx];
        return res && !res[0] && Number(res[1]) === 1;
      });
    }

    // Verify real DB status & remaining capacity and pick the best rider
    // (supports 2-order batching with slight preference for lower active load)
    let chosen: { riderId: string; distanceKm: number; activeOrderCount: number } | null = null;
    if (liveCandidates.length > 0) {
      const dbRiders = await prisma.rider.findMany({
        where: {
          id: { in: liveCandidates.map((c) => c.riderId) },
          status: { in: ['AVAILABLE', 'BUSY'] },
        },
        select: { id: true, capacity: true, activeOrderCount: true, status: true },
      });
      const riderMap = new Map(dbRiders.map((r) => [r.id, r]));

      let bestScore = Infinity;
      for (const c of liveCandidates) {
        const r = riderMap.get(c.riderId);
        if (!r || r.status === 'OFFLINE') continue;
        if (r.activeOrderCount >= r.capacity) continue;

        // Surge- and load-aware score: prefers nearest rider, permits batching
        // when rider is right next to restaurant with remaining capacity
        const score = c.distanceKm * (1 + 0.15 * r.activeOrderCount);
        if (score < bestScore) {
          bestScore = score;
          chosen = {
            riderId: c.riderId,
            distanceKm: c.distanceKm,
            activeOrderCount: r.activeOrderCount,
          };
        }
      }
    }

    if (!chosen) {
      const nextRadius = Math.min(
        env.DISPATCH_MAX_RADIUS_KM,
        radiusKm + env.DISPATCH_RADIUS_STEP_KM,
      );

      if (radiusKm < env.DISPATCH_MAX_RADIUS_KM && attempt < env.DISPATCH_MAX_ATTEMPTS) {
        if (scheduleJobs) {
          await enqueueDispatchJob(
            orderId,
            attempt + 1,
            nextRadius,
            'expand_radius',
            500,
          );
        }
        return { action: 'EXPANDED_RADIUS', orderId, radiusKm: nextRadius };
      }

      void incrementMetric('dispatch_exhausted');
      logger.warn('Dispatch exhausted all available riders', {
        orderId,
        attempt,
        radiusKm,
      });
      await publishOrderTrackingEvent(orderId, 'dispatch_rider_unavailable', {
        reason: 'RIDER_UNAVAILABLE',
      });
      return { action: 'EXHAUSTED', orderId, radiusKm };
    }

    // Create delivery offer atomically under row-level order lock
    const expiresAt = new Date(Date.now() + env.DISPATCH_OFFER_TTL_SECONDS * 1000);
    const createdOffer = await prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM "orders" WHERE id = ${orderId}::uuid FOR UPDATE
      `;
      if (locked.length === 0) return null;

      const freshOrder = await tx.order.findUnique({
        where: { id: orderId },
        select: { status: true, riderId: true, surgeMultiplier: true },
      });
      if (!freshOrder || freshOrder.status !== 'READY' || freshOrder.riderId) {
        return null;
      }

      // Guard against duplicate pending offer
      const pending = await tx.deliveryOffer.findFirst({
        where: { orderId, status: 'PENDING' },
        select: { id: true },
      });
      if (pending) {
        return { duplicate: true as const, offerId: pending.id };
      }

      const offer = await tx.deliveryOffer.create({
        data: {
          orderId,
          riderId: chosen!.riderId,
          status: 'PENDING',
          distanceKm: chosen!.distanceKm,
          surgeMultiplier: freshOrder.surgeMultiplier,
          attempt,
          expiresAt,
        },
      });
      return { duplicate: false as const, offer };
    });

    if (!createdOffer) {
      return { action: 'ALREADY_ASSIGNED', orderId };
    }
    if (createdOffer.duplicate) {
      return {
        action: 'OFFER_ALREADY_PENDING',
        orderId,
        offerId: createdOffer.offerId,
      };
    }

    const offer = createdOffer.offer;
    void incrementMetric('offers_created');

    // Track rider as excluded for subsequent retries of this order
    await client.sadd(excludedKey, chosen.riderId);
    await client.expire(excludedKey, 300);

    if (scheduleJobs) {
      const nextRadius = Math.min(
        env.DISPATCH_MAX_RADIUS_KM,
        radiusKm + env.DISPATCH_RADIUS_STEP_KM,
      );
      await enqueueOfferExpiryJob(
        {
          offerId: offer.id,
          orderId,
          riderId: chosen.riderId,
          attempt,
          nextRadiusKm: nextRadius,
        },
        env.DISPATCH_OFFER_TTL_SECONDS,
      );
    }

    logger.info('Created delivery offer', {
      orderId,
      offerId: offer.id,
      riderId: chosen.riderId,
      distanceKm: chosen.distanceKm,
      attempt,
      expiresAt: expiresAt.toISOString(),
    });

    await publishOrderTrackingEvent(orderId, 'offer_created', {
      attempt,
      offer_expires_at: expiresAt.toISOString(),
    });

    return {
      action: 'OFFER_CREATED',
      orderId,
      offerId: offer.id,
      riderId: chosen.riderId,
      radiusKm,
    };
  } catch (err) {
    // Partial unique index violation means another worker just created the active offer
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      return { action: 'OFFER_ALREADY_PENDING', orderId };
    }
    void incrementMetric('dispatch_errors');
    throw err;
  } finally {
    await releaseRedisLock(lockKey, lockToken);
  }
}

/**
 * Handles delayed expiration of a single delivery offer.
 * Completely idempotent: if the offer was already accepted/rejected/cancelled, exits cleanly.
 */
export async function expireDeliveryOffer(
  offerId: string,
  orderId: string,
  riderId: string,
  attempt: number,
  nextRadiusKm: number,
  scheduleNext = true,
): Promise<{ expired: boolean; reason?: string }> {
  const result = await prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM "delivery_offers" WHERE id = ${offerId}::uuid FOR UPDATE
    `;
    if (locked.length === 0) {
      return { expired: false, reason: 'NOT_FOUND' };
    }

    const offer = await tx.deliveryOffer.findUnique({ where: { id: offerId } });
    if (!offer || offer.status !== 'PENDING') {
      return { expired: false, reason: `ALREADY_${offer?.status ?? 'MISSING'}` };
    }

    const now = new Date();
    if (offer.expiresAt.getTime() > now.getTime()) {
      return { expired: false, reason: 'NOT_YET_DUE' };
    }

    await tx.deliveryOffer.update({
      where: { id: offerId },
      data: {
        status: 'EXPIRED',
        respondedAt: now,
      },
    });

    return { expired: true };
  });

  if (!result.expired) {
    return result;
  }

  void incrementMetric('offers_expired');
  const client = getRedisClient();
  await client.sadd(REDIS_KEYS.dispatchExcludedRiders(orderId), riderId);
  await client.expire(REDIS_KEYS.dispatchExcludedRiders(orderId), 300);

  logger.info('Expired delivery offer; scheduling next dispatch attempt', {
    offerId,
    orderId,
    riderId,
    attempt,
  });

  if (scheduleNext && attempt < env.DISPATCH_MAX_ATTEMPTS) {
    await enqueueDispatchJob(orderId, attempt + 1, nextRadiusKm, 'offer_expired', 100);
  }

  return { expired: true };
}

/**
 * Atomically accepts a delivery offer for a rider.
 *
 * Guarantees:
 *   - Expired offers can NEVER be accepted (returns 410 OFFER_EXPIRED)
 *   - Two riders can NEVER be assigned to the same order
 *   - A rider can NEVER exceed their capacity
 *   - Accepting a stale/cancelled offer returns a clear 409 error
 */
export async function acceptDeliveryOffer(
  user: AuthUser,
  riderId: string,
  offerId: string,
) {
  if (user.role !== 'ADMIN' && (user.role !== 'RIDER' || user.riderId !== riderId)) {
    throw AppError.forbidden('You cannot accept offers for another rider', 'FORBIDDEN_RIDER');
  }

  const lockKey = REDIS_KEYS.offerAcceptLock(offerId);
  const lockToken = crypto.randomUUID();
  await acquireRedisLock(lockKey, lockToken, 5000);

  type TxOutcome =
    | { ok: true; assignmentId: string; orderId: string; readyAt: Date | null }
    | { ok: false; error: AppError; shouldEnqueueNext?: boolean; nextOrderId?: string; nextAttempt?: number };

  let outcome: TxOutcome;

  try {
    outcome = await prisma.$transaction(async (tx): Promise<TxOutcome> => {
      // 1. Lock the offer row
      const lockedOffers = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM "delivery_offers" WHERE id = ${offerId}::uuid FOR UPDATE
      `;
      if (lockedOffers.length === 0) {
        return {
          ok: false,
          error: AppError.notFound('Delivery offer not found', 'OFFER_NOT_FOUND'),
        };
      }

      const offer = await tx.deliveryOffer.findUnique({ where: { id: offerId } });
      if (!offer) {
        return {
          ok: false,
          error: AppError.notFound('Delivery offer not found', 'OFFER_NOT_FOUND'),
        };
      }

      if (offer.riderId !== riderId) {
        return {
          ok: false,
          error: AppError.forbidden('This offer belongs to a different rider', 'OFFER_NOT_OWNED'),
        };
      }

      const now = new Date();
      if (offer.status === 'EXPIRED') {
        return {
          ok: false,
          error: AppError.gone('Delivery offer has expired', 'OFFER_EXPIRED'),
        };
      }
      if (offer.status !== 'PENDING') {
        return {
          ok: false,
          error: AppError.conflict(
            `Delivery offer is no longer available (status: ${offer.status})`,
            'OFFER_NOT_PENDING',
          ),
        };
      }

      // Enforce 30-second timeout even if the BullMQ expiry job hasn't run yet!
      if (offer.expiresAt.getTime() <= now.getTime()) {
        await tx.deliveryOffer.update({
          where: { id: offerId },
          data: { status: 'EXPIRED', respondedAt: now },
        });
        return {
          ok: false,
          error: AppError.gone(
            'Delivery offer expired before acceptance',
            'OFFER_EXPIRED',
          ),
          shouldEnqueueNext: true,
          nextOrderId: offer.orderId,
          nextAttempt: offer.attempt + 1,
        };
      }

      // 2. Lock the order row (consistent lock ordering: offer -> order -> rider)
      const lockedOrders = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM "orders" WHERE id = ${offer.orderId}::uuid FOR UPDATE
      `;
      if (lockedOrders.length === 0) {
        return {
          ok: false,
          error: AppError.notFound('Order not found', 'ORDER_NOT_FOUND'),
        };
      }

      const order = await tx.order.findUnique({
        where: { id: offer.orderId },
        select: { id: true, status: true, riderId: true, readyAt: true },
      });
      if (!order || order.status !== 'READY') {
        await tx.deliveryOffer.update({
          where: { id: offerId },
          data: { status: 'CANCELLED', respondedAt: now },
        });
        return {
          ok: false,
          error: AppError.conflict(
            `Order is no longer available for dispatch (status: ${order?.status ?? 'MISSING'})`,
            'ORDER_NOT_DISPATCHABLE',
          ),
        };
      }

      if (order.riderId !== null) {
        await tx.deliveryOffer.update({
          where: { id: offerId },
          data: { status: 'CANCELLED', respondedAt: now },
        });
        return {
          ok: false,
          error: AppError.conflict(
            'Order has already been assigned to another rider',
            'ORDER_ALREADY_ASSIGNED',
          ),
        };
      }

      // 3. Atomic rider capacity check & reservation
      const lockedRiders = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM "riders" WHERE id = ${riderId}::uuid FOR UPDATE
      `;
      if (lockedRiders.length === 0) {
        return {
          ok: false,
          error: AppError.notFound('Rider not found', 'RIDER_NOT_FOUND'),
        };
      }

      const reservedRows = await tx.$executeRaw`
        UPDATE "riders"
        SET
          "active_order_count" = "active_order_count" + 1,
          "status" = CASE
            WHEN "active_order_count" + 1 >= "capacity" THEN 'BUSY'::"RiderStatus"
            ELSE 'AVAILABLE'::"RiderStatus"
          END,
          "version" = "version" + 1,
          "updated_at" = NOW()
        WHERE "id" = ${riderId}::uuid
          AND "active_order_count" < "capacity"
          AND "status" != 'OFFLINE'::"RiderStatus"
      `;

      if (reservedRows === 0) {
        const riderState = await tx.rider.findUnique({
          where: { id: riderId },
          select: { status: true, activeOrderCount: true, capacity: true },
        });
        if (riderState?.status === 'OFFLINE') {
          return {
            ok: false,
            error: AppError.conflict('Offline rider cannot accept offers', 'RIDER_OFFLINE'),
          };
        }
        return {
          ok: false,
          error: AppError.conflict(
            `Rider capacity exhausted (${riderState?.activeOrderCount ?? '?'}/${riderState?.capacity ?? '?'})`,
            'RIDER_CAPACITY_EXHAUSTED',
          ),
        };
      }

      // 4. Atomic conditional order assignment
      const assignedRows = await tx.$executeRaw`
        UPDATE "orders"
        SET
          "rider_id" = ${riderId}::uuid,
          "version" = "version" + 1,
          "updated_at" = NOW()
        WHERE "id" = ${offer.orderId}::uuid
          AND "rider_id" IS NULL
          AND "status" = 'READY'::"OrderStatus"
      `;
      if (assignedRows === 0) {
        throw AppError.conflict(
          'Order was assigned concurrently to another rider',
          'ORDER_ALREADY_ASSIGNED',
        );
      }

      // 5. Create authoritative DispatchAssignment row (unique active index protects invariant)
      const assignment = await tx.dispatchAssignment.create({
        data: {
          orderId: offer.orderId,
          riderId,
          offerId: offer.id,
          status: 'ACTIVE',
          assignedAt: now,
        },
      });

      // 6. Mark this offer ACCEPTED and cancel any competing PENDING offers for the order
      await tx.deliveryOffer.update({
        where: { id: offer.id },
        data: { status: 'ACCEPTED', respondedAt: now },
      });
      await tx.deliveryOffer.updateMany({
        where: {
          orderId: offer.orderId,
          id: { not: offer.id },
          status: 'PENDING',
        },
        data: { status: 'CANCELLED', respondedAt: now },
      });

      // 7. Record audit trail entry
      await tx.orderStatusHistory.create({
        data: {
          orderId: offer.orderId,
          fromStatus: 'READY',
          toStatus: 'READY',
          actorId: user.userId,
          actorRole: user.role,
          reason: 'Rider accepted delivery offer',
          metadata: { rider_id: riderId, offer_id: offer.id, assignment_id: assignment.id },
        },
      });

      return {
        ok: true,
        assignmentId: assignment.id,
        orderId: offer.orderId,
        readyAt: order.readyAt,
      };
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      throw AppError.conflict(
        'Order has already been assigned to another rider',
        'ORDER_ALREADY_ASSIGNED',
      );
    }
    throw err;
  } finally {
    await releaseRedisLock(lockKey, lockToken);
  }

  if (!outcome.ok) {
    if (outcome.error.code === 'OFFER_EXPIRED') {
      void incrementMetric('stale_accept_rejections');
    }
    if (outcome.shouldEnqueueNext && outcome.nextOrderId && outcome.nextAttempt) {
      if (outcome.nextAttempt <= env.DISPATCH_MAX_ATTEMPTS) {
        void enqueueDispatchJob(
          outcome.nextOrderId,
          outcome.nextAttempt,
          env.DISPATCH_INITIAL_RADIUS_KM + env.DISPATCH_RADIUS_STEP_KM,
          'expired_on_accept',
          100,
        );
      }
    }
    throw outcome.error;
  }

  // Post-commit Redis & tracking side effects
  const client = getRedisClient();
  const pipeline = client.pipeline();
  pipeline.sadd(REDIS_KEYS.riderActiveOrders(riderId), outcome.orderId);
  pipeline.del(REDIS_KEYS.dispatchExcludedRiders(outcome.orderId));
  await pipeline.exec();

  void cancelOfferExpiryJob(offerId);
  void incrementMetric('offers_accepted');
  void incrementMetric('assignments_succeeded');

  if (outcome.readyAt) {
    void recordDispatchLatencyMs(Date.now() - outcome.readyAt.getTime());
  }

  await publishOrderTrackingEvent(outcome.orderId, 'rider_assigned', {
    rider_id: riderId,
    assignment_id: outcome.assignmentId,
  });

  return {
    assigned: true,
    assignment_id: outcome.assignmentId,
    order_id: outcome.orderId,
    rider_id: riderId,
    offer_id: offerId,
  };
}

export async function rejectDeliveryOffer(
  user: AuthUser,
  riderId: string,
  offerId: string,
) {
  if (user.role !== 'ADMIN' && (user.role !== 'RIDER' || user.riderId !== riderId)) {
    throw AppError.forbidden('You cannot reject offers for another rider', 'FORBIDDEN_RIDER');
  }

  const offer = await prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM "delivery_offers" WHERE id = ${offerId}::uuid FOR UPDATE
    `;
    if (locked.length === 0) {
      throw AppError.notFound('Delivery offer not found', 'OFFER_NOT_FOUND');
    }
    const current = await tx.deliveryOffer.findUnique({ where: { id: offerId } });
    if (!current || current.riderId !== riderId) {
      throw AppError.forbidden('Offer does not belong to rider', 'OFFER_NOT_OWNED');
    }
    if (current.status !== 'PENDING') {
      throw AppError.conflict(`Offer is already ${current.status}`, 'OFFER_NOT_PENDING');
    }
    return tx.deliveryOffer.update({
      where: { id: offerId },
      data: { status: 'REJECTED', respondedAt: new Date() },
    });
  });

  void incrementMetric('offers_rejected');
  void cancelOfferExpiryJob(offerId);

  const client = getRedisClient();
  await client.sadd(REDIS_KEYS.dispatchExcludedRiders(offer.orderId), riderId);
  await client.expire(REDIS_KEYS.dispatchExcludedRiders(offer.orderId), 300);

  if (offer.attempt < env.DISPATCH_MAX_ATTEMPTS) {
    await enqueueDispatchJob(
      offer.orderId,
      offer.attempt + 1,
      Math.min(env.DISPATCH_MAX_RADIUS_KM, env.DISPATCH_INITIAL_RADIUS_KM + env.DISPATCH_RADIUS_STEP_KM),
      'offer_rejected',
      100,
    );
  }

  return { rejected: true, offer_id: offer.id, order_id: offer.orderId };
}
