import { Router } from 'express';
import { asyncHandler } from '../../common/utils/asyncHandler';
import { authenticate, authorize } from '../../common/middleware/auth';
import { validate } from '../../common/middleware/validate';
import {
  createOrderSchema,
  orderIdParamSchema,
  updateOrderStatusSchema,
} from './orders.schemas';
import { createOrder, getOrderById, updateOrderStatus } from './orders.service';

export const ordersRouter = Router();

ordersRouter.post(
  '/',
  authenticate,
  authorize('CUSTOMER', 'ADMIN'),
  validate({ body: createOrderSchema }),
  asyncHandler(async (req, res) => {
    const idempotencyKey = req.header('Idempotency-Key') ?? undefined;
    const { order, idempotentReplay } = await createOrder(req.user!, req.body, idempotencyKey);
    res.status(idempotentReplay ? 200 : 201).json(order);
  }),
);

ordersRouter.get(
  '/:id',
  authenticate,
  validate({ params: orderIdParamSchema }),
  asyncHandler(async (req, res) => {
    const order = await getOrderById(req.user!, req.params.id as string);
    res.status(200).json(order);
  }),
);

ordersRouter.post(
  '/:id/status',
  authenticate,
  validate({ params: orderIdParamSchema, body: updateOrderStatusSchema }),
  asyncHandler(async (req, res) => {
    const order = await updateOrderStatus(req.user!, req.params.id as string, req.body);
    res.status(200).json(order);
  }),
);
