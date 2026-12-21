# Tomato Food Delivery Backend

Production-quality food delivery backend built with **Node.js, TypeScript, Express 5, PostgreSQL, Prisma ORM, Redis (GEO + Pub/Sub + Locks), BullMQ, Zod, JWT, Server-Sent Events (SSE), and OpenAPI/Swagger**.

Designed for **50,000 orders/day in one city**, featuring a decoupled asynchronous dispatch engine with strong concurrency guarantees, high-throughput rider GPS ingestion, HMAC-verified payment webhooks, and grounded AI customer support.

---

## 1. Project Architecture

```
tomato-live/
├── src/
│   ├── app.ts                      # Express 5 app, middleware, OpenAPI, routes
│   ├── server.ts                   # API server entrypoint
│   ├── worker.ts                   # Standalone BullMQ dispatch & sweep worker
│   ├── config/
│   │   ├── env.ts                  # Zod-validated environment configuration
│   │   └── openapi.ts              # OpenAPI 3.0 specification (/docs)
│   ├── common/
│   │   ├── errors/AppError.ts      # Structured operational HTTP errors
│   │   ├── middleware/             # JWT auth, RBAC, Zod validation, rate limit, error handler
│   │   └── utils/                  # Logger (with redaction), Haversine/ETA, HMAC crypto
│   ├── infrastructure/
│   │   ├── database/prisma.ts      # Prisma PostgreSQL singleton
│   │   ├── redis/                  # ioredis client, keys, locks, multiplexed Pub/Sub
│   │   └── queue/queues.ts         # BullMQ dispatch & offer-expiry queues
│   └── modules/
│       ├── auth/                   # Registration, login, profile, JWT
│       ├── users/                  # User profile & admin listing
│       ├── restaurants/            # Restaurants & menu management
│       ├── orders/                 # Idempotent orders, state machine, history
│       ├── riders/                 # Redis GEO ingestion, 60s expiry, batch flush
│       ├── dispatch/               # Async dispatch engine, worker, metrics
│       ├── payments/               # HMAC-SHA256 webhook verification & idempotency
│       ├── tracking/               # Multiplexed SSE tracking & ETA
│       ├── support/                # Grounded AI support (OpenAI + deterministic fallback)
│       └── evaluation/             # Eval actor generator (ENABLE_EVAL_ENDPOINTS=true)
├── prisma/
│   ├── schema.prisma               # 13 relational models (UUID PKs, indexes, constraints)
│   └── migrations/                 # Initial SQL migration incl. partial unique indexes & CHECKs
├── tests/
│   ├── unit/                       # Crypto, geo/ETA, state machine, delay classifier, API contract
│   └── integration/                # G1 dispatch race, capacity, expiry, webhook & idempotency tests
├── scripts/
│   └── simulator.ts                # G2 load simulator (200 orders, 100 riders)
├── docs/
│   └── architecture.md             # System design & concurrency deep-dive
├── Dockerfile
├── docker-compose.yml              # Postgres, Redis, API server, independent Worker
└── .env.example
```

---

## 2. Prerequisites

- **Node.js** 20+ (tested on Node 22)
- **PostgreSQL** 15+ (or Docker)
- **Redis** 6.2+ (or Docker) — supports `GEOSEARCH` (with `GEORADIUS` fallback)

---

## 3. Installation

```bash
npm install
npx prisma generate
```

---

## 4. Environment Setup

Copy `.env.example` to `.env` and fill in your values (never commit `.env`):

```bash
cp .env.example .env
```

Key variables:
- `DATABASE_URL` — PostgreSQL connection string
- `REDIS_URL` — Redis connection string
- `JWT_SECRET` — secret key (minimum 16 chars; use 32+ random bytes in production)
- `PAYMENT_WEBHOOK_SECRET` — `whsec_aiopen_r2_test`
- `ENABLE_EVAL_ENDPOINTS` — set `true` only for automated evaluation / simulator
- `OPENAI_API_KEY` — optional; when unset, `/api/support/ask` uses deterministic grounded answers

---

## 5. PostgreSQL Configuration

Start PostgreSQL via Docker Compose (recommended):

```bash
docker compose up -d postgres redis
```

Or use a local PostgreSQL instance and update `DATABASE_URL` in `.env`.

---

## 6. Redis Configuration

Redis is used for:
- Geospatial rider index (`riders:geo`)
- Heartbeat TTL keys (`rider:hb:<riderId>`, 60s expiry)
- Batched location flush dirty set (`riders:dirty_locations`)
- Distributed dispatch & offer-accept locks (`SET NX PX`)
- BullMQ queues (`dispatch-order`, `offer-expiry`)
- Pub/Sub channels (`tracking:order:<orderId>`) for SSE tracking

---

## 7. Database Migrations

Apply the Prisma schema migration (includes partial unique indexes and CHECK constraints):

```bash
npx prisma migrate deploy
```

For local development with schema changes:

```bash
npx prisma migrate dev
```

---

## 8. Starting the API Server

Development mode (hot reload):

```bash
npm run dev
```

Production build & run:

```bash
npm run build
npm start
```

Swagger UI is available at: `http://localhost:3000/docs`

---

## 9. Starting the Dispatch Worker

The dispatch worker **runs independently** of the API server:

```bash
# Development
npm run worker:dev

# Production
npm run build
npm run worker
```

Or launch the full stack with Docker Compose:

```bash
docker compose up --build
```

---

## 10. Running Tests

```bash
# Unit & API contract tests (no database required)
npm run test:unit

# Integration & G1 dispatch race tests (requires live PostgreSQL + Redis)
npm run test:integration

# Full test suite
npm test
```

---

## 11. Running the Simulator (G2)

Ensure PostgreSQL, Redis, the API server (with `ENABLE_EVAL_ENDPOINTS=true`), and the dispatch worker are running:

```bash
npm run simulate
```

Defaults: 200 orders, 100 riders (capacity 2), 10 restaurants, 50 customers. Override with `SIM_ORDERS`, `SIM_RIDERS`, `SIM_RIDER_CAPACITY`, `SIMULATOR_BASE_URL`.

---

## 12. API Endpoints

| Method | Endpoint | Auth / Role | Description |
|--------|----------|-------------|-------------|
| `GET` | `/health` | Public | API, PostgreSQL, and Redis health check |
| `GET` | `/metrics` | ADMIN | Dispatch metrics & latency percentiles |
| `GET` | `/docs` | Public | Swagger/OpenAPI UI |
| `POST` | `/api/auth/register` | Public | Register user (`CUSTOMER`, `RESTAURANT`, `RIDER`, `ADMIN`) |
| `POST` | `/api/auth/login` | Public | Login and obtain JWT access token |
| `GET` | `/api/auth/me` | Any JWT | Authenticated profile |
| `GET` | `/api/restaurants` | Public | List restaurants & available menu items |
| `GET` | `/api/restaurants/:id` | Public | Restaurant details & menu |
| `POST` | `/api/restaurants/:id/menu-items` | RESTAURANT / ADMIN | Add menu item |
| `PATCH` | `/api/restaurants/:id/menu-items/:itemId` | RESTAURANT / ADMIN | Update menu item |
| `POST` | `/api/orders` | CUSTOMER / ADMIN | Create order (`Idempotency-Key`, server-calculated total) |
| `GET` | `/api/orders/:id` | Owner / Rider / ADMIN | Get order details (`id`, `status`, `total`) |
| `POST` | `/api/orders/:id/status` | Role-scoped | Transition order status (`PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED`) |
| `GET` | `/api/orders/:id/track` | Owner / Rider / ADMIN | SSE live order tracking stream |
| `POST` | `/api/riders/:id/location` | RIDER / ADMIN | Ingest GPS ping into Redis GEO |
| `PATCH` | `/api/riders/:id/availability` | RIDER / ADMIN | Toggle `AVAILABLE` / `OFFLINE` |
| `GET` | `/api/riders/:id/offers` | RIDER / ADMIN | List active offers (`{ offers: [{ offer_id, order_id }] }`) |
| `POST` | `/api/riders/:id/offers/:offerId/accept` | RIDER / ADMIN | Atomically accept offer |
| `POST` | `/api/riders/:id/offers/:offerId/reject` | RIDER / ADMIN | Reject offer & trigger re-dispatch |
| `POST` | `/api/payments/webhook` | HMAC `X-Signature` | Verified idempotent payment webhook |
| `POST` | `/api/support/ask` | CUSTOMER / ADMIN | Grounded AI customer support |
| `POST` | `/api/eval/actors` | Eval Flag | Generate real actors & JWTs (`ENABLE_EVAL_ENDPOINTS=true`) |

---

## 13. Authentication Examples

```bash
# Register a customer
curl -X POST http://localhost:3000/api/auth/register \
  -H "Content-Type: application/json" \
  -d '{"email":"alice@example.com","password":"password123","name":"Alice","role":"CUSTOMER"}'

# Login
curl -X POST http://localhost:3000/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"alice@example.com","password":"password123"}'

# Call protected endpoint
curl http://localhost:3000/api/auth/me \
  -H "Authorization: Bearer <JWT_TOKEN>"
```

---

## 14. Payment Webhook Signature Example

Header format: `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256>`  
Signed payload: `<t>.<raw request body>`

```bash
SECRET="whsec_aiopen_r2_test"
BODY='{"id":"evt_001","type":"payment.succeeded","data":{"order_id":"<ORDER_UUID>","amount":500}}'
TS=$(date +%s)
SIG=$(printf "%s.%s" "$TS" "$BODY" | openssl dgst -sha256 -hmac "$SECRET" | awk '{print $2}')

curl -X POST http://localhost:3000/api/payments/webhook \
  -H "Content-Type: application/json" \
  -H "X-Signature: t=${TS},v1=${SIG}" \
  -d "$BODY"
```

---

## 15. SSE Tracking Usage

```bash
# Using curl (supports Bearer header or ?token=<jwt> for browser EventSource)
curl -N "http://localhost:3000/api/orders/<ORDER_UUID>/track" \
  -H "Authorization: Bearer <CUSTOMER_JWT>"
```

Clients receive:
- `snapshot` immediately upon connect (current status, rider info, lat/lng, ETA)
- Live `rider_location`, `rider_assigned`, `order_picked_up`, `order_delivered`, and dispatch events
- Periodic `: heartbeat` comments every 15s
- Automatic reconnect directive (`retry: 3000`)

---

## 16. How Dispatch Concurrency Is Prevented

1. Deterministic BullMQ `jobId` prevents duplicate enqueueing of the same order attempt.
2. Redis distributed lock (`SET NX PX`) with atomic Lua release prevents parallel dispatch workers from colliding on the same order.
3. PostgreSQL transactions use `SELECT ... FOR UPDATE` with consistent lock ordering (`delivery_offers` → `orders` → `riders`).
4. Partial unique indexes enforce database-level invariants:
   - At most ONE `PENDING` offer per order (`delivery_offers_one_pending_per_order_idx`).
   - At most ONE `ACTIVE` rider assignment per order (`dispatch_assignments_one_active_per_order_idx`).
5. Rider capacity is reserved atomically via `UPDATE riders SET active_order_count = active_order_count + 1 WHERE id = $1 AND active_order_count < capacity`, backed by a PostgreSQL `CHECK` constraint (`0 <= active_order_count <= capacity`).

---

## 17. What Happens When a Rider Accepts After an Offer Expires

Every offer expires after `DISPATCH_OFFER_TTL_SECONDS` (default 30s). A delayed BullMQ job transitions unaccepted offers to `EXPIRED` and enqueues the next nearest available rider. Even if a rider submits `POST /api/riders/:id/offers/:offerId/accept` **milliseconds after expiration** (before the expiry job executes), the acceptance transaction checks `expiresAt <= NOW()` while holding the row lock, marks the offer `EXPIRED`, commits that status change, schedules the next dispatch attempt, and returns **`410 Gone`** with error code **`OFFER_EXPIRED`**.

---

## 18. How Location Ingestion Scales

- Riders ping `POST /api/riders/:id/location` every 5 seconds.
- Each ping writes **only to Redis** using a single pipelined round-trip (`GEOADD`, `ZADD`, `SET EX 60`, `HSET`, `SADD`) — **zero PostgreSQL writes per ping**.
- A background sweep checks `riders:last_seen` every 10s, removing riders inactive for >60s from `riders:geo` and batch-updating PostgreSQL to `OFFLINE`.
- Dispatch checks volatile `rider:hb:<id>` keys directly, so stale riders are excluded immediately even between sweeps.
- A background flusher pops dirty rider IDs with `SPOP` and batch-persists snapshots to PostgreSQL (`rider_locations` + `riders`) every 15 seconds.
- On startup, `hydrateRedisFromDatabase()` rebuilds Redis GEO and active order tracking sets from PostgreSQL for recovery after Redis restarts.
