import { z } from 'zod';

export const registerSchema = z
  .object({
    email: z.string().email().max(255).transform((v) => v.toLowerCase().trim()),
    password: z.string().min(6).max(128),
    name: z.string().min(1).max(120).trim(),
    phone: z.string().min(5).max(30).optional(),
    role: z.enum(['CUSTOMER', 'RESTAURANT', 'RIDER', 'ADMIN']).default('CUSTOMER'),

    // Optional profile fields
    default_address: z.string().max(300).optional(),
    default_lat: z.number().min(-90).max(90).optional(),
    default_lng: z.number().min(-180).max(180).optional(),

    restaurant_name: z.string().min(1).max(150).optional(),
    restaurant_address: z.string().min(1).max(300).optional(),
    lat: z.number().min(-90).max(90).optional(),
    lng: z.number().min(-180).max(180).optional(),
    avg_prep_minutes: z.number().int().min(1).max(120).optional(),

    capacity: z.number().int().min(1).max(10).optional(),
  })
  .superRefine((data, ctx) => {
    if (data.role === 'RESTAURANT') {
      if (data.lat === undefined || data.lng === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['lat'],
          message: 'Restaurant registration requires lat and lng coordinates',
        });
      }
    }
  });

export const loginSchema = z.object({
  email: z.string().email().transform((v) => v.toLowerCase().trim()),
  password: z.string().min(1),
});

export type RegisterInput = z.infer<typeof registerSchema>;
export type LoginInput = z.infer<typeof loginSchema>;
