import { prisma } from '../../infrastructure/database/prisma';
import { getRedisClient, publishEvent } from '../../infrastructure/redis/client';
import { REDIS_KEYS } from '../../infrastructure/redis/keys';
import { calculateEta } from '../../common/utils/geo';

export interface TrackingSnapshot {
  order_id: string;
  event: string;
  status: string;
  rider: {
    id: string;
    name: string;
    phone: string | null;
    lat: number | null;
    lng: number | null;
    last_location_at: string | null;
  } | null;
  rider_lat: number | null;
  rider_lng: number | null;
  eta_minutes: number | null;
  eta_basis: string;
  distance_km: {
    rider_to_restaurant_km: number | null;
    restaurant_to_customer_km: number;
    total_km: number | null;
  };
  restaurant: {
    id: string;
    name: string;
    lat: number;
    lng: number;
  };
  timestamps: {
    created_at: string;
    accepted_at: string | null;
    ready_at: string | null;
    picked_up_at: string | null;
    delivered_at: string | null;
    cancelled_at: string | null;
  };
  timestamp: string;
}

export async function getLiveRiderCoordinates(
  riderId: string,
  fallbackLat: number | null,
  fallbackLng: number | null,
  fallbackTime: Date | null,
): Promise<{ lat: number | null; lng: number | null; lastLocationAt: string | null }> {
  try {
    const meta = await getRedisClient().hmget(
      REDIS_KEYS.riderMeta(riderId),
      'lat',
      'lng',
      'lastSeenMs',
    );
    const lat = meta[0] !== null ? Number(meta[0]) : NaN;
    const lng = meta[1] !== null ? Number(meta[1]) : NaN;
    const seenMs = meta[2] !== null ? Number(meta[2]) : NaN;
    if (Number.isFinite(lat) && Number.isFinite(lng)) {
      return {
        lat,
        lng,
        lastLocationAt: Number.isFinite(seenMs) ? new Date(seenMs).toISOString() : fallbackTime?.toISOString() ?? null,
      };
    }
  } catch {
    // Fall back to last persisted PostgreSQL coordinates
  }
  return {
    lat: fallbackLat,
    lng: fallbackLng,
    lastLocationAt: fallbackTime?.toISOString() ?? null,
  };
}

export async function buildOrderTrackingSnapshot(
  orderId: string,
  event = 'snapshot',
): Promise<TrackingSnapshot | null> {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      restaurant: { select: { id: true, name: true, lat: true, lng: true } },
      rider: {
        select: {
          id: true,
          name: true,
          phone: true,
          currentLat: true,
          currentLng: true,
          lastLocationAt: true,
        },
      },
    },
  });

  if (!order) return null;

  let riderPayload: TrackingSnapshot['rider'] = null;
  let riderLat: number | null = null;
  let riderLng: number | null = null;

  if (order.rider) {
    const live = await getLiveRiderCoordinates(
      order.rider.id,
      order.rider.currentLat,
      order.rider.currentLng,
      order.rider.lastLocationAt,
    );
    riderLat = live.lat;
    riderLng = live.lng;
    riderPayload = {
      id: order.rider.id,
      name: order.rider.name,
      phone: order.rider.phone,
      lat: live.lat,
      lng: live.lng,
      last_location_at: live.lastLocationAt,
    };
  }

  let prepMinutesRemaining = 0;
  if (order.status === 'PLACED' || order.status === 'ACCEPTED') {
    const elapsedMin = order.acceptedAt
      ? (Date.now() - order.acceptedAt.getTime()) / 60_000
      : 0;
    prepMinutesRemaining = Math.max(0, order.estimatedPrepMinutes - elapsedMin);
  }

  const eta = calculateEta({
    orderStatus: order.status,
    restaurantLat: order.restaurant.lat,
    restaurantLng: order.restaurant.lng,
    customerLat: order.deliveryLat,
    customerLng: order.deliveryLng,
    riderLat,
    riderLng,
    prepMinutesRemaining,
    surgeMultiplier: order.surgeMultiplier,
  });

  return {
    order_id: order.id,
    event,
    status: order.status,
    rider: riderPayload,
    rider_lat: riderLat,
    rider_lng: riderLng,
    eta_minutes: eta.etaMinutes,
    eta_basis: eta.basis,
    distance_km: {
      rider_to_restaurant_km: eta.riderToRestaurantKm,
      restaurant_to_customer_km: eta.restaurantToCustomerKm,
      total_km: eta.totalDistanceKm,
    },
    restaurant: order.restaurant,
    timestamps: {
      created_at: order.createdAt.toISOString(),
      accepted_at: order.acceptedAt?.toISOString() ?? null,
      ready_at: order.readyAt?.toISOString() ?? null,
      picked_up_at: order.pickedUpAt?.toISOString() ?? null,
      delivered_at: order.deliveredAt?.toISOString() ?? null,
      cancelled_at: order.cancelledAt?.toISOString() ?? null,
    },
    timestamp: new Date().toISOString(),
  };
}

export async function publishOrderTrackingEvent(
  orderId: string,
  event: string,
  extra?: Record<string, unknown>,
): Promise<void> {
  const snapshot = await buildOrderTrackingSnapshot(orderId, event);
  if (!snapshot) return;
  await publishEvent(REDIS_KEYS.orderTrackingChannel(orderId), {
    ...snapshot,
    ...(extra ?? {}),
  });
}

export async function publishRiderLocationToActiveOrders(
  riderId: string,
  lat: number,
  lng: number,
  recordedAtMs: number,
): Promise<void> {
  const client = getRedisClient();
  const activeOrderIds = await client.smembers(REDIS_KEYS.riderActiveOrders(riderId));
  if (activeOrderIds.length === 0) return;

  await Promise.allSettled(
    activeOrderIds.map((orderId) =>
      publishOrderTrackingEvent(orderId, 'rider_location', {
        rider_lat: lat,
        rider_lng: lng,
        recorded_at: new Date(recordedAtMs).toISOString(),
      }),
    ),
  );
}
