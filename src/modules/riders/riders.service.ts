import { RiderStatus } from '@prisma/client';
import { prisma } from '../../infrastructure/database/prisma';
import { getRedisClient } from '../../infrastructure/redis/client';
import { REDIS_KEYS } from '../../infrastructure/redis/keys';
import { env } from '../../config/env';
import { AppError } from '../../common/errors/AppError';
import { AuthUser } from '../../common/middleware/auth';
import { logger } from '../../common/utils/logger';
import { publishRiderLocationToActiveOrders } from '../tracking/tracking.service';
import { incrementMetric } from '../dispatch/dispatch.metrics';
import { UpdateRiderLocationInput } from './riders.schemas';

export function assertRiderOwnerOrAdmin(user: AuthUser, riderId: string): void {
  if (user.role === 'ADMIN') return;
  if (user.role === 'RIDER' && user.riderId === riderId) return;
  throw AppError.forbidden('You do not have access to this rider profile', 'FORBIDDEN_RIDER');
}

/**
 * High-throughput rider GPS ingestion (called every 5s per active rider).
 * Uses a single Redis pipeline and avoids writing to PostgreSQL on every ping.
 * Location snapshots are flushed to PostgreSQL asynchronously in batches.
 */
export async function ingestRiderLocation(
  user: AuthUser,
  riderId: string,
  input: UpdateRiderLocationInput,
) {
  assertRiderOwnerOrAdmin(user, riderId);

  const client = getRedisClient();
  const nowMs = Date.now();
  const metaKey = REDIS_KEYS.riderMeta(riderId);

  // Read cached status/exists to avoid unnecessary DB lookups on every 5s ping
  const cachedStatus = await client.hget(metaKey, 'status');

  // On cold cache or coming back from OFFLINE, verify rider in DB and mark AVAILABLE
  let effectiveStatus: RiderStatus = (cachedStatus as RiderStatus) || 'AVAILABLE';
  if (!cachedStatus || cachedStatus === 'OFFLINE') {
    const rider = await prisma.rider.findUnique({
      where: { id: riderId },
      select: { id: true, status: true, capacity: true, activeOrderCount: true },
    });
    if (!rider) {
      throw AppError.notFound('Rider not found', 'RIDER_NOT_FOUND');
    }

    effectiveStatus =
      rider.activeOrderCount >= rider.capacity ? 'BUSY' : 'AVAILABLE';

    if (rider.status === 'OFFLINE') {
      await prisma.rider.update({
        where: { id: riderId },
        data: {
          status: effectiveStatus,
          currentLat: input.lat,
          currentLng: input.lng,
          lastLocationAt: new Date(nowMs),
        },
      });
    }

    await client.hset(metaKey, {
      status: effectiveStatus,
      capacity: String(rider.capacity),
      activeOrderCount: String(rider.activeOrderCount),
    });
  }

  const pipeline = client.pipeline();
  pipeline.geoadd(REDIS_KEYS.ridersGeo, input.lng, input.lat, riderId);
  pipeline.zadd(REDIS_KEYS.ridersLastSeen, nowMs, riderId);
  pipeline.set(
    REDIS_KEYS.riderHeartbeat(riderId),
    String(nowMs),
    'EX',
    env.RIDER_HEARTBEAT_TTL_SECONDS,
  );
  pipeline.hset(metaKey, {
    lat: String(input.lat),
    lng: String(input.lng),
    ...(input.heading !== undefined ? { heading: String(input.heading) } : {}),
    ...(input.speed_kmh !== undefined ? { speedKmh: String(input.speed_kmh) } : {}),
    lastSeenMs: String(nowMs),
    status: effectiveStatus,
  });
  pipeline.sadd(REDIS_KEYS.ridersDirtyLocations, riderId);
  await pipeline.exec();

  void incrementMetric('location_pings_ingested');
  void publishRiderLocationToActiveOrders(riderId, input.lat, input.lng, nowMs);

  return {
    rider_id: riderId,
    lat: input.lat,
    lng: input.lng,
    status: effectiveStatus,
    recorded_at: new Date(nowMs).toISOString(),
  };
}

export async function getRiderById(user: AuthUser, riderId: string) {
  assertRiderOwnerOrAdmin(user, riderId);
  const rider = await prisma.rider.findUnique({
    where: { id: riderId },
    include: {
      assignments: {
        where: { status: 'ACTIVE' },
        include: { order: { select: { id: true, status: true, restaurantId: true } } },
      },
    },
  });
  if (!rider) {
    throw AppError.notFound('Rider not found', 'RIDER_NOT_FOUND');
  }
  return rider;
}

export async function setRiderAvailability(
  user: AuthUser,
  riderId: string,
  status: 'OFFLINE' | 'AVAILABLE',
) {
  assertRiderOwnerOrAdmin(user, riderId);
  const rider = await prisma.rider.findUnique({ where: { id: riderId } });
  if (!rider) {
    throw AppError.notFound('Rider not found', 'RIDER_NOT_FOUND');
  }

  const client = getRedisClient();
  const nextStatus: RiderStatus =
    status === 'OFFLINE'
      ? 'OFFLINE'
      : rider.activeOrderCount >= rider.capacity
        ? 'BUSY'
        : 'AVAILABLE';

  const updated = await prisma.rider.update({
    where: { id: riderId },
    data: { status: nextStatus },
  });

  if (status === 'OFFLINE') {
    const pipeline = client.pipeline();
    pipeline.zrem(REDIS_KEYS.ridersGeo, riderId);
    pipeline.zrem(REDIS_KEYS.ridersLastSeen, riderId);
    pipeline.del(REDIS_KEYS.riderHeartbeat(riderId));
    pipeline.hset(REDIS_KEYS.riderMeta(riderId), { status: 'OFFLINE' });
    await pipeline.exec();
  } else {
    const pipeline = client.pipeline();
    pipeline.hset(REDIS_KEYS.riderMeta(riderId), {
      status: nextStatus,
      capacity: String(updated.capacity),
      activeOrderCount: String(updated.activeOrderCount),
    });
    if (updated.currentLat !== null && updated.currentLng !== null) {
      const nowMs = Date.now();
      pipeline.geoadd(REDIS_KEYS.ridersGeo, updated.currentLng, updated.currentLat, riderId);
      pipeline.zadd(REDIS_KEYS.ridersLastSeen, nowMs, riderId);
      pipeline.set(
        REDIS_KEYS.riderHeartbeat(riderId),
        String(nowMs),
        'EX',
        env.RIDER_HEARTBEAT_TTL_SECONDS,
      );
    }
    await pipeline.exec();
  }

  return updated;
}

/**
 * Exact contract for GET /api/riders/:id/offers:
 * { "offers": [ { "offer_id": "uuid", "order_id": "uuid" } ] }
 */
export async function getActiveRiderOffers(user: AuthUser, riderId: string) {
  assertRiderOwnerOrAdmin(user, riderId);
  const now = new Date();
  const offers = await prisma.deliveryOffer.findMany({
    where: {
      riderId,
      status: 'PENDING',
      expiresAt: { gt: now },
    },
    select: {
      id: true,
      orderId: true,
    },
    orderBy: { createdAt: 'desc' },
  });

  return {
    offers: offers.map((o) => ({
      offer_id: o.id,
      order_id: o.orderId,
    })),
  };
}

/**
 * Marks riders inactive for > RIDER_HEARTBEAT_TTL_SECONDS (60s) as OFFLINE
 * and removes them from the Redis GEO search index.
 */
export async function sweepInactiveRiders(): Promise<number> {
  const client = getRedisClient();
  const cutoffMs = Date.now() - env.RIDER_HEARTBEAT_TTL_SECONDS * 1000;

  const staleRiderIds = await client.zrangebyscore(
    REDIS_KEYS.ridersLastSeen,
    '-inf',
    cutoffMs,
    'LIMIT',
    0,
    500,
  );
  if (staleRiderIds.length === 0) return 0;

  const pipeline = client.pipeline();
  pipeline.zrem(REDIS_KEYS.ridersGeo, ...staleRiderIds);
  pipeline.zrem(REDIS_KEYS.ridersLastSeen, ...staleRiderIds);
  for (const id of staleRiderIds) {
    pipeline.del(REDIS_KEYS.riderHeartbeat(id));
    pipeline.hset(REDIS_KEYS.riderMeta(id), { status: 'OFFLINE' });
  }
  await pipeline.exec();

  await prisma.rider.updateMany({
    where: {
      id: { in: staleRiderIds },
      status: { not: 'OFFLINE' },
    },
    data: { status: 'OFFLINE' },
  });

  logger.info('Marked inactive riders OFFLINE', { count: staleRiderIds.length });
  return staleRiderIds.length;
}

/**
 * Periodically flushes dirty rider coordinates from Redis to PostgreSQL
 * in batches instead of writing on every 5-second location ping.
 */
export async function flushDirtyRiderLocations(batchSize = 200): Promise<number> {
  const client = getRedisClient();
  const popped = await client.spop(REDIS_KEYS.ridersDirtyLocations, batchSize);
  const riderIds = Array.isArray(popped) ? popped : popped ? [popped] : [];
  if (riderIds.length === 0) return 0;

  const pipeline = client.pipeline();
  for (const id of riderIds) {
    pipeline.hmget(
      REDIS_KEYS.riderMeta(id),
      'lat',
      'lng',
      'heading',
      'speedKmh',
      'lastSeenMs',
    );
  }
  const results = await pipeline.exec();
  if (!results) return 0;

  const historyRows: Array<{
    riderId: string;
    lat: number;
    lng: number;
    heading: number | null;
    speedKmh: number | null;
    recordedAt: Date;
  }> = [];

  for (let i = 0; i < riderIds.length; i++) {
    const [err, raw] = results[i];
    if (err || !Array.isArray(raw)) continue;
    const lat = Number(raw[0]);
    const lng = Number(raw[1]);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;

    const heading = raw[2] !== null && raw[2] !== undefined ? Number(raw[2]) : null;
    const speedKmh = raw[3] !== null && raw[3] !== undefined ? Number(raw[3]) : null;
    const seenMs = raw[4] !== null && raw[4] !== undefined ? Number(raw[4]) : Date.now();

    historyRows.push({
      riderId: riderIds[i],
      lat,
      lng,
      heading: heading !== null && Number.isFinite(heading) ? heading : null,
      speedKmh: speedKmh !== null && Number.isFinite(speedKmh) ? speedKmh : null,
      recordedAt: new Date(Number.isFinite(seenMs) ? seenMs : Date.now()),
    });
  }

  if (historyRows.length === 0) return 0;

  await prisma.riderLocation.createMany({ data: historyRows });

  // Batch update latest location snapshot on riders table
  await Promise.allSettled(
    historyRows.map((row) =>
      prisma.rider.updateMany({
        where: { id: row.riderId },
        data: {
          currentLat: row.lat,
          currentLng: row.lng,
          lastLocationAt: row.recordedAt,
        },
      }),
    ),
  );

  return historyRows.length;
}

/**
 * Recovery helper executed on server/worker startup to rebuild Redis GEO and
 * active order fanout sets from PostgreSQL after a Redis restart.
 */
export async function hydrateRedisFromDatabase(): Promise<number> {
  const cutoff = new Date(Date.now() - env.RIDER_HEARTBEAT_TTL_SECONDS * 1000);
  const activeRiders = await prisma.rider.findMany({
    where: {
      status: { not: 'OFFLINE' },
      currentLat: { not: null },
      currentLng: { not: null },
      lastLocationAt: { gte: cutoff },
    },
    select: {
      id: true,
      status: true,
      capacity: true,
      activeOrderCount: true,
      currentLat: true,
      currentLng: true,
      lastLocationAt: true,
    },
  });

  if (activeRiders.length > 0) {
    const client = getRedisClient();
    const pipeline = client.pipeline();
    const nowMs = Date.now();

    for (const rider of activeRiders) {
      if (rider.currentLat === null || rider.currentLng === null) continue;
      const seenMs = rider.lastLocationAt?.getTime() ?? nowMs;
      const remainingSec = Math.max(
        1,
        Math.ceil((seenMs + env.RIDER_HEARTBEAT_TTL_SECONDS * 1000 - nowMs) / 1000),
      );
      pipeline.geoadd(REDIS_KEYS.ridersGeo, rider.currentLng, rider.currentLat, rider.id);
      pipeline.zadd(REDIS_KEYS.ridersLastSeen, seenMs, rider.id);
      pipeline.set(REDIS_KEYS.riderHeartbeat(rider.id), String(seenMs), 'EX', remainingSec);
      pipeline.hset(REDIS_KEYS.riderMeta(rider.id), {
        lat: String(rider.currentLat),
        lng: String(rider.currentLng),
        lastSeenMs: String(seenMs),
        status: rider.status,
        capacity: String(rider.capacity),
        activeOrderCount: String(rider.activeOrderCount),
      });
    }
    await pipeline.exec();
  }

  // Re-hydrate rider -> active orders fanout sets for SSE tracking
  const activeAssignments = await prisma.dispatchAssignment.findMany({
    where: { status: 'ACTIVE' },
    select: { riderId: true, orderId: true },
  });
  if (activeAssignments.length > 0) {
    const client = getRedisClient();
    const pipeline = client.pipeline();
    for (const a of activeAssignments) {
      pipeline.sadd(REDIS_KEYS.riderActiveOrders(a.riderId), a.orderId);
    }
    await pipeline.exec();
  }

  logger.info('Hydrated Redis from PostgreSQL', {
    riders: activeRiders.length,
    activeAssignments: activeAssignments.length,
  });
  return activeRiders.length;
}
