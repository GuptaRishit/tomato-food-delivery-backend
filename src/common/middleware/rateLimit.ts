import { rateLimit } from 'express-rate-limit';
import { env } from '../../config/env';

export const apiRateLimiter = rateLimit({
  windowMs: env.RATE_LIMIT_WINDOW_MS,
  max: env.RATE_LIMIT_MAX_REQUESTS,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => {
    // Allow high-frequency health checks, webhook retries, and internal eval setup
    if (req.path === '/health') return true;
    if (env.NODE_ENV === 'test') return true;
    if (req.path.startsWith('/api/eval')) return true;
    return false;
  },
  handler: (_req, res) => {
    res.status(429).json({
      error: {
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Too many requests, please slow down.',
      },
    });
  },
});

export const authRateLimiter = rateLimit({
  windowMs: 60_000,
  max: env.NODE_ENV === 'production' ? 30 : 300,
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => env.NODE_ENV === 'test',
  handler: (_req, res) => {
    res.status(429).json({
      error: {
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Too many authentication attempts, please try again shortly.',
      },
    });
  },
});
