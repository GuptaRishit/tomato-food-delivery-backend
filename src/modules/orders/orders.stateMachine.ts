import { OrderStatus } from '@prisma/client';
import { AppError } from '../../common/errors/AppError';

export const ALLOWED_ORDER_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

export function assertLegalTransition(from: OrderStatus, to: OrderStatus): void {
  if (from === to) {
    throw AppError.conflict(
      `Order is already in status ${to}`,
      'ORDER_STATUS_UNCHANGED',
      { from, to },
    );
  }
  const allowed = ALLOWED_ORDER_TRANSITIONS[from];
  if (!allowed.includes(to)) {
    throw AppError.conflict(
      `Illegal order status transition from ${from} to ${to}`,
      'INVALID_STATUS_TRANSITION',
      { from, to, allowed },
    );
  }
}

export function isCancellableByRole(status: OrderStatus, role: string): boolean {
  if (role === 'ADMIN') {
    return status === 'PLACED' || status === 'ACCEPTED' || status === 'READY' || status === 'PICKED_UP';
  }
  if (role === 'CUSTOMER') {
    return status === 'PLACED' || status === 'ACCEPTED';
  }
  if (role === 'RESTAURANT') {
    return status === 'PLACED' || status === 'ACCEPTED' || status === 'READY';
  }
  return false;
}
