import { classifyDelayReason } from '../../src/modules/support/support.tools';

describe('AI Support Delay Classifier', () => {
  const baseTime = new Date('2026-12-21T10:00:00.000Z');
  const min = 60_000;

  it('classifies PAYMENT_DELAY when order is PLACED and unpaid for >2 minutes', () => {
    const res = classifyDelayReason({
      status: 'PLACED',
      paymentStatus: 'PENDING',
      estimatedPrepMinutes: 15,
      surgeMultiplier: 1,
      createdAt: baseTime,
      acceptedAt: null,
      readyAt: null,
      pickedUpAt: null,
      hasRider: false,
      offerStats: { expiredCount: 0, rejectedCount: 0, pendingCount: 0 },
      riderLastLocationAt: null,
      nowMs: baseTime.getTime() + 5 * min,
    });
    expect(res.category).toBe('PAYMENT_DELAY');
  });

  it('classifies RESTAURANT_PREPARATION_DELAY when prep exceeds estimated prep time', () => {
    const res = classifyDelayReason({
      status: 'ACCEPTED',
      paymentStatus: 'SUCCEEDED',
      estimatedPrepMinutes: 15,
      surgeMultiplier: 1,
      createdAt: baseTime,
      acceptedAt: baseTime,
      readyAt: null,
      pickedUpAt: null,
      hasRider: false,
      offerStats: { expiredCount: 0, rejectedCount: 0, pendingCount: 0 },
      riderLastLocationAt: null,
      nowMs: baseTime.getTime() + 25 * min,
    });
    expect(res.category).toBe('RESTAURANT_PREPARATION_DELAY');
  });

  it('classifies RIDER_UNAVAILABLE when READY with expired offers and no rider', () => {
    const res = classifyDelayReason({
      status: 'READY',
      paymentStatus: 'SUCCEEDED',
      estimatedPrepMinutes: 15,
      surgeMultiplier: 1,
      createdAt: baseTime,
      acceptedAt: baseTime,
      readyAt: new Date(baseTime.getTime() + 10 * min),
      pickedUpAt: null,
      hasRider: false,
      offerStats: { expiredCount: 2, rejectedCount: 1, pendingCount: 0 },
      riderLastLocationAt: null,
      nowMs: baseTime.getTime() + 13 * min,
    });
    expect(res.category).toBe('RIDER_UNAVAILABLE');
  });

  it('classifies RIDER_DELAY when assigned rider location is stale >2 minutes', () => {
    const res = classifyDelayReason({
      status: 'READY',
      paymentStatus: 'SUCCEEDED',
      estimatedPrepMinutes: 15,
      surgeMultiplier: 1,
      createdAt: baseTime,
      acceptedAt: baseTime,
      readyAt: new Date(baseTime.getTime() + 10 * min),
      pickedUpAt: null,
      hasRider: true,
      offerStats: { expiredCount: 0, rejectedCount: 0, pendingCount: 0 },
      riderLastLocationAt: new Date(baseTime.getTime() + 10 * min).toISOString(),
      nowMs: baseTime.getTime() + 15 * min,
    });
    expect(res.category).toBe('RIDER_DELAY');
  });

  it('classifies TRAFFIC_DELAY during surge transit', () => {
    const res = classifyDelayReason({
      status: 'PICKED_UP',
      paymentStatus: 'SUCCEEDED',
      estimatedPrepMinutes: 15,
      surgeMultiplier: 1.5,
      createdAt: baseTime,
      acceptedAt: baseTime,
      readyAt: baseTime,
      pickedUpAt: baseTime,
      hasRider: true,
      offerStats: { expiredCount: 0, rejectedCount: 0, pendingCount: 0 },
      riderLastLocationAt: new Date(baseTime.getTime() + 18 * min).toISOString(),
      nowMs: baseTime.getTime() + 18 * min,
    });
    expect(res.category).toBe('TRAFFIC_DELAY');
  });
});
