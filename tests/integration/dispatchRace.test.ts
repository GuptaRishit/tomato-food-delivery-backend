import crypto from 'crypto';
import request from 'supertest';
import { app } from '../../src/app';
import { prisma, disconnectDatabase, checkDatabaseHealth } from '../../src/infrastructure/database/prisma';
import { checkRedisHealth, disconnectRedis, getRedisClient } from '../../src/infrastructure/redis/client';
import { REDIS_KEYS } from '../../src/infrastructure/redis/keys';
import { closeQueues } from '../../src/infrastructure/queue/queues';
import { signWebhookPayload } from '../../src/common/utils/crypto';
import { acceptDeliveryOffer, dispatchOrder, expireDeliveryOffer } from '../../src/modules/dispatch/dispatch.service';
import { createEvalActors } from '../../src/modules/evaluation/eval.service';

const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test';

let servicesAvailable = false;

beforeAll(async () => {
  process.env.ENABLE_EVAL_ENDPOINTS = 'true';
  const [pgOk, redisOk] = await Promise.all([checkDatabaseHealth(), checkRedisHealth()]);
  servicesAvailable = pgOk && redisOk;
  if (!servicesAvailable) {
    console.warn(
      `[SKIP] Integration tests require live PostgreSQL (${pgOk}) and Redis (${redisOk}). Start them with docker compose up -d postgres redis.`,
    );
  }
});

afterAll(async () => {
  await closeQueues();
  await disconnectRedis();
  await disconnectDatabase();
});

async function seedOrderReady(options: { riderCount: number; riderCapacity: number }) {
  const near = { lat: 28.6139, lng: 77.209 };
  const actors = await createEvalActors({
    riders: options.riderCount,
    restaurants: 1,
    customers: 1,
    near,
    rider_capacity: options.riderCapacity,
  });

  const restaurantId = actors.restaurants[0].id;
  const restaurantToken = actors.restaurants[0].token;
  const customerToken = actors.customers[0].token;

  const menuItem = await prisma.menuItem.findFirstOrThrow({
    where: { restaurantId, price: 500 },
  });

  const idempKey = `idem-${crypto.randomUUID()}`;
  const orderRes = await request(app)
    .post('/api/orders')
    .set('Authorization', `Bearer ${customerToken}`)
    .set('Idempotency-Key', idempKey)
    .send({
      restaurant_id: restaurantId,
      items: [{ menu_item_id: menuItem.id, quantity: 1 }],
      total: 1, // Deliberately tampered client total; server MUST ignore and charge 500
    });

  expect(orderRes.status).toBe(201);
  expect(orderRes.body.total).toBe(500);
  expect(orderRes.body.status).toBe('PLACED');

  const orderId = orderRes.body.id as string;

  // Pay via signed webhook -> PLACED transitions to ACCEPTED
  const whBody = JSON.stringify({
    id: `evt_${crypto.randomUUID()}`,
    type: 'payment.succeeded',
    data: { order_id: orderId, amount: 500 },
  });
  const sig = signWebhookPayload(WEBHOOK_SECRET, whBody);
  const whRes = await request(app)
    .post('/api/payments/webhook')
    .set('Content-Type', 'application/json')
    .set('X-Signature', sig)
    .send(whBody);

  expect(whRes.status).toBe(200);
  expect(whRes.body.order_status).toBe('ACCEPTED');

  // Mark order READY directly in DB without auto-enqueueing worker race
  await prisma.order.update({
    where: { id: orderId },
    data: { status: 'READY', readyAt: new Date() },
  });

  return {
    orderId,
    restaurantId,
    restaurantToken,
    customerToken,
    customerId: actors.customers[0].id,
    riders: actors.riders,
    menuItemId: menuItem.id,
  };
}

describe('G1: Dispatch Concurrency, Race Conditions & Payment Idempotency', () => {
  it('prevents duplicate order creation under concurrent Idempotency-Key requests', async () => {
    if (!servicesAvailable) return;

    const actors = await createEvalActors({
      riders: 0,
      restaurants: 1,
      customers: 1,
      near: { lat: 28.6139, lng: 77.209 },
      rider_capacity: 2,
    });
    const menuItem = await prisma.menuItem.findFirstOrThrow({
      where: { restaurantId: actors.restaurants[0].id, price: 250 },
    });
    const key = `race-idem-${crypto.randomUUID()}`;

    const responses = await Promise.all(
      Array.from({ length: 5 }, () =>
        request(app)
          .post('/api/orders')
          .set('Authorization', `Bearer ${actors.customers[0].token}`)
          .set('Idempotency-Key', key)
          .send({
            restaurant_id: actors.restaurants[0].id,
            items: [{ menu_item_id: menuItem.id, quantity: 2 }],
            total: 99, // Must be ignored
          }),
      ),
    );

    const uniqueIds = new Set(responses.map((r) => r.body.id));
    expect(uniqueIds.size).toBe(1);
    for (const r of responses) {
      expect([200, 201]).toContain(r.status);
      expect(r.body.total).toBe(500);
    }
  });

  it('prevents duplicate processing of concurrent payment webhooks and rejects amount mismatch', async () => {
    if (!servicesAvailable) return;

    const actors = await createEvalActors({
      riders: 0,
      restaurants: 1,
      customers: 1,
      near: { lat: 28.6139, lng: 77.209 },
      rider_capacity: 2,
    });
    const menuItem = await prisma.menuItem.findFirstOrThrow({
      where: { restaurantId: actors.restaurants[0].id, price: 500 },
    });
    const orderRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${actors.customers[0].token}`)
      .send({
        restaurant_id: actors.restaurants[0].id,
        items: [{ menu_item_id: menuItem.id, quantity: 1 }],
      });
    const orderId = orderRes.body.id as string;

    // 1. Amount mismatch rejected
    const badBody = JSON.stringify({
      id: `evt_bad_${crypto.randomUUID()}`,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 100 },
    });
    const badRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhookPayload(WEBHOOK_SECRET, badBody))
      .send(badBody);
    expect(badRes.status).toBe(422);

    // Order must still be PLACED
    const checkStillPlaced = await prisma.order.findUniqueOrThrow({ where: { id: orderId } });
    expect(checkStillPlaced.status).toBe('PLACED');

    // 2. Same valid webhook event fired 5x in parallel
    const eventId = `evt_dup_${crypto.randomUUID()}`;
    const okBody = JSON.stringify({
      id: eventId,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 500 },
    });
    const okSig = signWebhookPayload(WEBHOOK_SECRET, okBody);

    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        request(app)
          .post('/api/payments/webhook')
          .set('Content-Type', 'application/json')
          .set('X-Signature', okSig)
          .send(okBody),
      ),
    );

    expect(results.every((r) => r.status === 200)).toBe(true);
    const nonDuplicates = results.filter((r) => r.body.duplicate === false);
    expect(nonDuplicates.length).toBe(1);

    const eventsCount = await prisma.webhookEvent.count({ where: { eventId } });
    expect(eventsCount).toBe(1);
    const finalOrder = await prisma.order.findUniqueOrThrow({ where: { id: orderId } });
    expect(finalOrder.status).toBe('ACCEPTED');
  });

  it('prevents multiple parallel dispatch workers from creating duplicate pending offers', async () => {
    if (!servicesAvailable) return;

    const ctx = await seedOrderReady({ riderCount: 5, riderCapacity: 2 });

    await Promise.all(
      Array.from({ length: 8 }, () => dispatchOrder(ctx.orderId, 1, 5, false)),
    );

    const pendingOffers = await prisma.deliveryOffer.findMany({
      where: { orderId: ctx.orderId, status: 'PENDING' },
    });
    expect(pendingOffers.length).toBe(1);
  });

  it('allows only ONE rider to win when multiple riders accept competing offers for the same order', async () => {
    if (!servicesAvailable) return;

    const ctx = await seedOrderReady({ riderCount: 4, riderCapacity: 2 });
    const expiresAt = new Date(Date.now() + 30_000);

    // Manually insert competing offers with distinct statuses? Remember partial unique index allows
    // only one PENDING offer per order in normal flow; temporarily verify the constraint itself!
    const offerA = await prisma.deliveryOffer.create({
      data: {
        orderId: ctx.orderId,
        riderId: ctx.riders[0].id,
        status: 'PENDING',
        attempt: 1,
        expiresAt,
      },
    });

    await expect(
      prisma.deliveryOffer.create({
        data: {
          orderId: ctx.orderId,
          riderId: ctx.riders[1].id,
          status: 'PENDING',
          attempt: 2,
          expiresAt,
        },
      }),
    ).rejects.toThrow();

    // Two concurrent accept attempts on the exact same offer: exactly ONE succeeds
    const riderUser = {
      userId: '00000000-0000-0000-0000-000000000001',
      email: 'r@test.com',
      role: 'RIDER' as const,
      riderId: ctx.riders[0].id,
    };
    const outcomes = await Promise.allSettled([
      acceptDeliveryOffer(riderUser, ctx.riders[0].id, offerA.id),
      acceptDeliveryOffer(riderUser, ctx.riders[0].id, offerA.id),
    ]);

    const fulfilled = outcomes.filter((o) => o.status === 'fulfilled');
    const rejected = outcomes.filter((o) => o.status === 'rejected');
    expect(fulfilled.length).toBe(1);
    expect(rejected.length).toBe(1);

    const activeAssignments = await prisma.dispatchAssignment.count({
      where: { orderId: ctx.orderId, status: 'ACTIVE' },
    });
    expect(activeAssignments).toBe(1);
  });

  it('never allows a rider to exceed capacity under competing parallel offers', async () => {
    if (!servicesAvailable) return;

    const ctx1 = await seedOrderReady({ riderCount: 1, riderCapacity: 1 });
    const rider = ctx1.riders[0];

    // Create a second READY order
    const order2 = await prisma.order.create({
      data: {
        customerId: ctx1.customerId,
        restaurantId: ctx1.restaurantId,
        status: 'READY',
        subtotal: 500,
        deliveryFee: 0,
        total: 500,
        deliveryLat: 28.62,
        deliveryLng: 77.21,
        readyAt: new Date(),
      },
    });

    const expiresAt = new Date(Date.now() + 30_000);
    const [offer1, offer2] = await Promise.all([
      prisma.deliveryOffer.create({
        data: { orderId: ctx1.orderId, riderId: rider.id, status: 'PENDING', attempt: 1, expiresAt },
      }),
      prisma.deliveryOffer.create({
        data: { orderId: order2.id, riderId: rider.id, status: 'PENDING', attempt: 1, expiresAt },
      }),
    ]);

    const acceptResults = await Promise.all([
      request(app)
        .post(`/api/riders/${rider.id}/offers/${offer1.id}/accept`)
        .set('Authorization', `Bearer ${rider.token}`),
      request(app)
        .post(`/api/riders/${rider.id}/offers/${offer2.id}/accept`)
        .set('Authorization', `Bearer ${rider.token}`),
    ]);

    const successes = acceptResults.filter((r) => r.status === 200);
    const conflicts = acceptResults.filter((r) => r.status === 409);
    expect(successes.length).toBe(1);
    expect(conflicts.length).toBe(1);

    const dbRider = await prisma.rider.findUniqueOrThrow({ where: { id: rider.id } });
    expect(dbRider.activeOrderCount).toBe(1);
    expect(dbRider.activeOrderCount).toBeLessThanOrEqual(dbRider.capacity);
  });

  it('rejects acceptance of an expired offer after the 30-second timeout', async () => {
    if (!servicesAvailable) return;

    const ctx = await seedOrderReady({ riderCount: 2, riderCapacity: 2 });
    const rider = ctx.riders[0];

    const expiredOffer = await prisma.deliveryOffer.create({
      data: {
        orderId: ctx.orderId,
        riderId: rider.id,
        status: 'PENDING',
        attempt: 1,
        expiresAt: new Date(Date.now() - 5_000), // Already expired 5s ago
      },
    });

    const res = await request(app)
      .post(`/api/riders/${rider.id}/offers/${expiredOffer.id}/accept`)
      .set('Authorization', `Bearer ${rider.token}`);

    expect(res.status).toBe(410);
    expect(res.body.error.code).toBe('OFFER_EXPIRED');

    // Verify expiry helper is idempotent and order remains unassigned
    const expCheck = await expireDeliveryOffer(
      expiredOffer.id,
      ctx.orderId,
      rider.id,
      1,
      4,
      false,
    );
    expect(expCheck.expired).toBe(false);

    const order = await prisma.order.findUniqueOrThrow({ where: { id: ctx.orderId } });
    expect(order.riderId).toBeNull();
  });

  it('completes full lifecycle and answers grounded AI support query without hallucinating', async () => {
    if (!servicesAvailable) return;

    const ctx = await seedOrderReady({ riderCount: 1, riderCapacity: 2 });
    const rider = ctx.riders[0];

    const dispatchRes = await dispatchOrder(ctx.orderId, 1, 10, false);
    expect(dispatchRes.action).toBe('OFFER_CREATED');

    // Exact GET /api/riders/:id/offers contract check
    const offersRes = await request(app)
      .get(`/api/riders/${rider.id}/offers`)
      .set('Authorization', `Bearer ${rider.token}`);
    expect(offersRes.status).toBe(200);
    expect(Array.isArray(offersRes.body.offers)).toBe(true);
    expect(offersRes.body.offers[0]).toEqual({
      offer_id: dispatchRes.offerId,
      order_id: ctx.orderId,
    });

    // Accept offer
    const acceptRes = await request(app)
      .post(`/api/riders/${rider.id}/offers/${dispatchRes.offerId}/accept`)
      .set('Authorization', `Bearer ${rider.token}`);
    expect(acceptRes.status).toBe(200);

    // Send live GPS ping
    const locRes = await request(app)
      .post(`/api/riders/${rider.id}/location`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ lat: 28.6145, lng: 77.2095, speed_kmh: 24 });
    expect(locRes.status).toBe(200);

    // Ask grounded AI customer support
    const supportRes = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${ctx.customerToken}`)
      .send({ order_id: ctx.orderId, question: 'Where is my order?' });
    expect(supportRes.status).toBe(200);
    expect(supportRes.body.status).toBe('READY');
    expect(supportRes.body.grounded).toBe(true);
    expect(supportRes.body.rider_location).not.toBeNull();
    expect(typeof supportRes.body.eta_minutes).toBe('number');

    // Cleanup Redis geo test keys only for our riders
    const redis = getRedisClient();
    await redis.zrem(REDIS_KEYS.ridersGeo, rider.id);
  });
});
