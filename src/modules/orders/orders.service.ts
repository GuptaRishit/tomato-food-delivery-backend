import { OrderStatus, Prisma } from '@prisma/client';
import { prisma } from '../../infrastructure/database/prisma';
import { AppError } from '../../common/errors/AppError';
import { AuthUser } from '../../common/middleware/auth';
import { round2 } from '../../common/utils/geo';
import { enqueueDispatchJob } from '../../infrastructure/queue/queues';
import { getRedisClient } from '../../infrastructure/redis/client';
import { REDIS_KEYS } from '../../infrastructure/redis/keys';
import { logger } from '../../common/utils/logger';
import { env } from '../../config/env';
import { publishOrderTrackingEvent } from '../tracking/tracking.service';
import { assertLegalTransition, isCancellableByRole } from './orders.stateMachine';
import { CreateOrderInput, UpdateOrderStatusInput } from './orders.schemas';

const orderInclude = {
  items: true,
  payment: true,
  restaurant: {
    select: { id: true, name: true, address: true, lat: true, lng: true, avgPrepMinutes: true },
  },
  rider: {
    select: {
      id: true,
      name: true,
      phone: true,
      status: true,
      currentLat: true,
      currentLng: true,
      lastLocationAt: true,
    },
  },
  statusHistory: { orderBy: { createdAt: 'asc' as const } },
} satisfies Prisma.OrderInclude;

export type OrderWithRelations = Prisma.OrderGetPayload<{ include: typeof orderInclude }>;

export function serializeOrder(order: OrderWithRelations) {
  return {
    id: order.id,
    status: order.status,
    total: Number(round2(order.total)),
    subtotal: Number(round2(order.subtotal)),
    delivery_fee: Number(round2(order.deliveryFee)),
    surge_multiplier: order.surgeMultiplier,
    customer_id: order.customerId,
    restaurant_id: order.restaurantId,
    rider_id: order.riderId,
    idempotency_key: order.idempotencyKey,
    delivery_lat: order.deliveryLat,
    delivery_lng: order.deliveryLng,
    delivery_address: order.deliveryAddress,
    notes: order.notes,
    items: order.items.map((item) => ({
      id: item.id,
      menu_item_id: item.menuItemId,
      name: item.name,
      unit_price: Number(round2(item.unitPrice)),
      quantity: item.quantity,
      line_total: Number(round2(item.lineTotal)),
    })),
    payment: order.payment
      ? {
          id: order.payment.id,
          status: order.payment.status,
          amount: Number(round2(order.payment.amount)),
          currency: order.payment.currency,
          paid_at: order.payment.paidAt?.toISOString() ?? null,
        }
      : null,
    restaurant: order.restaurant,
    rider: order.rider
      ? {
          id: order.rider.id,
          name: order.rider.name,
          phone: order.rider.phone,
          status: order.rider.status,
          lat: order.rider.currentLat,
          lng: order.rider.currentLng,
          last_location_at: order.rider.lastLocationAt?.toISOString() ?? null,
        }
      : null,
    timestamps: {
      created_at: order.createdAt.toISOString(),
      accepted_at: order.acceptedAt?.toISOString() ?? null,
      ready_at: order.readyAt?.toISOString() ?? null,
      picked_up_at: order.pickedUpAt?.toISOString() ?? null,
      delivered_at: order.deliveredAt?.toISOString() ?? null,
      cancelled_at: order.cancelledAt?.toISOString() ?? null,
    },
    cancellation_reason: order.cancellationReason,
    status_history: order.statusHistory.map((h) => ({
      id: h.id,
      from_status: h.fromStatus,
      to_status: h.toStatus,
      actor_id: h.actorId,
      actor_role: h.actorRole,
      reason: h.reason,
      created_at: h.createdAt.toISOString(),
    })),
  };
}

export async function computeCurrentSurgeMultiplier(): Promise<number> {
  try {
    const [activeReadyOrders, onlineRiders] = await Promise.all([
      prisma.order.count({ where: { status: 'READY', riderId: null } }),
      getRedisClient().zcard(REDIS_KEYS.ridersGeo),
    ]);
    if (onlineRiders <= 0) return activeReadyOrders > 0 ? 1.5 : 1.0;
    const ratio = activeReadyOrders / onlineRiders;
    if (ratio >= env.SURGE_DEMAND_THRESHOLD * 2) return 1.5;
    if (ratio >= env.SURGE_DEMAND_THRESHOLD) return 1.25;
    return 1.0;
  } catch {
    return 1.0;
  }
}

export async function createOrder(
  user: AuthUser,
  input: CreateOrderInput,
  idempotencyKey?: string,
) {
  const restaurantId = (input.restaurant_id ?? input.restaurantId)!;

  let customerId = user.customerId;
  if (user.role === 'ADMIN' && input.customer_id) {
    customerId = input.customer_id;
  }
  if (!customerId) {
    throw AppError.forbidden('Only customer accounts can place orders', 'CUSTOMER_REQUIRED');
  }

  const normalizedKey = idempotencyKey?.trim() || undefined;
  if (normalizedKey) {
    const existing = await prisma.order.findUnique({
      where: {
        customerId_idempotencyKey: {
          customerId,
          idempotencyKey: normalizedKey,
        },
      },
      include: orderInclude,
    });
    if (existing) {
      return { order: serializeOrder(existing), idempotentReplay: true };
    }
  }

  const [customer, restaurant] = await Promise.all([
    prisma.customer.findUnique({ where: { id: customerId } }),
    prisma.restaurant.findUnique({ where: { id: restaurantId } }),
  ]);

  if (!customer) {
    throw AppError.notFound('Customer profile not found', 'CUSTOMER_NOT_FOUND');
  }
  if (!restaurant) {
    throw AppError.notFound('Restaurant not found', 'RESTAURANT_NOT_FOUND');
  }
  if (!restaurant.isOpen) {
    throw AppError.conflict('Restaurant is currently closed', 'RESTAURANT_CLOSED');
  }

  const requestedItems = input.items.map((i) => ({
    menuItemId: (i.menu_item_id ?? i.menuItemId)!,
    quantity: i.quantity,
  }));
  const menuItemIds = [...new Set(requestedItems.map((i) => i.menuItemId))];

  const menuItems = await prisma.menuItem.findMany({
    where: {
      id: { in: menuItemIds },
      restaurantId,
    },
  });

  const menuMap = new Map(menuItems.map((m) => [m.id, m]));
  let subtotal = 0;
  const orderItemsData: Array<{
    menuItemId: string;
    name: string;
    unitPrice: number;
    quantity: number;
    lineTotal: number;
  }> = [];

  for (const reqItem of requestedItems) {
    const dbItem = menuMap.get(reqItem.menuItemId);
    if (!dbItem) {
      throw AppError.badRequest(
        `Menu item ${reqItem.menuItemId} does not belong to restaurant ${restaurantId}`,
        'INVALID_MENU_ITEM',
      );
    }
    if (!dbItem.isAvailable) {
      throw AppError.conflict(
        `Menu item "${dbItem.name}" is currently unavailable`,
        'MENU_ITEM_UNAVAILABLE',
      );
    }
    // Always compute price strictly on the server from DB values
    const unitPrice = round2(dbItem.price);
    const lineTotal = round2(unitPrice * reqItem.quantity);
    subtotal = round2(subtotal + lineTotal);
    orderItemsData.push({
      menuItemId: dbItem.id,
      name: dbItem.name,
      unitPrice,
      quantity: reqItem.quantity,
      lineTotal,
    });
  }

  const deliveryFee = 0;
  const surgeMultiplier = await computeCurrentSurgeMultiplier();
  const total = round2(subtotal + deliveryFee);

  const deliveryLat = input.delivery_lat ?? customer.defaultLat ?? restaurant.lat;
  const deliveryLng = input.delivery_lng ?? customer.defaultLng ?? restaurant.lng;
  const deliveryAddress = input.delivery_address ?? customer.defaultAddress ?? null;

  try {
    const created = await prisma.$transaction(async (tx) => {
      const order = await tx.order.create({
        data: {
          customerId: customer.id,
          restaurantId: restaurant.id,
          idempotencyKey: normalizedKey ?? null,
          status: 'PLACED',
          subtotal,
          deliveryFee,
          surgeMultiplier,
          total,
          deliveryLat,
          deliveryLng,
          deliveryAddress,
          notes: input.notes ?? null,
          estimatedPrepMinutes: restaurant.avgPrepMinutes,
          items: {
            create: orderItemsData,
          },
          payment: {
            create: {
              amount: total,
              currency: 'INR',
              status: 'PENDING',
            },
          },
          statusHistory: {
            create: {
              fromStatus: null,
              toStatus: 'PLACED',
              actorId: user.userId,
              actorRole: user.role,
              reason: 'Order placed by customer',
            },
          },
        },
        include: orderInclude,
      });
      return order;
    });

    await publishOrderTrackingEvent(created.id, 'order_created');
    return { order: serializeOrder(created), idempotentReplay: false };
  } catch (err) {
    // Handle concurrent duplicate creation with the same Idempotency-Key safely
    if (
      normalizedKey &&
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === 'P2002'
    ) {
      const existing = await prisma.order.findUnique({
        where: {
          customerId_idempotencyKey: {
            customerId: customer.id,
            idempotencyKey: normalizedKey,
          },
        },
        include: orderInclude,
      });
      if (existing) {
        return { order: serializeOrder(existing), idempotentReplay: true };
      }
    }
    throw err;
  }
}

export function assertOrderReadAccess(
  user: AuthUser,
  order: { customerId: string; restaurantId: string; riderId: string | null },
): void {
  if (user.role === 'ADMIN') return;
  if (user.role === 'CUSTOMER' && user.customerId === order.customerId) return;
  if (user.role === 'RESTAURANT' && user.restaurantId === order.restaurantId) return;
  if (user.role === 'RIDER' && user.riderId && user.riderId === order.riderId) return;
  throw AppError.forbidden('You do not have access to this order', 'FORBIDDEN_ORDER_ACCESS');
}

export async function getOrderById(user: AuthUser, orderId: string) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: orderInclude,
  });
  if (!order) {
    throw AppError.notFound('Order not found', 'ORDER_NOT_FOUND');
  }
  assertOrderReadAccess(user, order);
  return serializeOrder(order);
}

export async function updateOrderStatus(
  user: AuthUser,
  orderId: string,
  input: UpdateOrderStatusInput,
) {
  const targetStatus = input.status as OrderStatus;
  let shouldEnqueueDispatch = false;
  let releasedRiderId: string | null = null;

  const updated = await prisma.$transaction(async (tx) => {
    // Lock the order row to serialize concurrent status updates
    const lockedRows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM "orders" WHERE id = ${orderId}::uuid FOR UPDATE
    `;
    if (lockedRows.length === 0) {
      throw AppError.notFound('Order not found', 'ORDER_NOT_FOUND');
    }

    const order = await tx.order.findUnique({
      where: { id: orderId },
      include: { payment: true },
    });
    if (!order) {
      throw AppError.notFound('Order not found', 'ORDER_NOT_FOUND');
    }

    // Ownership & role authorization per transition
    if (targetStatus === 'CANCELLED') {
      assertOrderReadAccess(user, order);
      if (!isCancellableByRole(order.status, user.role)) {
        throw AppError.conflict(
          `Role ${user.role} cannot cancel an order in status ${order.status}`,
          'ORDER_NOT_CANCELLABLE',
        );
      }
    } else if (targetStatus === 'ACCEPTED' || targetStatus === 'READY') {
      if (user.role !== 'ADMIN' && (user.role !== 'RESTAURANT' || user.restaurantId !== order.restaurantId)) {
        throw AppError.forbidden(
          'Only the owning restaurant or an admin can mark an order ACCEPTED or READY',
          'FORBIDDEN_STATUS_TRANSITION',
        );
      }
    } else if (targetStatus === 'PICKED_UP') {
      const isAssignedRider = user.role === 'RIDER' && user.riderId === order.riderId;
      const isRestaurant = user.role === 'RESTAURANT' && user.restaurantId === order.restaurantId;
      if (user.role !== 'ADMIN' && !isAssignedRider && !isRestaurant) {
        throw AppError.forbidden(
          'Only the assigned rider, restaurant, or admin can mark an order PICKED_UP',
          'FORBIDDEN_STATUS_TRANSITION',
        );
      }
    } else if (targetStatus === 'DELIVERED') {
      const isAssignedRider = user.role === 'RIDER' && user.riderId === order.riderId;
      if (user.role !== 'ADMIN' && !isAssignedRider) {
        throw AppError.forbidden(
          'Only the assigned rider or an admin can mark an order DELIVERED',
          'FORBIDDEN_STATUS_TRANSITION',
        );
      }
    }

    assertLegalTransition(order.status, targetStatus);

    // Crucial business rule: order MUST NOT be accepted before successful payment
    if (targetStatus === 'ACCEPTED') {
      if (!order.payment || order.payment.status !== 'SUCCEEDED') {
        throw AppError.conflict(
          'Order cannot be accepted before payment has succeeded',
          'PAYMENT_REQUIRED',
        );
      }
    }

    if (targetStatus === 'PICKED_UP' && !order.riderId) {
      throw AppError.conflict(
        'Cannot mark order PICKED_UP before a rider is assigned',
        'RIDER_NOT_ASSIGNED',
      );
    }

    const now = new Date();
    const updateData: Prisma.OrderUpdateInput = {
      status: targetStatus,
      version: { increment: 1 },
    };

    if (targetStatus === 'ACCEPTED') updateData.acceptedAt = now;
    if (targetStatus === 'READY') {
      updateData.readyAt = now;
      shouldEnqueueDispatch = true;
    }
    if (targetStatus === 'PICKED_UP') updateData.pickedUpAt = now;
    if (targetStatus === 'DELIVERED') updateData.deliveredAt = now;
    if (targetStatus === 'CANCELLED') {
      updateData.cancelledAt = now;
      updateData.cancellationReason = input.reason ?? `Cancelled by ${user.role}`;
    }

    // Release rider capacity atomically when order completes or cancels
    if ((targetStatus === 'DELIVERED' || targetStatus === 'CANCELLED') && order.riderId) {
      releasedRiderId = order.riderId;
      await tx.dispatchAssignment.updateMany({
        where: { orderId: order.id, status: 'ACTIVE' },
        data: {
          status: targetStatus === 'DELIVERED' ? 'COMPLETED' : 'CANCELLED',
          completedAt: now,
        },
      });

      const decremented = await tx.$executeRaw`
        UPDATE "riders"
        SET
          "active_order_count" = GREATEST("active_order_count" - 1, 0),
          "status" = CASE
            WHEN "status" = 'OFFLINE' THEN 'OFFLINE'::"RiderStatus"
            ELSE 'AVAILABLE'::"RiderStatus"
          END,
          "version" = "version" + 1,
          "updated_at" = NOW()
        WHERE "id" = ${order.riderId}::uuid
      `;
      if (decremented === 0) {
        logger.warn('Expected rider row when releasing capacity', {
          orderId: order.id,
          riderId: order.riderId,
        });
      }
    }

    if (targetStatus === 'CANCELLED') {
      await tx.deliveryOffer.updateMany({
        where: { orderId: order.id, status: 'PENDING' },
        data: { status: 'CANCELLED', respondedAt: now },
      });
    }

    const updatedOrder = await tx.order.update({
      where: { id: order.id },
      data: {
        ...updateData,
        statusHistory: {
          create: {
            fromStatus: order.status,
            toStatus: targetStatus,
            actorId: user.userId,
            actorRole: user.role,
            reason: input.reason ?? null,
          },
        },
      },
      include: orderInclude,
    });

    return updatedOrder;
  });

  // Side effects run strictly AFTER transaction commits
  if (releasedRiderId) {
    try {
      await getRedisClient().srem(REDIS_KEYS.riderActiveOrders(releasedRiderId), orderId);
    } catch {
      // Non-fatal Redis cleanup
    }
  }

  if (shouldEnqueueDispatch) {
    await enqueueDispatchJob(updated.id, 1, env.DISPATCH_INITIAL_RADIUS_KM, 'order_ready');
    logger.info('Enqueued dispatch job for READY order', { orderId: updated.id });
  }

  await publishOrderTrackingEvent(updated.id, `order_${targetStatus.toLowerCase()}`);

  return serializeOrder(updated);
}
