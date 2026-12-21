import crypto from 'crypto';
import bcrypt from 'bcrypt';
import { prisma } from '../../infrastructure/database/prisma';
import { getRedisClient } from '../../infrastructure/redis/client';
import { REDIS_KEYS } from '../../infrastructure/redis/keys';
import { env } from '../../config/env';
import { signAccessToken } from '../../common/middleware/auth';
import { CreateEvalActorsInput } from './eval.schemas';

function jitter(center: number, maxDeg = 0.015): number {
  return Math.round((center + (Math.random() - 0.5) * 2 * maxDeg) * 1_000_000) / 1_000_000;
}

/**
 * Generates real PostgreSQL actors + working JWT tokens for automated evaluation
 * and load simulation. Matches the exact contract:
 * {
 *   "riders": [{ "id": "uuid", "token": "jwt_token", "capacity": 2 }],
 *   "restaurants": [{ "id": "uuid", "token": "jwt_token" }],
 *   "customers": [{ "id": "uuid", "token": "jwt_token" }]
 * }
 */
export async function createEvalActors(input: CreateEvalActorsInput) {
  const batchTag = crypto.randomBytes(4).toString('hex');
  // Pre-hash once for fast bulk actor creation during eval/load simulation
  const passwordHash = await bcrypt.hash(`eval_${batchTag}`, 4);

  const riders: Array<{ id: string; token: string; capacity: number }> = [];
  const restaurants: Array<{ id: string; token: string }> = [];
  const customers: Array<{ id: string; token: string }> = [];

  const nowMs = Date.now();
  const riderGeoEntries: Array<{ id: string; lat: number; lng: number }> = [];

  await prisma.$transaction(
    async (tx) => {
      for (let i = 0; i < input.riders; i++) {
        const email = `eval.rider.${batchTag}.${i}@tomato.test`;
        const lat = jitter(input.near.lat, 0.015);
        const lng = jitter(input.near.lng, 0.015);

        const user = await tx.user.create({
          data: {
            email,
            passwordHash,
            role: 'RIDER',
            name: `Eval Rider ${i + 1}`,
            phone: `+9190000${String(i).padStart(5, '0')}`,
          },
        });

        const rider = await tx.rider.create({
          data: {
            userId: user.id,
            name: user.name,
            phone: user.phone,
            status: 'AVAILABLE',
            capacity: input.rider_capacity,
            activeOrderCount: 0,
            currentLat: lat,
            currentLng: lng,
            lastLocationAt: new Date(nowMs),
          },
        });

        riders.push({
          id: rider.id,
          token: signAccessToken({
            userId: user.id,
            email: user.email,
            role: 'RIDER',
            riderId: rider.id,
          }),
          capacity: rider.capacity,
        });
        riderGeoEntries.push({ id: rider.id, lat, lng });
      }

      for (let i = 0; i < input.restaurants; i++) {
        const email = `eval.restaurant.${batchTag}.${i}@tomato.test`;
        const lat = jitter(input.near.lat, 0.01);
        const lng = jitter(input.near.lng, 0.01);

        const user = await tx.user.create({
          data: {
            email,
            passwordHash,
            role: 'RESTAURANT',
            name: `Eval Restaurant ${i + 1}`,
          },
        });

        const restaurant = await tx.restaurant.create({
          data: {
            userId: user.id,
            name: `Eval Restaurant ${i + 1}`,
            address: `Sector ${i + 1}, Tomato Eval Zone`,
            lat,
            lng,
            isOpen: true,
            avgPrepMinutes: 12,
            menuItems: {
              create: [
                { name: 'Signature Biryani Bowl', description: 'House special', price: 250, isAvailable: true },
                { name: 'Combo Meal', description: 'Full combo', price: 500, isAvailable: true },
                { name: 'Masala Chai', description: 'Hot spiced tea', price: 100, isAvailable: true },
              ],
            },
          },
        });

        restaurants.push({
          id: restaurant.id,
          token: signAccessToken({
            userId: user.id,
            email: user.email,
            role: 'RESTAURANT',
            restaurantId: restaurant.id,
          }),
        });
      }

      for (let i = 0; i < input.customers; i++) {
        const email = `eval.customer.${batchTag}.${i}@tomato.test`;
        const lat = jitter(input.near.lat, 0.02);
        const lng = jitter(input.near.lng, 0.02);

        const user = await tx.user.create({
          data: {
            email,
            passwordHash,
            role: 'CUSTOMER',
            name: `Eval Customer ${i + 1}`,
          },
        });

        const customer = await tx.customer.create({
          data: {
            userId: user.id,
            defaultAddress: `Apartment ${i + 1}, Tomato Eval Zone`,
            defaultLat: lat,
            defaultLng: lng,
          },
        });

        customers.push({
          id: customer.id,
          token: signAccessToken({
            userId: user.id,
            email: user.email,
            role: 'CUSTOMER',
            customerId: customer.id,
          }),
        });
      }
    },
    { maxWait: 10_000, timeout: 60_000 },
  );

  // Seed Redis GEO & heartbeat so generated riders are immediately dispatchable
  if (riderGeoEntries.length > 0) {
    try {
      const client = getRedisClient();
      const pipeline = client.pipeline();
      for (const r of riderGeoEntries) {
        pipeline.geoadd(REDIS_KEYS.ridersGeo, r.lng, r.lat, r.id);
        pipeline.zadd(REDIS_KEYS.ridersLastSeen, nowMs, r.id);
        pipeline.set(
          REDIS_KEYS.riderHeartbeat(r.id),
          String(nowMs),
          'EX',
          env.RIDER_HEARTBEAT_TTL_SECONDS,
        );
        pipeline.hset(REDIS_KEYS.riderMeta(r.id), {
          lat: String(r.lat),
          lng: String(r.lng),
          lastSeenMs: String(nowMs),
          status: 'AVAILABLE',
          capacity: String(input.rider_capacity),
          activeOrderCount: '0',
        });
      }
      await pipeline.exec();
    } catch {
      // Non-fatal if Redis isn't reachable during isolated schema calls
    }
  }

  return { riders, restaurants, customers };
}
