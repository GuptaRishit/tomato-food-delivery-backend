import { getRedisClient } from '../../infrastructure/redis/client';
import { REDIS_KEYS } from '../../infrastructure/redis/keys';
import { logger } from '../../common/utils/logger';

const MAX_LATENCY_SAMPLES = 500;

export type DispatchMetricCounter =
  | 'dispatch_jobs_processed'
  | 'offers_created'
  | 'offers_accepted'
  | 'offers_rejected'
  | 'offers_expired'
  | 'assignments_succeeded'
  | 'dispatch_exhausted'
  | 'dispatch_errors'
  | 'stale_accept_rejections'
  | 'location_pings_ingested';

export async function incrementMetric(counter: DispatchMetricCounter, by = 1): Promise<void> {
  try {
    await getRedisClient().hincrby(REDIS_KEYS.dispatchMetrics, counter, by);
  } catch (err) {
    logger.debug('Metric increment skipped', {
      counter,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

export async function recordDispatchLatencyMs(latencyMs: number): Promise<void> {
  try {
    const client = getRedisClient();
    const pipeline = client.pipeline();
    pipeline.lpush(REDIS_KEYS.dispatchLatenciesMs, String(Math.round(latencyMs)));
    pipeline.ltrim(REDIS_KEYS.dispatchLatenciesMs, 0, MAX_LATENCY_SAMPLES - 1);
    await pipeline.exec();
  } catch (err) {
    logger.debug('Latency recording skipped', {
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

export async function getDispatchMetrics() {
  const client = getRedisClient();
  const [rawCounters, rawLatencies, activeGeoRiders] = await Promise.all([
    client.hgetall(REDIS_KEYS.dispatchMetrics),
    client.lrange(REDIS_KEYS.dispatchLatenciesMs, 0, MAX_LATENCY_SAMPLES - 1),
    client.zcard(REDIS_KEYS.ridersGeo),
  ]);

  const counters: Record<string, number> = {};
  for (const [k, v] of Object.entries(rawCounters)) {
    counters[k] = Number(v) || 0;
  }

  const samples = rawLatencies
    .map((v) => Number(v))
    .filter((v) => Number.isFinite(v) && v >= 0)
    .sort((a, b) => a - b);

  const avgMs =
    samples.length > 0
      ? Math.round(samples.reduce((sum, n) => sum + n, 0) / samples.length)
      : 0;

  return {
    counters,
    active_geo_riders: activeGeoRiders,
    dispatch_latency_ms: {
      sample_count: samples.length,
      avg: avgMs,
      p50: percentile(samples, 50),
      p95: percentile(samples, 95),
      max: samples.length > 0 ? samples[samples.length - 1] : 0,
    },
  };
}
