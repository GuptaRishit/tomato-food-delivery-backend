import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../common/utils/asyncHandler';
import { authenticate, authorize } from '../../common/middleware/auth';
import { validate } from '../../common/middleware/validate';
import { prisma } from '../../infrastructure/database/prisma';
import { AppError } from '../../common/errors/AppError';

export const usersRouter = Router();

const listQuerySchema = z.object({
  role: z.enum(['CUSTOMER', 'RESTAURANT', 'RIDER', 'ADMIN']).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

usersRouter.get(
  '/me',
  authenticate,
  asyncHandler(async (req, res) => {
    const user = await prisma.user.findUnique({
      where: { id: req.user!.userId },
      select: {
        id: true,
        email: true,
        name: true,
        phone: true,
        role: true,
        createdAt: true,
        customer: { select: { id: true, defaultAddress: true, defaultLat: true, defaultLng: true } },
        restaurant: { select: { id: true, name: true, address: true, lat: true, lng: true, isOpen: true } },
        rider: { select: { id: true, status: true, capacity: true, activeOrderCount: true } },
      },
    });
    if (!user) throw AppError.notFound('User not found');
    res.json({ user });
  }),
);

usersRouter.get(
  '/',
  authenticate,
  authorize('ADMIN'),
  validate({ query: listQuerySchema }),
  asyncHandler(async (_req, res) => {
    const { role, limit, offset } = res.locals.query as z.infer<typeof listQuerySchema>;
    const where = role ? { role } : {};
    const [users, total] = await Promise.all([
      prisma.user.findMany({
        where,
        select: {
          id: true,
          email: true,
          name: true,
          phone: true,
          role: true,
          createdAt: true,
        },
        orderBy: { createdAt: 'desc' },
        take: limit,
        skip: offset,
      }),
      prisma.user.count({ where }),
    ]);
    res.json({ users, total, limit, offset });
  }),
);
