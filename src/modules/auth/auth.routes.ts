import { Router } from 'express';
import { asyncHandler } from '../../common/utils/asyncHandler';
import { validate } from '../../common/middleware/validate';
import { authenticate } from '../../common/middleware/auth';
import { authRateLimiter } from '../../common/middleware/rateLimit';
import { loginSchema, registerSchema } from './auth.schemas';
import { getUserProfile, loginUser, registerUser } from './auth.service';

export const authRouter = Router();

authRouter.post(
  '/register',
  authRateLimiter,
  validate({ body: registerSchema }),
  asyncHandler(async (req, res) => {
    const result = await registerUser(req.body);
    res.status(201).json(result);
  }),
);

authRouter.post(
  '/login',
  authRateLimiter,
  validate({ body: loginSchema }),
  asyncHandler(async (req, res) => {
    const result = await loginUser(req.body);
    res.status(200).json(result);
  }),
);

authRouter.get(
  '/me',
  authenticate,
  asyncHandler(async (req, res) => {
    const profile = await getUserProfile(req.user!.userId);
    res.status(200).json({ user: profile });
  }),
);
