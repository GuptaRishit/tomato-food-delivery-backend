import Redis, { RedisOptions } from 'ioredis';
import { EventEmitter } from 'events';
import { env } from '../../config/env';
import { logger } from '../../common/utils/logger';

function buildRedisOptions(overrides?: RedisOptions): RedisOptions {
  return {
    maxRetriesPerRequest: 3,
    enableReadyCheck: true,
    lazyConnect: false,
    retryStrategy: (times) => Math.min(times * 200, 3000),
    ...overrides,
  };
}

let sharedClient: Redis | null = null;
let sharedPublisher: Redis | null = null;
let sharedSubscriber: Redis | null = null;

const channelEmitter = new EventEmitter();
channelEmitter.setMaxListeners(0);
const subscribedChannels = new Map<string, number>();

export function getRedisClient(): Redis {
  if (!sharedClient) {
    sharedClient = new Redis(env.REDIS_URL, buildRedisOptions());
    sharedClient.on('error', (err) => {
      logger.error('Redis client error', { err: err.message });
    });
    sharedClient.on('connect', () => {
      logger.info('Redis client connected');
    });
  }
  return sharedClient;
}

export function getRedisPublisher(): Redis {
  if (!sharedPublisher) {
    sharedPublisher = new Redis(env.REDIS_URL, buildRedisOptions());
    sharedPublisher.on('error', (err) => {
      logger.error('Redis publisher error', { err: err.message });
    });
  }
  return sharedPublisher;
}

/**
 * Dedicated Redis connection for BullMQ Queue/Worker.
 * BullMQ requires maxRetriesPerRequest: null on blocking worker connections.
 */
export function createBullMQConnection(): Redis {
  const conn = new Redis(env.REDIS_URL, {
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
    retryStrategy: (times) => Math.min(times * 200, 3000),
  });
  conn.on('error', (err) => {
    logger.error('BullMQ Redis connection error', { err: err.message });
  });
  return conn;
}

function getSubscriber(): Redis {
  if (!sharedSubscriber) {
    sharedSubscriber = new Redis(env.REDIS_URL, buildRedisOptions());
    sharedSubscriber.on('error', (err) => {
      logger.error('Redis subscriber error', { err: err.message });
    });
    sharedSubscriber.on('message', (channel, message) => {
      channelEmitter.emit(channel, message);
    });
  }
  return sharedSubscriber;
}

/**
 * Multiplexed Redis Pub/Sub subscription so thousands of concurrent SSE clients
 * share a single TCP connection instead of opening one Redis connection per stream.
 */
export async function subscribeChannel(
  channel: string,
  handler: (message: string) => void,
): Promise<() => Promise<void>> {
  const sub = getSubscriber();
  const count = subscribedChannels.get(channel) ?? 0;
  subscribedChannels.set(channel, count + 1);
  channelEmitter.on(channel, handler);

  if (count === 0) {
    await sub.subscribe(channel);
  }

  let unsubscribed = false;
  return async () => {
    if (unsubscribed) return;
    unsubscribed = true;
    channelEmitter.off(channel, handler);
    const current = subscribedChannels.get(channel) ?? 0;
    if (current <= 1) {
      subscribedChannels.delete(channel);
      try {
        await sub.unsubscribe(channel);
      } catch (err) {
        logger.warn('Failed to unsubscribe Redis channel', {
          channel,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    } else {
      subscribedChannels.set(channel, current - 1);
    }
  };
}

export async function publishEvent(channel: string, payload: unknown): Promise<void> {
  try {
    const pub = getRedisPublisher();
    await pub.publish(channel, JSON.stringify(payload));
  } catch (err) {
    logger.warn('Failed to publish Redis event', {
      channel,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

export async function acquireRedisLock(key: string, value: string, ttlMs: number): Promise<boolean> {
  const client = getRedisClient();
  const result = await client.set(key, value, 'PX', ttlMs, 'NX');
  return result === 'OK';
}

export async function releaseRedisLock(key: string, value: string): Promise<boolean> {
  const client = getRedisClient();
  // Atomic check-and-delete Lua script so a worker never deletes another worker's lock
  const script = `
    if redis.call("GET", KEYS[1]) == ARGV[1] then
      return redis.call("DEL", KEYS[1])
    else
      return 0
    end
  `;
  const result = await client.eval(script, 1, key, value);
  return Number(result) === 1;
}

export async function checkRedisHealth(): Promise<boolean> {
  try {
    const client = getRedisClient();
    const pong = await client.ping();
    return pong === 'PONG';
  } catch {
    return false;
  }
}

export async function disconnectRedis(): Promise<void> {
  const clients = [sharedClient, sharedPublisher, sharedSubscriber];
  sharedClient = null;
  sharedPublisher = null;
  sharedSubscriber = null;
  subscribedChannels.clear();
  channelEmitter.removeAllListeners();

  await Promise.allSettled(
    clients
      .filter((c): c is Redis => c !== null)
      .map(async (c) => {
        try {
          await c.quit();
        } catch {
          c.disconnect();
        }
      }),
  );
  logger.info('Redis disconnected');
}
