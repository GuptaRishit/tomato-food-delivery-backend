import {
  assertLegalTransition,
  isCancellableByRole,
} from '../../src/modules/orders/orders.stateMachine';

describe('Order State Machine', () => {
  it('allows the exact happy-path lifecycle PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED', () => {
    expect(() => assertLegalTransition('PLACED', 'ACCEPTED')).not.toThrow();
    expect(() => assertLegalTransition('ACCEPTED', 'READY')).not.toThrow();
    expect(() => assertLegalTransition('READY', 'PICKED_UP')).not.toThrow();
    expect(() => assertLegalTransition('PICKED_UP', 'DELIVERED')).not.toThrow();
  });

  it('rejects skipping states or moving backwards', () => {
    expect(() => assertLegalTransition('PLACED', 'READY')).toThrow();
    expect(() => assertLegalTransition('PLACED', 'DELIVERED')).toThrow();
    expect(() => assertLegalTransition('ACCEPTED', 'PICKED_UP')).toThrow();
    expect(() => assertLegalTransition('READY', 'ACCEPTED')).toThrow();
    expect(() => assertLegalTransition('DELIVERED', 'READY')).toThrow();
    expect(() => assertLegalTransition('CANCELLED', 'PLACED')).toThrow();
  });

  it('rejects self-transitions', () => {
    expect(() => assertLegalTransition('PLACED', 'PLACED')).toThrow();
    expect(() => assertLegalTransition('READY', 'READY')).toThrow();
  });

  it('enforces cancellation rules per role', () => {
    expect(isCancellableByRole('PLACED', 'CUSTOMER')).toBe(true);
    expect(isCancellableByRole('ACCEPTED', 'CUSTOMER')).toBe(true);
    expect(isCancellableByRole('READY', 'CUSTOMER')).toBe(false);
    expect(isCancellableByRole('PICKED_UP', 'CUSTOMER')).toBe(false);
    expect(isCancellableByRole('READY', 'RESTAURANT')).toBe(true);
    expect(isCancellableByRole('PICKED_UP', 'RESTAURANT')).toBe(false);
    expect(isCancellableByRole('PICKED_UP', 'ADMIN')).toBe(true);
    expect(isCancellableByRole('DELIVERED', 'ADMIN')).toBe(false);
  });
});
