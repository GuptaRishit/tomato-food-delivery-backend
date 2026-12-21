import bcrypt from 'bcrypt';
import { UserRole } from '@prisma/client';
import { prisma } from '../../infrastructure/database/prisma';
import { AppError } from '../../common/errors/AppError';
import { AuthUser, signAccessToken } from '../../common/middleware/auth';
import { LoginInput, RegisterInput } from './auth.schemas';

const SALT_ROUNDS = 10;

export interface AuthResponse {
  token: string;
  user: {
    id: string;
    email: string;
    name: string;
    role: UserRole;
    phone: string | null;
    customer_id?: string;
    restaurant_id?: string;
    rider_id?: string;
  };
}

export async function registerUser(input: RegisterInput): Promise<AuthResponse> {
  const existing = await prisma.user.findUnique({ where: { email: input.email } });
  if (existing) {
    throw AppError.conflict('An account with this email already exists', 'EMAIL_TAKEN');
  }

  const passwordHash = await bcrypt.hash(input.password, SALT_ROUNDS);

  const created = await prisma.$transaction(async (tx) => {
    const user = await tx.user.create({
      data: {
        email: input.email,
        passwordHash,
        role: input.role as UserRole,
        name: input.name,
        phone: input.phone ?? null,
      },
    });

    let customerId: string | undefined;
    let restaurantId: string | undefined;
    let riderId: string | undefined;

    if (input.role === 'CUSTOMER') {
      const customer = await tx.customer.create({
        data: {
          userId: user.id,
          defaultAddress: input.default_address ?? null,
          defaultLat: input.default_lat ?? null,
          defaultLng: input.default_lng ?? null,
        },
      });
      customerId = customer.id;
    } else if (input.role === 'RESTAURANT') {
      const restaurant = await tx.restaurant.create({
        data: {
          userId: user.id,
          name: input.restaurant_name ?? input.name,
          address: input.restaurant_address ?? 'Unspecified Address',
          lat: input.lat ?? 28.6139,
          lng: input.lng ?? 77.209,
          avgPrepMinutes: input.avg_prep_minutes ?? 15,
        },
      });
      restaurantId = restaurant.id;
    } else if (input.role === 'RIDER') {
      const rider = await tx.rider.create({
        data: {
          userId: user.id,
          name: input.name,
          phone: input.phone ?? null,
          capacity: input.capacity ?? 2,
          status: 'OFFLINE',
        },
      });
      riderId = rider.id;
    }

    return { user, customerId, restaurantId, riderId };
  });

  const payload: AuthUser = {
    userId: created.user.id,
    email: created.user.email,
    role: created.user.role,
    ...(created.customerId ? { customerId: created.customerId } : {}),
    ...(created.restaurantId ? { restaurantId: created.restaurantId } : {}),
    ...(created.riderId ? { riderId: created.riderId } : {}),
  };

  return {
    token: signAccessToken(payload),
    user: {
      id: created.user.id,
      email: created.user.email,
      name: created.user.name,
      role: created.user.role,
      phone: created.user.phone,
      ...(created.customerId ? { customer_id: created.customerId } : {}),
      ...(created.restaurantId ? { restaurant_id: created.restaurantId } : {}),
      ...(created.riderId ? { rider_id: created.riderId } : {}),
    },
  };
}

export async function loginUser(input: LoginInput): Promise<AuthResponse> {
  const user = await prisma.user.findUnique({
    where: { email: input.email },
    include: {
      customer: { select: { id: true } },
      restaurant: { select: { id: true } },
      rider: { select: { id: true } },
    },
  });

  if (!user) {
    throw AppError.unauthorized('Invalid email or password', 'INVALID_CREDENTIALS');
  }

  const valid = await bcrypt.compare(input.password, user.passwordHash);
  if (!valid) {
    throw AppError.unauthorized('Invalid email or password', 'INVALID_CREDENTIALS');
  }

  const payload: AuthUser = {
    userId: user.id,
    email: user.email,
    role: user.role,
    ...(user.customer ? { customerId: user.customer.id } : {}),
    ...(user.restaurant ? { restaurantId: user.restaurant.id } : {}),
    ...(user.rider ? { riderId: user.rider.id } : {}),
  };

  return {
    token: signAccessToken(payload),
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      phone: user.phone,
      ...(user.customer ? { customer_id: user.customer.id } : {}),
      ...(user.restaurant ? { restaurant_id: user.restaurant.id } : {}),
      ...(user.rider ? { rider_id: user.rider.id } : {}),
    },
  };
}

export async function getUserProfile(userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      email: true,
      name: true,
      phone: true,
      role: true,
      createdAt: true,
      customer: { select: { id: true, defaultAddress: true, defaultLat: true, defaultLng: true } },
      restaurant: { select: { id: true, name: true, address: true, lat: true, lng: true, isOpen: true } },
      rider: {
        select: {
          id: true,
          status: true,
          capacity: true,
          activeOrderCount: true,
          currentLat: true,
          currentLng: true,
          lastLocationAt: true,
        },
      },
    },
  });

  if (!user) {
    throw AppError.notFound('User not found', 'USER_NOT_FOUND');
  }
  return user;
}
