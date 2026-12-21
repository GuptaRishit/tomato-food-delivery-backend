import { Router } from 'express';
import { asyncHandler } from '../../common/utils/asyncHandler';
import { authenticate, authorize } from '../../common/middleware/auth';
import { validate } from '../../common/middleware/validate';
import {
  createMenuItemSchema,
  listRestaurantsQuerySchema,
  menuItemParamsSchema,
  restaurantIdParamSchema,
  updateMenuItemSchema,
} from './restaurants.schemas';
import {
  addMenuItem,
  getRestaurantById,
  listRestaurants,
  updateMenuItem,
} from './restaurants.service';

export const restaurantsRouter = Router();

restaurantsRouter.get(
  '/',
  validate({ query: listRestaurantsQuerySchema }),
  asyncHandler(async (_req, res) => {
    const query = res.locals.query as {
      is_open?: boolean;
      limit: number;
      offset: number;
    };
    const result = await listRestaurants({
      isOpen: query.is_open,
      limit: query.limit,
      offset: query.offset,
    });
    res.json(result);
  }),
);

restaurantsRouter.get(
  '/:id',
  validate({ params: restaurantIdParamSchema }),
  asyncHandler(async (req, res) => {
    const restaurant = await getRestaurantById(req.params.id as string);
    res.json({ restaurant });
  }),
);

restaurantsRouter.post(
  '/:id/menu-items',
  authenticate,
  authorize('RESTAURANT', 'ADMIN'),
  validate({ params: restaurantIdParamSchema, body: createMenuItemSchema }),
  asyncHandler(async (req, res) => {
    const item = await addMenuItem(req.user!, req.params.id as string, req.body);
    res.status(201).json({ menu_item: item });
  }),
);

restaurantsRouter.patch(
  '/:id/menu-items/:itemId',
  authenticate,
  authorize('RESTAURANT', 'ADMIN'),
  validate({ params: menuItemParamsSchema, body: updateMenuItemSchema }),
  asyncHandler(async (req, res) => {
    const item = await updateMenuItem(
      req.user!,
      req.params.id as string,
      req.params.itemId as string,
      req.body,
    );
    res.json({ menu_item: item });
  }),
);
