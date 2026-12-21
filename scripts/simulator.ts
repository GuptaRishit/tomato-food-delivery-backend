import crypto from 'crypto';
import dotenv from 'dotenv';

dotenv.config();

const BASE_URL = process.env.SIMULATOR_BASE_URL || `http://localhost:${process.env.PORT || 3000}`;
const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test';

const NUM_RIDERS = Number(process.env.SIM_RIDERS || 100);
const NUM_RESTAURANTS = Number(process.env.SIM_RESTAURANTS || 10);
const NUM_CUSTOMERS = Number(process.env.SIM_CUSTOMERS || 50);
const NUM_ORDERS = Number(process.env.SIM_ORDERS || 200);
const RIDER_CAPACITY = Number(process.env.SIM_RIDER_CAPACITY || 2);
const CENTER = { lat: 28.6139, lng: 77.209 };

interface EvalActorsResponse {
  riders: Array<{ id: string; token: string; capacity: number }>;
  restaurants: Array<{ id: string; token: string }>;
  customers: Array<{ id: string; token: string }>;
}

interface RestaurantDetail {
  restaurant: {
    id: string;
    lat: number;
    lng: number;
    menuItems: Array<{ id: string; price: number }>;
  };
}

function signWebhook(rawBody: string): string {
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto
    .createHmac('sha256', WEBHOOK_SECRET)
    .update(`${t}.${rawBody}`, 'utf8')
    .digest('hex');
  return `t=${t},v1=${v1}`;
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

async function apiJson<T>(
  path: string,
  options: RequestInit & { token?: string; extraHeaders?: Record<string, string> } = {},
): Promise<{ status: number; body: T }> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
    ...(options.extraHeaders ?? {}),
  };
  const res = await fetch(`${BASE_URL}${path}`, {
    ...options,
    headers,
  });
  const body = (await res.json()) as T;
  return { status: res.status, body };
}

async function runWithConcurrency<T>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<void>,
): Promise<void> {
  let idx = 0;
  const workers = Array.from({ length: concurrency }, async () => {
    while (idx < items.length) {
      const current = idx++;
      await fn(items[current], current);
    }
  });
  await Promise.all(workers);
}

async function main(): Promise<void> {
  console.log('=== Tomato Load Simulator (G2) ===');
  console.log(`Target API: ${BASE_URL}`);
  console.log(
    `Config: ${NUM_ORDERS} orders | ${NUM_RIDERS} riders (capacity ${RIDER_CAPACITY}) | ${NUM_RESTAURANTS} restaurants | ${NUM_CUSTOMERS} customers`,
  );

  const startedAt = Date.now();

  // 1. Health check
  const health = await apiJson<{ status: string; checks: Record<string, string> }>('/health');
  if (health.status !== 200) {
    throw new Error(`API server is not healthy (${health.status}): ${JSON.stringify(health.body)}`);
  }

  // 2. Generate real actors via eval hook
  console.log('[1/5] Generating actors via POST /api/eval/actors ...');
  const actorsRes = await apiJson<EvalActorsResponse>('/api/eval/actors', {
    method: 'POST',
    body: JSON.stringify({
      riders: NUM_RIDERS,
      restaurants: NUM_RESTAURANTS,
      customers: NUM_CUSTOMERS,
      near: CENTER,
      rider_capacity: RIDER_CAPACITY,
    }),
  });
  if (actorsRes.status !== 201) {
    throw new Error(
      `Failed to create eval actors (${actorsRes.status}). Ensure ENABLE_EVAL_ENDPOINTS=true. Response: ${JSON.stringify(actorsRes.body)}`,
    );
  }
  const { riders, restaurants, customers } = actorsRes.body;

  // Fetch menu items for each restaurant
  const menus = new Map<string, string>();
  await Promise.all(
    restaurants.map(async (r) => {
      const detail = await apiJson<RestaurantDetail>(`/api/restaurants/${r.id}`);
      const firstItem = detail.body.restaurant.menuItems[0];
      if (!firstItem) throw new Error(`Restaurant ${r.id} has no menu items`);
      menus.set(r.id, firstItem.id);
    }),
  );

  // 3. Start simulated rider GPS movement loop (every 4s)
  console.log('[2/5] Starting simulated rider GPS pings ...');
  let stopSimulation = false;
  let gpsPings = 0;
  const riderCoords = riders.map(() => ({
    lat: CENTER.lat + (Math.random() - 0.5) * 0.025,
    lng: CENTER.lng + (Math.random() - 0.5) * 0.025,
  }));

  const pushRiderPings = async () => {
    await runWithConcurrency(riders, 20, async (rider, i) => {
      riderCoords[i].lat += (Math.random() - 0.5) * 0.001;
      riderCoords[i].lng += (Math.random() - 0.5) * 0.001;
      const res = await apiJson(`/api/riders/${rider.id}/location`, {
        method: 'POST',
        token: rider.token,
        body: JSON.stringify({
          lat: riderCoords[i].lat,
          lng: riderCoords[i].lng,
          speed_kmh: 22 + Math.random() * 10,
        }),
      });
      if (res.status === 200) gpsPings++;
    });
  };
  await pushRiderPings();

  const gpsTimer = setInterval(() => {
    if (!stopSimulation) void pushRiderPings().catch(() => undefined);
  }, 4000);

  // 4. Create orders, send signed payment webhooks, and mark orders READY
  console.log(`[3/5] Creating ${NUM_ORDERS} orders, paying webhooks, and marking READY ...`);
  const orderReadyTimes = new Map<string, number>();
  const orderIndices = Array.from({ length: NUM_ORDERS }, (_, i) => i);
  let createFailures = 0;
  let webhookFailures = 0;
  let readyFailures = 0;

  await runWithConcurrency(orderIndices, 20, async (i) => {
    const restaurant = restaurants[i % restaurants.length];
    const customer = customers[i % customers.length];
    const menuItemId = menus.get(restaurant.id)!;

    const createRes = await apiJson<{ id: string; total: number }>('/api/orders', {
      method: 'POST',
      token: customer.token,
      extraHeaders: { 'Idempotency-Key': `sim-${startedAt}-${i}` },
      body: JSON.stringify({
        restaurant_id: restaurant.id,
        items: [{ menu_item_id: menuItemId, quantity: 1 }],
      }),
    });

    if (createRes.status !== 201 && createRes.status !== 200) {
      createFailures++;
      return;
    }

    const orderId = createRes.body.id;
    const total = createRes.body.total;

    const rawWebhook = JSON.stringify({
      id: `sim_evt_${startedAt}_${i}`,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: total },
    });
    const whRes = await fetch(`${BASE_URL}/api/payments/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Signature': signWebhook(rawWebhook),
      },
      body: rawWebhook,
    });
    if (whRes.status !== 200) {
      webhookFailures++;
      return;
    }

    const readyAt = Date.now();
    const readyRes = await apiJson(`/api/orders/${orderId}/status`, {
      method: 'POST',
      token: restaurant.token,
      body: JSON.stringify({ status: 'READY' }),
    });
    if (readyRes.status !== 200) {
      readyFailures++;
      return;
    }
    orderReadyTimes.set(orderId, readyAt);
  });

  // 5. Simulate riders polling & accepting active offers
  console.log('[4/5] Simulating rider offer polling and acceptances ...');
  const assignedOrders = new Set<string>();
  const dispatchLatenciesMs: number[] = [];
  let acceptConflicts = 0;
  let acceptErrors = 0;
  const pollDeadline = Date.now() + 90_000;

  while (assignedOrders.size < orderReadyTimes.size && Date.now() < pollDeadline) {
    await runWithConcurrency(riders, 20, async (rider) => {
      const offersRes = await apiJson<{ offers: Array<{ offer_id: string; order_id: string }> }>(
        `/api/riders/${rider.id}/offers`,
        { token: rider.token },
      );
      if (offersRes.status !== 200 || !offersRes.body.offers?.length) return;

      for (const offer of offersRes.body.offers) {
        const acceptRes = await apiJson(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
          method: 'POST',
          token: rider.token,
        });
        if (acceptRes.status === 200) {
          if (!assignedOrders.has(offer.order_id)) {
            assignedOrders.add(offer.order_id);
            const readyTs = orderReadyTimes.get(offer.order_id);
            if (readyTs) dispatchLatenciesMs.push(Date.now() - readyTs);
          }
        } else if (acceptRes.status === 409 || acceptRes.status === 410) {
          acceptConflicts++;
        } else {
          acceptErrors++;
        }
      }
    });

    const progress = `${assignedOrders.size}/${orderReadyTimes.size}`;
    console.log(`  -> Assigned ${progress} orders (gps pings: ${gpsPings})`);
    if (assignedOrders.size < orderReadyTimes.size) {
      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  stopSimulation = true;
  clearInterval(gpsTimer);

  const totalElapsedSec = ((Date.now() - startedAt) / 1000).toFixed(2);
  const avgLatency =
    dispatchLatenciesMs.length > 0
      ? Math.round(dispatchLatenciesMs.reduce((a, b) => a + b, 0) / dispatchLatenciesMs.length)
      : 0;

  console.log('\n=== [5/5] Simulation Summary ===');
  console.log(`Total Elapsed:      ${totalElapsedSec}s`);
  console.log(`Orders Ready:       ${orderReadyTimes.size}/${NUM_ORDERS}`);
  console.log(`Orders Assigned:    ${assignedOrders.size}/${orderReadyTimes.size}`);
  console.log(`Unassigned Orders:  ${orderReadyTimes.size - assignedOrders.size}`);
  console.log(`Create Failures:    ${createFailures}`);
  console.log(`Webhook Failures:   ${webhookFailures}`);
  console.log(`Ready Failures:     ${readyFailures}`);
  console.log(`Accept Conflicts:   ${acceptConflicts}`);
  console.log(`Accept Errors:      ${acceptErrors}`);
  console.log(`GPS Pings Sent:     ${gpsPings}`);
  console.log(`Dispatch Latency:   avg=${avgLatency}ms | p50=${percentile(dispatchLatenciesMs, 50)}ms | p95=${percentile(dispatchLatenciesMs, 95)}ms | max=${percentile(dispatchLatenciesMs, 100)}ms`);
}

main().catch((err) => {
  console.error('Simulator failed:', err);
  process.exit(1);
});
