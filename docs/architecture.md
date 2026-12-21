# Tomato Architecture Overview

Tomato is designed to sustain **50,000 orders/day in a single city** (~0.6 orders/sec average, ~5-10 orders/sec peak) and **thousands of concurrent riders sending GPS pings every 5 seconds** (e.g., 1,000 active riders = 200 pings/sec).

## System Architecture

```mermaid
flowchart LR
    Client["Customers / Restaurants / Riders"] --> API["Express 5 API Server (src/server.ts)"]
    Webhook["Payment Provider"] --> API

    API --> PG["PostgreSQL (Authoritative State)"]
    API --> Redis["Redis (GEO, Heartbeats, Locks, Pub/Sub)"]
    API --> Queue["BullMQ Queues"]

    Queue --> Worker["Standalone Dispatch Worker (src/worker.ts)"]
    Worker --> Redis
    Worker --> PG

    Redis -->|"Pub/Sub tracking:order:{id}"| SSE["SSE Stream (/api/orders/:id/track)"]
    SSE --> Client
```

## Key Design Decisions

### 1. Decoupled Dispatch Engine
Marking an order `READY` never searches riders or blocks the HTTP thread. The API commits `status = 'READY'` in PostgreSQL, then enqueues a deterministic BullMQ job (`dispatch-<orderId>-a<attempt>`). Separate worker processes consume jobs with configurable concurrency.

### 2. Multi-Layer Race & Double-Assignment Protection
1. **Deterministic BullMQ `jobId`**: deduplicates duplicate enqueue attempts.
2. **Redis distributed lock (`SET NX PX`)**: prevents multiple workers from entering dispatch for the same order simultaneously; released with an atomic compare-and-delete Lua script.
3. **PostgreSQL row-level locking (`SELECT ... FOR UPDATE`)**: serializes transitions and offer acceptances with strict lock ordering (`delivery_offers` → `orders` → `riders`).
4. **Partial unique indexes in PostgreSQL**:
   - `delivery_offers_one_pending_per_order_idx`: at most ONE `PENDING` offer per order.
   - `dispatch_assignments_one_active_per_order_idx`: at most ONE `ACTIVE` assignment per order.
5. **Atomic capacity reservation & CHECK constraint**:
   - Conditional `UPDATE` with `WHERE active_order_count < capacity`.
   - Table constraint `CHECK (active_order_count >= 0 AND active_order_count <= capacity)`.
6. **Stale offer rejection**: `acceptDeliveryOffer` checks `expiresAt > NOW()` inside the locked transaction and returns `410 OFFER_EXPIRED` even if the delayed BullMQ expiry job has not yet fired.

### 3. Scalable Rider Location Ingestion
- Each 5-second GPS ping executes **one Redis pipeline** (`GEOADD`, `ZADD`, `SET EX 60`, `HSET`, `SADD`) and **zero PostgreSQL writes**.
- A background sweep removes riders inactive for 60 seconds from `riders:geo` and batch-marks them `OFFLINE` in PostgreSQL.
- Dispatch also checks volatile `rider:hb:<riderId>` keys directly, so stale riders are never offered orders between sweeps.
- Dirty rider locations are popped from Redis via `SPOP` and batch-inserted into `rider_locations` every 15 seconds.
- On startup, `hydrateRedisFromDatabase()` rebuilds Redis GEO and active-order fanout sets from PostgreSQL.

### 4. Multiplexed SSE Tracking
A single shared Redis subscriber connection fans out `tracking:order:<id>` Pub/Sub messages to all connected SSE clients via an in-process `EventEmitter`, avoiding one Redis TCP connection per customer.
