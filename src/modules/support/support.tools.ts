import { prisma } from '../../infrastructure/database/prisma';
import { calculateEta } from '../../common/utils/geo';
import { getLiveRiderCoordinates } from '../tracking/tracking.service';

export type DelayCategory =
  | 'RESTAURANT_PREPARATION_DELAY'
  | 'RIDER_UNAVAILABLE'
  | 'RIDER_DELAY'
  | 'TRAFFIC_DELAY'
  | 'WEATHER_DELAY'
  | 'PAYMENT_DELAY'
  | 'UNKNOWN';

export interface OrderSupportContext {
  orderId: string;
  customerId: string;
  status: string;
  total: number;
  paymentStatus: string | null;
  restaurantName: string;
  restaurantLat: number;
  restaurantLng: number;
  deliveryLat: number;
  deliveryLng: number;
  estimatedPrepMinutes: number;
  surgeMultiplier: number;
  createdAt: Date;
  acceptedAt: Date | null;
  readyAt: Date | null;
  pickedUpAt: Date | null;
  deliveredAt: Date | null;
  cancelledAt: Date | null;
  cancellationReason: string | null;
  rider: {
    id: string;
    name: string;
    phone: string | null;
    lat: number | null;
    lng: number | null;
    lastLocationAt: string | null;
  } | null;
  etaMinutes: number | null;
  etaBasis: string;
  riderToRestaurantKm: number | null;
  restaurantToCustomerKm: number;
  offerStats: {
    totalAttempts: number;
    expiredCount: number;
    rejectedCount: number;
    pendingCount: number;
  };
  delayCategory: DelayCategory | null;
  delaySummary: string | null;
}

/**
 * Tool 1: Fetches authoritative order status and payment state from PostgreSQL.
 */
export async function toolGetOrderStatus(orderId: string) {
  return prisma.order.findUnique({
    where: { id: orderId },
    include: {
      payment: true,
      restaurant: { select: { name: true, lat: true, lng: true, avgPrepMinutes: true } },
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
      offers: { select: { status: true } },
    },
  });
}

/**
 * Tool 2: Fetches live rider coordinates (Redis first, PostgreSQL fallback).
 * Returns null explicitly if no rider or location is available.
 */
export async function toolGetAssignedRiderLocation(rider: {
  id: string;
  name: string;
  phone: string | null;
  currentLat: number | null;
  currentLng: number | null;
  lastLocationAt: Date | null;
} | null) {
  if (!rider) return null;
  const live = await getLiveRiderCoordinates(
    rider.id,
    rider.currentLat,
    rider.currentLng,
    rider.lastLocationAt,
  );
  return {
    id: rider.id,
    name: rider.name,
    phone: rider.phone,
    lat: live.lat,
    lng: live.lng,
    lastLocationAt: live.lastLocationAt,
  };
}

/**
 * Tool 3: Deterministic delay classifier for operations & grounded customer answers.
 */
export function classifyDelayReason(ctx: {
  status: string;
  paymentStatus: string | null;
  estimatedPrepMinutes: number;
  surgeMultiplier: number;
  createdAt: Date;
  acceptedAt: Date | null;
  readyAt: Date | null;
  pickedUpAt: Date | null;
  hasRider: boolean;
  offerStats: { expiredCount: number; rejectedCount: number; pendingCount: number };
  riderLastLocationAt: string | null;
  nowMs?: number;
}): { category: DelayCategory | null; summary: string | null } {
  const nowMs = ctx.nowMs ?? Date.now();

  if (ctx.status === 'DELIVERED' || ctx.status === 'CANCELLED') {
    return { category: null, summary: null };
  }

  if (ctx.status === 'PLACED' && ctx.paymentStatus !== 'SUCCEEDED') {
    const waitingMin = Math.floor((nowMs - ctx.createdAt.getTime()) / 60_000);
    if (ctx.paymentStatus === 'FAILED' || waitingMin >= 2) {
      return {
        category: 'PAYMENT_DELAY',
        summary: `Payment is currently ${ctx.paymentStatus ?? 'PENDING'} (waiting ${waitingMin} min). The restaurant can only accept the order after payment succeeds.`,
      };
    }
    return { category: null, summary: null };
  }

  if (ctx.status === 'ACCEPTED') {
    const elapsedMin = ctx.acceptedAt
      ? Math.floor((nowMs - ctx.acceptedAt.getTime()) / 60_000)
      : 0;
    if (elapsedMin > ctx.estimatedPrepMinutes) {
      return {
        category: 'RESTAURANT_PREPARATION_DELAY',
        summary: `The restaurant has been preparing the order for ${elapsedMin} min, which exceeds the estimated ${ctx.estimatedPrepMinutes} min prep time.`,
      };
    }
    return { category: null, summary: null };
  }

  if (ctx.status === 'READY' && !ctx.hasRider) {
    const waitingMin = ctx.readyAt
      ? Math.floor((nowMs - ctx.readyAt.getTime()) / 60_000)
      : 0;
    if (waitingMin >= 1 || ctx.offerStats.expiredCount > 0 || ctx.offerStats.rejectedCount > 0) {
      return {
        category: 'RIDER_UNAVAILABLE',
        summary: `Order has been ready for ${waitingMin} min and is waiting for a rider. Delivery offers expired: ${ctx.offerStats.expiredCount}, rejected: ${ctx.offerStats.rejectedCount}, pending: ${ctx.offerStats.pendingCount}.`,
      };
    }
    return { category: null, summary: null };
  }

  if (ctx.status === 'READY' && ctx.hasRider) {
    const waitingMin = ctx.readyAt
      ? Math.floor((nowMs - ctx.readyAt.getTime()) / 60_000)
      : 0;
    if (ctx.riderLastLocationAt) {
      const staleSec = (nowMs - new Date(ctx.riderLastLocationAt).getTime()) / 1000;
      if (staleSec > 120) {
        return {
          category: 'RIDER_DELAY',
          summary: `Assigned rider's location has not updated for ${Math.round(staleSec / 60)} min.`,
        };
      }
    }
    if (waitingMin >= 10) {
      return {
        category: ctx.surgeMultiplier >= 1.25 ? 'TRAFFIC_DELAY' : 'RIDER_DELAY',
        summary: `A rider is assigned, and pickup has taken ${waitingMin} min since the order became ready.`,
      };
    }
    return { category: null, summary: null };
  }

  if (ctx.status === 'PICKED_UP') {
    const transitMin = ctx.pickedUpAt
      ? Math.floor((nowMs - ctx.pickedUpAt.getTime()) / 60_000)
      : 0;
    if (ctx.surgeMultiplier >= 1.25 && transitMin >= 15) {
      return {
        category: 'TRAFFIC_DELAY',
        summary: `High demand/traffic conditions are active (surge ${ctx.surgeMultiplier}x) and transit has taken ${transitMin} min.`,
      };
    }
    if (transitMin >= 25) {
      return {
        category: 'TRAFFIC_DELAY',
        summary: `Order has been in transit for ${transitMin} min.`,
      };
    }
    return { category: null, summary: null };
  }

  return {
    category: 'UNKNOWN',
    summary: 'Unable to determine a specific delay reason from available order records.',
  };
}

export async function gatherOrderSupportContext(orderId: string): Promise<OrderSupportContext | null> {
  const order = await toolGetOrderStatus(orderId);
  if (!order) return null;

  const rider = await toolGetAssignedRiderLocation(order.rider);
  const prepMinutesRemaining =
    order.status === 'PLACED' || order.status === 'ACCEPTED'
      ? Math.max(
          0,
          order.estimatedPrepMinutes -
            (order.acceptedAt ? (Date.now() - order.acceptedAt.getTime()) / 60_000 : 0),
        )
      : 0;

  const eta = calculateEta({
    orderStatus: order.status,
    restaurantLat: order.restaurant.lat,
    restaurantLng: order.restaurant.lng,
    customerLat: order.deliveryLat,
    customerLng: order.deliveryLng,
    riderLat: rider?.lat ?? null,
    riderLng: rider?.lng ?? null,
    prepMinutesRemaining,
    surgeMultiplier: order.surgeMultiplier,
  });

  const offerStats = {
    totalAttempts: order.offers.length,
    expiredCount: order.offers.filter((o) => o.status === 'EXPIRED').length,
    rejectedCount: order.offers.filter((o) => o.status === 'REJECTED').length,
    pendingCount: order.offers.filter((o) => o.status === 'PENDING').length,
  };

  const delay = classifyDelayReason({
    status: order.status,
    paymentStatus: order.payment?.status ?? null,
    estimatedPrepMinutes: order.estimatedPrepMinutes,
    surgeMultiplier: order.surgeMultiplier,
    createdAt: order.createdAt,
    acceptedAt: order.acceptedAt,
    readyAt: order.readyAt,
    pickedUpAt: order.pickedUpAt,
    hasRider: Boolean(rider),
    offerStats,
    riderLastLocationAt: rider?.lastLocationAt ?? null,
  });

  return {
    orderId: order.id,
    customerId: order.customerId,
    status: order.status,
    total: order.total,
    paymentStatus: order.payment?.status ?? null,
    restaurantName: order.restaurant.name,
    restaurantLat: order.restaurant.lat,
    restaurantLng: order.restaurant.lng,
    deliveryLat: order.deliveryLat,
    deliveryLng: order.deliveryLng,
    estimatedPrepMinutes: order.estimatedPrepMinutes,
    surgeMultiplier: order.surgeMultiplier,
    createdAt: order.createdAt,
    acceptedAt: order.acceptedAt,
    readyAt: order.readyAt,
    pickedUpAt: order.pickedUpAt,
    deliveredAt: order.deliveredAt,
    cancelledAt: order.cancelledAt,
    cancellationReason: order.cancellationReason,
    rider,
    etaMinutes: eta.etaMinutes,
    etaBasis: eta.basis,
    riderToRestaurantKm: eta.riderToRestaurantKm,
    restaurantToCustomerKm: eta.restaurantToCustomerKm,
    offerStats,
    delayCategory: delay.category,
    delaySummary: delay.summary,
  };
}
