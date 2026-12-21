import { prisma } from '../../infrastructure/database/prisma';
import { AppError } from '../../common/errors/AppError';
import { AuthUser } from '../../common/middleware/auth';

export async function listRestaurants(options: {
  isOpen?: boolean;
  limit: number;
  offset: number;
}) {
  const where = options.isOpen === undefined ? {} : { isOpen: options.isOpen };
  const [restaurants, total] = await Promise.all([
    prisma.restaurant.findMany({
      where,
      include: {
        menuItems: {
          where: { isAvailable: true },
          orderBy: { name: 'asc' },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: options.limit,
      skip: options.offset,
    }),
    prisma.restaurant.count({ where }),
  ]);

  return { restaurants, total, limit: options.limit, offset: options.offset };
}

export async function getRestaurantById(restaurantId: string) {
  const restaurant = await prisma.restaurant.findUnique({
    where: { id: restaurantId },
    include: {
      menuItems: { orderBy: { createdAt: 'asc' } },
    },
  });

  if (!restaurant) {
    throw AppError.notFound('Restaurant not found', 'RESTAURANT_NOT_FOUND');
  }
  return restaurant;
}

function assertRestaurantOwnerOrAdmin(user: AuthUser, restaurantId: string): void {
  if (user.role === 'ADMIN') return;
  if (user.role === 'RESTAURANT' && user.restaurantId === restaurantId) return;
  throw AppError.forbidden('You do not own this restaurant', 'FORBIDDEN_RESTAURANT');
}

export async function addMenuItem(
  user: AuthUser,
  restaurantId: string,
  data: { name: string; description?: string; price: number; is_available: boolean },
) {
  assertRestaurantOwnerOrAdmin(user, restaurantId);

  const restaurant = await prisma.restaurant.findUnique({ where: { id: restaurantId } });
  if (!restaurant) {
    throw AppError.notFound('Restaurant not found', 'RESTAURANT_NOT_FOUND');
  }

  return prisma.menuItem.create({
    data: {
      restaurantId,
      name: data.name,
      description: data.description ?? null,
      price: data.price,
      isAvailable: data.is_available,
    },
  });
}

export async function updateMenuItem(
  user: AuthUser,
  restaurantId: string,
  itemId: string,
  data: { name?: string; description?: string; price?: number; is_available?: boolean },
) {
  assertRestaurantOwnerOrAdmin(user, restaurantId);

  const existing = await prisma.menuItem.findFirst({
    where: { id: itemId, restaurantId },
  });
  if (!existing) {
    throw AppError.notFound('Menu item not found', 'MENU_ITEM_NOT_FOUND');
  }

  return prisma.menuItem.update({
    where: { id: itemId },
    data: {
      ...(data.name !== undefined ? { name: data.name } : {}),
      ...(data.description !== undefined ? { description: data.description } : {}),
      ...(data.price !== undefined ? { price: data.price } : {}),
      ...(data.is_available !== undefined ? { isAvailable: data.is_available } : {}),
    },
  });
}
