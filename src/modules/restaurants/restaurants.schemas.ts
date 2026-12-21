import { z } from 'zod';

export const restaurantIdParamSchema = z.object({
  id: z.string().uuid(),
});

export const menuItemParamsSchema = z.object({
  id: z.string().uuid(),
  itemId: z.string().uuid(),
});

export const createMenuItemSchema = z.object({
  name: z.string().min(1).max(150).trim(),
  description: z.string().max(500).optional(),
  price: z.number().nonnegative().max(100000),
  is_available: z.boolean().default(true),
});

export const updateMenuItemSchema = z.object({
  name: z.string().min(1).max(150).trim().optional(),
  description: z.string().max(500).optional(),
  price: z.number().nonnegative().max(100000).optional(),
  is_available: z.boolean().optional(),
});

export const listRestaurantsQuerySchema = z.object({
  is_open: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === 'true')),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});
