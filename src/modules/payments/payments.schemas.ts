import { z } from 'zod';

export const paymentWebhookSchema = z.object({
  id: z.string().min(1).max(200),
  type: z.string().min(1).max(100),
  data: z.object({
    order_id: z.string().uuid(),
    amount: z.number().nonnegative(),
    currency: z.string().max(10).optional(),
    provider_ref: z.string().max(200).optional(),
  }),
});

export type PaymentWebhookPayload = z.infer<typeof paymentWebhookSchema>;
