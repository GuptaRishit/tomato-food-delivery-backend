import { Router } from 'express';
import { asyncHandler } from '../../common/utils/asyncHandler';
import { authenticate, authorize } from '../../common/middleware/auth';
import { validate } from '../../common/middleware/validate';
import {
  riderIdParamSchema,
  riderOfferParamsSchema,
  updateRiderAvailabilitySchema,
  updateRiderLocationSchema,
} from './riders.schemas';
import {
  getActiveRiderOffers,
  getRiderById,
  ingestRiderLocation,
  setRiderAvailability,
} from './riders.service';
import { acceptDeliveryOffer, rejectDeliveryOffer } from '../dispatch/dispatch.service';

export const ridersRouter = Router();

ridersRouter.post(
  '/:id/location',
  authenticate,
  authorize('RIDER', 'ADMIN'),
  validate({ params: riderIdParamSchema, body: updateRiderLocationSchema }),
  asyncHandler(async (req, res) => {
    const result = await ingestRiderLocation(req.user!, req.params.id as string, req.body);
    res.status(200).json(result);
  }),
);

ridersRouter.get(
  '/:id',
  authenticate,
  authorize('RIDER', 'ADMIN'),
  validate({ params: riderIdParamSchema }),
  asyncHandler(async (req, res) => {
    const rider = await getRiderById(req.user!, req.params.id as string);
    res.status(200).json({ rider });
  }),
);

ridersRouter.patch(
  '/:id/availability',
  authenticate,
  authorize('RIDER', 'ADMIN'),
  validate({ params: riderIdParamSchema, body: updateRiderAvailabilitySchema }),
  asyncHandler(async (req, res) => {
    const rider = await setRiderAvailability(req.user!, req.params.id as string, req.body.status);
    res.status(200).json({ rider });
  }),
);

ridersRouter.get(
  '/:id/offers',
  authenticate,
  authorize('RIDER', 'ADMIN'),
  validate({ params: riderIdParamSchema }),
  asyncHandler(async (req, res) => {
    const result = await getActiveRiderOffers(req.user!, req.params.id as string);
    res.status(200).json(result);
  }),
);

ridersRouter.post(
  '/:id/offers/:offerId/accept',
  authenticate,
  authorize('RIDER', 'ADMIN'),
  validate({ params: riderOfferParamsSchema }),
  asyncHandler(async (req, res) => {
    const result = await acceptDeliveryOffer(
      req.user!,
      req.params.id as string,
      req.params.offerId as string,
    );
    res.status(200).json(result);
  }),
);

ridersRouter.post(
  '/:id/offers/:offerId/reject',
  authenticate,
  authorize('RIDER', 'ADMIN'),
  validate({ params: riderOfferParamsSchema }),
  asyncHandler(async (req, res) => {
    const result = await rejectDeliveryOffer(
      req.user!,
      req.params.id as string,
      req.params.offerId as string,
    );
    res.status(200).json(result);
  }),
);
