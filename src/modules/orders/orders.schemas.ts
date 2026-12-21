import { z } from 'zod';

export const orderIdParamSchema = z.object({
  id: z.string().uuid(),
});

const orderItemInputSchema = z.object({
  menu_item_id: z.string().uuid().optional(),
  menuItemId: z.string().uuid().optional(),
  quantity: z.number().int().min(1).max(100),
}).refine((data) => Boolean(data.menu_item_id ?? data.menuItemId), {
  message: 'Each item requires menu_item_id',
});

export const createOrderSchema = z.object({
  restaurant_id: z.string().uuid().optional(),
  restaurantId: z.string().uuid().optional(),
  items: z.array(orderItemInputSchema).min(1).max(100),
  delivery_lat: z.number().min(-90).max(90).optional(),
  delivery_lng: z.number().min(-180).max(180).optional(),
  delivery_address: z.string().max(400).optional(),
  notes: z.string().max(500).optional(),
  // Optional fields intentionally ignored for pricing security (never trust client total)
  customer_id: z.string().uuid().optional(),
}).refine((data) => Boolean(data.restaurant_id ?? data.restaurantId), {
  message: 'restaurant_id is required',
});

export const updateOrderStatusSchema = z.object({
  status: z.enum(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
  reason: z.string().max(300).optional(),
});

export type CreateOrderInput = z.infer<typeof createOrderSchema>;
export type UpdateOrderStatusInput = z.infer<typeof updateOrderStatusSchema>;
