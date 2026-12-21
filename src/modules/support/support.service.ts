import { env } from '../../config/env';
import { AppError } from '../../common/errors/AppError';
import { AuthUser } from '../../common/middleware/auth';
import { logger } from '../../common/utils/logger';
import {
  DelayCategory,
  gatherOrderSupportContext,
  OrderSupportContext,
} from './support.tools';
import { SupportAskInput } from './support.schemas';

export interface SupportAnswerResponse {
  order_id: string;
  answer: string;
  status: string;
  eta_minutes: number | null;
  rider_location: { lat: number; lng: number; last_location_at: string | null } | null;
  delay_category: DelayCategory | null;
  grounded: true;
  provider: 'openai' | 'deterministic';
  facts: {
    payment_status: string | null;
    rider_assigned: boolean;
    rider_name: string | null;
    offer_attempts: number;
    expired_offers: number;
  };
}

function buildDeterministicAnswer(ctx: OrderSupportContext, question: string): string {
  const lowerQ = question.toLowerCase();
  const isAskingLate =
    lowerQ.includes('late') ||
    lowerQ.includes('delay') ||
    lowerQ.includes('why') ||
    lowerQ.includes('long') ||
    lowerQ.includes('slow');

  const parts: string[] = [];
  parts.push(`Your order (${ctx.orderId}) from ${ctx.restaurantName} is currently ${ctx.status}.`);

  if (ctx.status === 'PLACED') {
    parts.push(
      ctx.paymentStatus === 'SUCCEEDED'
        ? 'Payment has succeeded and the restaurant will accept your order shortly.'
        : `Payment status is ${ctx.paymentStatus ?? 'unavailable'}. The restaurant cannot accept the order until payment succeeds.`,
    );
  } else if (ctx.status === 'ACCEPTED') {
    parts.push('The restaurant has accepted your order and is preparing it.');
  } else if (ctx.status === 'READY') {
    if (ctx.rider) {
      parts.push(`Your order is ready for pickup and assigned to rider ${ctx.rider.name}.`);
    } else {
      parts.push(
        `Your order is ready at the restaurant, but no rider is currently assigned yet (${ctx.offerStats.pendingCount} pending offer(s), ${ctx.offerStats.expiredCount} expired).`,
      );
    }
  } else if (ctx.status === 'PICKED_UP') {
    parts.push(
      ctx.rider
        ? `Rider ${ctx.rider.name} has picked up your order and is on the way.`
        : 'Your order has been picked up, though rider details are currently unavailable.',
    );
  } else if (ctx.status === 'DELIVERED') {
    parts.push(
      ctx.deliveredAt
        ? `Your order was delivered at ${ctx.deliveredAt.toISOString()}.`
        : 'Your order has been marked as delivered.',
    );
  } else if (ctx.status === 'CANCELLED') {
    parts.push(
      ctx.cancellationReason
        ? `Your order was cancelled (${ctx.cancellationReason}).`
        : 'Your order was cancelled.',
    );
  }

  if (ctx.rider) {
    if (ctx.rider.lat !== null && ctx.rider.lng !== null) {
      parts.push(
        `Last known rider coordinates: (${ctx.rider.lat.toFixed(5)}, ${ctx.rider.lng.toFixed(5)})` +
          (ctx.rider.lastLocationAt ? ` as of ${ctx.rider.lastLocationAt}.` : '.'),
      );
    } else {
      parts.push('Live rider location coordinates are currently unavailable.');
    }
  } else if (ctx.status !== 'DELIVERED' && ctx.status !== 'CANCELLED') {
    parts.push('Rider location is unavailable because no rider has been assigned yet.');
  }

  if (ctx.etaMinutes !== null) {
    parts.push(`Estimated time to delivery: approximately ${ctx.etaMinutes} minute(s).`);
  } else if (ctx.status !== 'CANCELLED') {
    parts.push('ETA is currently unavailable.');
  }

  if (isAskingLate || ctx.delayCategory) {
    if (ctx.delayCategory && ctx.delaySummary) {
      parts.push(`Delay assessment [${ctx.delayCategory}]: ${ctx.delaySummary}`);
    } else if (isAskingLate) {
      parts.push('No abnormal delay is currently detected from your order timeline.');
    }
  }

  return parts.join(' ');
}

async function generateOpenAIAnswer(
  ctx: OrderSupportContext,
  question: string,
): Promise<string | null> {
  if (!env.OPENAI_API_KEY) return null;

  const factualContext = {
    order_id: ctx.orderId,
    status: ctx.status,
    payment_status: ctx.paymentStatus,
    restaurant_name: ctx.restaurantName,
    rider_assigned: Boolean(ctx.rider),
    rider_name: ctx.rider?.name ?? null,
    rider_location:
      ctx.rider && ctx.rider.lat !== null && ctx.rider.lng !== null
        ? { lat: ctx.rider.lat, lng: ctx.rider.lng, last_location_at: ctx.rider.lastLocationAt }
        : null,
    eta_minutes: ctx.etaMinutes,
    eta_basis: ctx.etaBasis,
    offer_attempts: ctx.offerStats.totalAttempts,
    expired_offers: ctx.offerStats.expiredCount,
    rejected_offers: ctx.offerStats.rejectedCount,
    pending_offers: ctx.offerStats.pendingCount,
    delay_category: ctx.delayCategory,
    delay_summary: ctx.delaySummary,
  };

  try {
    const response = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.OPENAI_API_KEY}`,
      },
      body: JSON.stringify({
        model: env.OPENAI_MODEL,
        temperature: 0.1,
        max_tokens: 250,
        messages: [
          {
            role: 'system',
            content:
              'You are Tomato customer support. Answer the customer using ONLY the verified JSON tool facts below. ' +
              'NEVER invent statuses, rider locations, ETAs, or delay causes. If a field is null, state explicitly that the information is unavailable. Keep responses concise and helpful.\n\n' +
              `VERIFIED_ORDER_FACTS=${JSON.stringify(factualContext)}`,
          },
          { role: 'user', content: question },
        ],
      }),
      signal: AbortSignal.timeout(8000),
    });

    if (!response.ok) {
      logger.warn('OpenAI support request failed; falling back to deterministic answer', {
        status: response.status,
      });
      return null;
    }

    const body = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const text = body.choices?.[0]?.message?.content?.trim();
    return text || null;
  } catch (err) {
    logger.warn('OpenAI support request threw; falling back to deterministic answer', {
      err: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

export async function askCustomerSupport(
  user: AuthUser,
  input: SupportAskInput,
): Promise<SupportAnswerResponse> {
  const orderId = (input.order_id ?? input.orderId)!;
  const ctx = await gatherOrderSupportContext(orderId);

  if (!ctx) {
    throw AppError.notFound('Order not found', 'ORDER_NOT_FOUND');
  }

  // Strictly verify customer ownership (admins permitted for ops)
  if (user.role !== 'ADMIN') {
    if (user.role !== 'CUSTOMER' || user.customerId !== ctx.customerId) {
      throw AppError.forbidden(
        'You can only ask support about your own orders',
        'FORBIDDEN_ORDER_ACCESS',
      );
    }
  }

  const llmAnswer = await generateOpenAIAnswer(ctx, input.question);
  const answer = llmAnswer ?? buildDeterministicAnswer(ctx, input.question);

  // If user explicitly asks why it's late and order is delayed with no specific category, mark UNKNOWN
  const lowerQ = input.question.toLowerCase();
  const delayCategory: DelayCategory | null =
    ctx.delayCategory ??
    (lowerQ.includes('late') && ctx.status !== 'DELIVERED' && ctx.status !== 'CANCELLED'
      ? 'UNKNOWN'
      : null);

  return {
    order_id: ctx.orderId,
    answer,
    status: ctx.status,
    eta_minutes: ctx.etaMinutes,
    rider_location:
      ctx.rider && ctx.rider.lat !== null && ctx.rider.lng !== null
        ? {
            lat: ctx.rider.lat,
            lng: ctx.rider.lng,
            last_location_at: ctx.rider.lastLocationAt,
          }
        : null,
    delay_category: delayCategory,
    grounded: true,
    provider: llmAnswer ? 'openai' : 'deterministic',
    facts: {
      payment_status: ctx.paymentStatus,
      rider_assigned: Boolean(ctx.rider),
      rider_name: ctx.rider?.name ?? null,
      offer_attempts: ctx.offerStats.totalAttempts,
      expired_offers: ctx.offerStats.expiredCount,
    },
  };
}
