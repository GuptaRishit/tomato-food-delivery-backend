import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../common/utils/asyncHandler';
import { authenticateSSE } from '../../common/middleware/auth';
import { validate } from '../../common/middleware/validate';
import { AppError } from '../../common/errors/AppError';
import { prisma } from '../../infrastructure/database/prisma';
import { subscribeChannel } from '../../infrastructure/redis/client';
import { REDIS_KEYS } from '../../infrastructure/redis/keys';
import { env } from '../../config/env';
import { assertOrderReadAccess } from '../orders/orders.service';
import { buildOrderTrackingSnapshot } from './tracking.service';

export const trackingRouter = Router();

const trackParamsSchema = z.object({
  id: z.string().uuid(),
});

trackingRouter.get(
  '/:id/track',
  authenticateSSE,
  validate({ params: trackParamsSchema }),
  asyncHandler(async (req, res) => {
    const orderId = req.params.id as string;

    const order = await prisma.order.findUnique({
      where: { id: orderId },
      select: { id: true, customerId: true, restaurantId: true, riderId: true, status: true },
    });
    if (!order) {
      throw AppError.notFound('Order not found', 'ORDER_NOT_FOUND');
    }

    // Never expose another customer's order information
    assertOrderReadAccess(req.user!, order);

    // Configure SSE headers
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    let eventCounter = Number(req.header('Last-Event-ID')) || 0;
    let closed = false;

    const sendEvent = (eventName: string, data: unknown) => {
      if (closed || res.writableEnded) return;
      eventCounter += 1;
      res.write(`id: ${eventCounter}\n`);
      res.write(`event: ${eventName}\n`);
      res.write(`data: ${JSON.stringify(data)}\n\n`);
    };

    // Tell browser EventSource to reconnect after 3s on disconnect
    res.write('retry: 3000\n\n');

    // Subscribe BEFORE sending initial snapshot so no intermediate event is missed
    const channel = REDIS_KEYS.orderTrackingChannel(orderId);
    const unsubscribe = await subscribeChannel(channel, (rawMessage) => {
      try {
        const payload = JSON.parse(rawMessage) as { event?: string };
        sendEvent(payload.event ?? 'update', payload);
      } catch {
        sendEvent('update', { raw: rawMessage });
      }
    });

    // Send immediate initial state snapshot
    const snapshot = await buildOrderTrackingSnapshot(orderId, 'snapshot');
    if (snapshot) {
      sendEvent('snapshot', snapshot);
    }

    // Heartbeat comment keeps proxies & load balancers from dropping idle streams
    const heartbeat = setInterval(() => {
      if (closed || res.writableEnded) return;
      res.write(`: heartbeat ${new Date().toISOString()}\n\n`);
    }, env.SSE_HEARTBEAT_INTERVAL_MS);

    const cleanup = async () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      await unsubscribe();
      if (!res.writableEnded) {
        res.end();
      }
    };

    req.on('close', () => {
      void cleanup();
    });
    res.on('error', () => {
      void cleanup();
    });
  }),
);
