export const REDIS_KEYS = {
  // Geo set storing active rider coordinates (member = riderId)
  ridersGeo: 'riders:geo',

  // Sorted set storing riderId -> last location ping unix ms (for 60s inactivity sweep)
  ridersLastSeen: 'riders:last_seen',

  // Set of riderIds whose latest location in Redis has not yet been flushed to PostgreSQL
  ridersDirtyLocations: 'riders:dirty_locations',

  // Per-rider volatile heartbeat key with EX = RIDER_HEARTBEAT_TTL_SECONDS
  riderHeartbeat: (riderId: string) => `rider:hb:${riderId}`,

  // Per-rider live metadata hash (lat, lng, heading, speedKmh, lastSeenMs, status, capacity, activeOrderCount)
  riderMeta: (riderId: string) => `rider:meta:${riderId}`,

  // Set of active orderIds currently assigned to a rider (for fast fanout on location ping)
  riderActiveOrders: (riderId: string) => `rider:active_orders:${riderId}`,

  // Distributed dispatch lock per order (SET NX PX)
  dispatchOrderLock: (orderId: string) => `lock:dispatch:order:${orderId}`,

  // Distributed offer-accept lock per offer (extra layer in front of Postgres FOR UPDATE)
  offerAcceptLock: (offerId: string) => `lock:offer:accept:${offerId}`,

  // Set of riders recently tried/rejected for an order within current dispatch wave
  dispatchExcludedRiders: (orderId: string) => `dispatch:excluded:${orderId}`,

  // Pub/Sub channel for realtime order tracking updates (SSE)
  orderTrackingChannel: (orderId: string) => `tracking:order:${orderId}`,

  // Dispatch metrics hash & latency list
  dispatchMetrics: 'metrics:dispatch',
  dispatchLatenciesMs: 'metrics:dispatch:latencies_ms',
} as const;
