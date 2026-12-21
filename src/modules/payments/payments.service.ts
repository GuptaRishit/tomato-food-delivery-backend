import { Prisma } from '@prisma/client';
import { prisma } from '../../infrastructure/database/prisma';
import { env } from '../../config/env';
import { AppError } from '../../common/errors/AppError';
import { verifyWebhookSignature } from '../../common/utils/crypto';
import { logger } from '../../common/utils/logger';
import { publishOrderTrackingEvent } from '../tracking/tracking.service';
import { PaymentWebhookPayload } from './payments.schemas';

const AMOUNT_EPSILON = 0.01;

export interface WebhookProcessResult {
  received: boolean;
  duplicate: boolean;
  event_id: string;
  order_id: string;
  order_status?: string;
  payment_status?: string;
}

export async function processPaymentWebhook(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  payload: PaymentWebhookPayload,
): Promise<WebhookProcessResult> {
  // 1. Verify HMAC-SHA256 signature and timestamp freshness against exact raw bytes
  const sigCheck = verifyWebhookSignature(
    env.PAYMENT_WEBHOOK_SECRET,
    rawBody,
    signatureHeader,
    env.PAYMENT_WEBHOOK_TOLERANCE_SECONDS,
  );

  if (!sigCheck.valid) {
    logger.warn('Rejected payment webhook due to signature check', {
      eventId: payload.id,
      reason: sigCheck.reason,
    });
    const message =
      sigCheck.reason === 'STALE_TIMESTAMP'
        ? 'Webhook timestamp is outside the allowed tolerance window'
        : 'Invalid webhook signature';
    throw AppError.unauthorized(message, `WEBHOOK_${sigCheck.reason}`);
  }

  // Mask signature before persisting for auditability
  const redactedSig = signatureHeader ? `t=${sigCheck.timestamp},v1=verified` : 'none';

  // 2. Execute idempotent webhook processing inside a PostgreSQL transaction
  let trackingOrderId: string | null = null;
  let trackingEvent: string | null = null;

  try {
    const result = await prisma.$transaction(async (tx) => {
      // Replay & idempotency guard backed by UNIQUE constraint on webhook_events.event_id
      const existingEvent = await tx.webhookEvent.findUnique({
        where: { eventId: payload.id },
      });
      if (existingEvent) {
        return {
          received: true,
          duplicate: true,
          event_id: payload.id,
          order_id: payload.data.order_id,
        };
      }

      // Insert event claim first so concurrent duplicate deliveries serialize on unique index
      await tx.webhookEvent.create({
        data: {
          eventId: payload.id,
          eventType: payload.type,
          payload: payload as unknown as Prisma.InputJsonValue,
          signature: redactedSig,
          status: 'RECEIVED',
        },
      });

      // Lock order row to prevent races with concurrent cancellation or manual status updates
      const locked = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM "orders" WHERE id = ${payload.data.order_id}::uuid FOR UPDATE
      `;
      if (locked.length === 0) {
        await tx.webhookEvent.update({
          where: { eventId: payload.id },
          data: {
            status: 'FAILED',
            errorMessage: 'Order not found',
            processedAt: new Date(),
          },
        });
        throw AppError.notFound('Order referenced by webhook not found', 'ORDER_NOT_FOUND');
      }

      const order = await tx.order.findUnique({
        where: { id: payload.data.order_id },
        include: { payment: true },
      });
      if (!order) {
        throw AppError.notFound('Order referenced by webhook not found', 'ORDER_NOT_FOUND');
      }

      // Verify exact payment amount against server-calculated order total
      if (Math.abs(payload.data.amount - order.total) > AMOUNT_EPSILON) {
        await tx.webhookEvent.update({
          where: { eventId: payload.id },
          data: {
            status: 'FAILED',
            errorMessage: `Amount mismatch: expected ${order.total}, received ${payload.data.amount}`,
            processedAt: new Date(),
          },
        });
        throw AppError.unprocessable(
          `Payment amount (${payload.data.amount}) does not match order total (${order.total})`,
          'PAYMENT_AMOUNT_MISMATCH',
        );
      }

      const now = new Date();

      if (payload.type === 'payment.succeeded') {
        // Ensure idempotency even if a DIFFERENT event id arrives for an already-paid order
        if (order.payment?.status === 'SUCCEEDED') {
          await tx.webhookEvent.update({
            where: { eventId: payload.id },
            data: { status: 'IGNORED', errorMessage: 'Order already paid', processedAt: now },
          });
          return {
            received: true,
            duplicate: true,
            event_id: payload.id,
            order_id: order.id,
            order_status: order.status,
            payment_status: 'SUCCEEDED',
          };
        }

        if (order.payment) {
          await tx.payment.update({
            where: { id: order.payment.id },
            data: {
              status: 'SUCCEEDED',
              providerEventId: payload.id,
              providerRef: payload.data.provider_ref ?? null,
              paidAt: now,
            },
          });
        } else {
          await tx.payment.create({
            data: {
              orderId: order.id,
              amount: order.total,
              currency: payload.data.currency ?? 'INR',
              status: 'SUCCEEDED',
              providerEventId: payload.id,
              providerRef: payload.data.provider_ref ?? null,
              paidAt: now,
            },
          });
        }

        let newOrderStatus = order.status;
        if (order.status === 'PLACED') {
          await tx.order.update({
            where: { id: order.id },
            data: {
              status: 'ACCEPTED',
              acceptedAt: now,
              version: { increment: 1 },
              statusHistory: {
                create: {
                  fromStatus: 'PLACED',
                  toStatus: 'ACCEPTED',
                  actorId: 'payment_webhook',
                  actorRole: 'SYSTEM',
                  reason: `Payment succeeded (event ${payload.id})`,
                },
              },
            },
          });
          newOrderStatus = 'ACCEPTED';
          trackingOrderId = order.id;
          trackingEvent = 'payment_succeeded';
        }

        await tx.webhookEvent.update({
          where: { eventId: payload.id },
          data: { status: 'PROCESSED', processedAt: now },
        });

        return {
          received: true,
          duplicate: false,
          event_id: payload.id,
          order_id: order.id,
          order_status: newOrderStatus,
          payment_status: 'SUCCEEDED',
        };
      }

      if (payload.type === 'payment.failed') {
        if (order.payment && order.payment.status !== 'SUCCEEDED') {
          await tx.payment.update({
            where: { id: order.payment.id },
            data: {
              status: 'FAILED',
              providerEventId: payload.id,
            },
          });
        }
        await tx.webhookEvent.update({
          where: { eventId: payload.id },
          data: { status: 'PROCESSED', processedAt: now },
        });
        trackingOrderId = order.id;
        trackingEvent = 'payment_failed';

        return {
          received: true,
          duplicate: false,
          event_id: payload.id,
          order_id: order.id,
          order_status: order.status,
          payment_status: 'FAILED',
        };
      }

      // Unhandled webhook event types are acknowledged cleanly as IGNORED
      await tx.webhookEvent.update({
        where: { eventId: payload.id },
        data: {
          status: 'IGNORED',
          errorMessage: `Unhandled event type: ${payload.type}`,
          processedAt: now,
        },
      });
      return {
        received: true,
        duplicate: false,
        event_id: payload.id,
        order_id: order.id,
        order_status: order.status,
      };
    });

    if (trackingOrderId && trackingEvent) {
      await publishOrderTrackingEvent(trackingOrderId, trackingEvent);
    }

    return result;
  } catch (err) {
    // Handle concurrent duplicate event_id racing at the unique index level
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      return {
        received: true,
        duplicate: true,
        event_id: payload.id,
        order_id: payload.data.order_id,
      };
    }
    throw err;
  }
}
