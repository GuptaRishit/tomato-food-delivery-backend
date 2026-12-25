# Tomato Backend Architecture

This document describes the current runtime architecture of the Tomato food delivery backend. The API and background worker are separate Node.js processes. PostgreSQL stores durable business state; Redis handles fast, short-lived coordination and rider location data; BullMQ runs asynchronous dispatch work.

## System overview

```mermaid
flowchart LR
    C[Customers, restaurants, riders] --> API[Express API\nsrc/server.ts]
    P[Payment provider] --> API
    API --> PG[(PostgreSQL\nauthoritative state)]
    API --> R[(Redis\nlocations, locks, Pub/Sub)]
    API --> Q[BullMQ queues]
    Q --> W[Worker process\nsrc/worker.ts]
    W --> PG
    W --> R
    R --> T[Tracking SSE streams]
    T --> C
```

## Process boundaries

### API process

`src/server.ts` connects to PostgreSQL, attempts to hydrate Redis from persisted rider state, then starts the Express app assembled in `src/app.ts`. The app applies security headers, CORS, request IDs, JSON parsing (retaining raw bytes for webhook signatures), API rate limiting, route handlers, and centralized error handling. It exposes health checks, OpenAPI docs, metrics, and the feature routes under `src/modules/`.

### Worker process

`src/worker.ts` connects to the same PostgreSQL and Redis services and starts BullMQ consumers from `src/modules/dispatch/dispatch.worker.ts`. It consumes dispatch and offer-expiry jobs, sweeps inactive riders, and periodically flushes dirty rider locations to PostgreSQL. The worker can scale independently from the HTTP API.

## Code organization

| Area | Responsibility |
| --- | --- |
| `src/modules/*` | Feature routes, request schemas, and business services for auth, users, restaurants, orders, riders, dispatch, payments, tracking, support, and evaluation |
| `src/common/` | Shared middleware, operational errors, logging, request context, and utility functions |
| `src/config/` | Environment parsing and OpenAPI configuration |
| `src/infrastructure/database/` | Prisma client and PostgreSQL health/connect lifecycle |
| `src/infrastructure/redis/` | Redis client, key naming, and shared Pub/Sub handling |
| `src/infrastructure/queue/` | BullMQ queue definitions and enqueue helpers |
| `prisma/schema.prisma` | Relational model and enum definitions; migrations are in `prisma/migrations/` |

Feature routes validate input and apply authentication/role checks before calling services. Services own business rules and coordinate database, Redis, or queue operations. Infrastructure modules centralize shared connections and key/queue definitions.

## State ownership

- **PostgreSQL is authoritative** for users, restaurants, menus, orders, payments, offers, assignments, status history, and persisted rider data. Prisma models are defined in `prisma/schema.prisma`.
- **Redis is an operational, partly ephemeral layer** for rider GEO search, rider heartbeat expiry, latest location snapshots, dirty-location batching, dispatch locks, and tracking Pub/Sub. Redis is hydrated from PostgreSQL at process startup where needed.
- **BullMQ on Redis** stores dispatch and offer-expiry jobs. Jobs are retryable and use deterministic IDs to suppress duplicate enqueue attempts for the same order attempt or offer expiry.

## Main flows

### Order lifecycle and dispatch

1. A customer submits an order. The service validates menu items and calculates prices server-side; the customer-scoped idempotency key prevents duplicate order creation.
2. Restaurant and customer actions advance the order through the state machine (`PLACED`, `ACCEPTED`, `READY`, then delivery states). Status history records transitions.
3. When an order becomes ready, the API schedules a dispatch job instead of searching for a rider in the request handler.
4. The worker finds eligible nearby riders using Redis GEO and heartbeat state, then creates a time-limited offer in PostgreSQL and schedules its expiry job.
5. A rider acceptance transaction validates the offer and reserves rider capacity. Rejecting or expiring an offer can enqueue another dispatch attempt with a wider search radius.

### Dispatch concurrency safeguards

- Deterministic BullMQ job IDs deduplicate repeat enqueue operations.
- A Redis `SET NX PX` lock serializes dispatch work per order; a compare-and-delete Lua script releases the lock safely.
- PostgreSQL transactions lock relevant rows in a consistent order and perform capacity reservation conditionally.
- Database constraints, including partial unique indexes in the migration, prevent multiple pending offers per order and multiple active assignments per order. A rider capacity check protects the stored counter.
- Offer acceptance checks expiry while holding database locks, so a late request is rejected even if the expiry worker has not run yet.

### Rider location ingestion

Rider GPS updates are written to Redis GEO and accompanying heartbeat/location keys. A dirty rider set queues IDs for periodic batch persistence, keeping each GPS ping off the PostgreSQL write path. The worker removes riders with stale heartbeats during its sweep and marks them offline in the database. Startup hydration rebuilds Redis location/index state from persisted records.

### Live order tracking

The tracking endpoint authenticates the caller and checks order access before opening an SSE stream. It subscribes to the order's Redis Pub/Sub channel, sends an initial database-backed snapshot, then forwards tracking events. A shared Redis subscriber fans messages out to local SSE clients; heartbeat comments keep idle connections alive. Clients reconnect using the SSE retry directive.

### Payment webhooks

The JSON parser preserves the exact request bytes. The payments module verifies the timestamped HMAC-SHA256 signature against those bytes before processing the event. Webhook event IDs and payment provider IDs support idempotent handling.

## Data model at a glance

Core relationships include `User` profiles for customers, restaurants, and riders; restaurants own menu items; customers place orders; orders contain item snapshots and can have one payment, multiple dispatch offers, assignments, and status-history records. Riders have persisted location history, offers, and assignments. Webhook events are stored for audit and processing state.

## Runtime dependencies and entry points

- API: `npm run dev` or `npm start`
- Worker: `npm run worker:dev` or `npm run worker`
- Build: `npm run build`
- PostgreSQL and Redis local services: `docker compose up -d postgres redis`
- API reference: `/docs` (OpenAPI JSON at `/docs.json`)

Environment variables are validated in `src/config/env.ts`; see `.env.example` for the supported configuration. `docker-compose.yml` defines the local service topology.

## Related documentation

The deeper dispatch and concurrency notes are in [`docs/architecture.md`](docs/architecture.md). Setup, endpoint details, and operational commands are in [`README.md`](README.md).
