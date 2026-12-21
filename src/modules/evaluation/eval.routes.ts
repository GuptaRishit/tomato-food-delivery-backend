import { Router } from 'express';
import { asyncHandler } from '../../common/utils/asyncHandler';
import { validate } from '../../common/middleware/validate';
import { isEvalEnabled } from '../../config/env';
import { AppError } from '../../common/errors/AppError';
import { createEvalActorsSchema } from './eval.schemas';
import { createEvalActors } from './eval.service';

export const evalRouter = Router();

evalRouter.use((_req, _res, next) => {
  if (!isEvalEnabled()) {
    return next(AppError.notFound('Evaluation endpoints are disabled', 'EVAL_DISABLED'));
  }
  return next();
});

evalRouter.post(
  '/actors',
  validate({ body: createEvalActorsSchema }),
  asyncHandler(async (req, res) => {
    const actors = await createEvalActors(req.body);
    res.status(201).json(actors);
  }),
);
