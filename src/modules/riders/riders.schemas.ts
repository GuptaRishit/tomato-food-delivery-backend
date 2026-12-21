import { z } from 'zod';

export const riderIdParamSchema = z.object({
  id: z.string().uuid(),
});

export const riderOfferParamsSchema = z.object({
  id: z.string().uuid(),
  offerId: z.string().uuid(),
});

export const updateRiderLocationSchema = z.object({
  lat: z.number().min(-90, 'lat must be >= -90').max(90, 'lat must be <= 90'),
  lng: z.number().min(-180, 'lng must be >= -180').max(180, 'lng must be <= 180'),
  heading: z.number().min(0).max(360).optional(),
  speed_kmh: z.number().min(0).max(250).optional(),
});

export const updateRiderAvailabilitySchema = z.object({
  status: z.enum(['OFFLINE', 'AVAILABLE']),
});

export type UpdateRiderLocationInput = z.infer<typeof updateRiderLocationSchema>;
