import { z } from 'zod';

export const supportAskSchema = z.object({
  order_id: z.string().uuid().optional(),
  orderId: z.string().uuid().optional(),
  question: z.string().min(2).max(1000).trim(),
}).refine((data) => Boolean(data.order_id ?? data.orderId), {
  message: 'order_id is required',
});

export type SupportAskInput = z.infer<typeof supportAskSchema>;
