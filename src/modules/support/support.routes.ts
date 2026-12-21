import { Router } from 'express';
import { asyncHandler } from '../../common/utils/asyncHandler';
import { authenticate, authorize } from '../../common/middleware/auth';
import { validate } from '../../common/middleware/validate';
import { supportAskSchema } from './support.schemas';
import { askCustomerSupport } from './support.service';

export const supportRouter = Router();

supportRouter.post(
  '/ask',
  authenticate,
  authorize('CUSTOMER', 'ADMIN'),
  validate({ body: supportAskSchema }),
  asyncHandler(async (req, res) => {
    const response = await askCustomerSupport(req.user!, req.body);
    res.status(200).json(response);
  }),
);
