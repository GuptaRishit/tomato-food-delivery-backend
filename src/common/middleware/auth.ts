import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { UserRole } from '@prisma/client';
import { env } from '../../config/env';
import { AppError } from '../errors/AppError';

export interface AuthUser {
  userId: string;
  role: UserRole;
  email: string;
  customerId?: string;
  restaurantId?: string;
  riderId?: string;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
      requestId?: string;
      rawBody?: Buffer;
    }
  }
}

export function signAccessToken(payload: AuthUser): string {
  return jwt.sign(payload, env.JWT_SECRET, {
    expiresIn: env.JWT_EXPIRES_IN as jwt.SignOptions['expiresIn'],
    algorithm: 'HS256',
  });
}

export function verifyAccessToken(token: string): AuthUser {
  const decoded = jwt.verify(token, env.JWT_SECRET, { algorithms: ['HS256'] });
  if (typeof decoded !== 'object' || decoded === null || !('userId' in decoded) || !('role' in decoded)) {
    throw AppError.unauthorized('Invalid token payload', 'INVALID_TOKEN');
  }
  return decoded as AuthUser;
}

function extractBearerToken(authHeader: string | undefined): string | null {
  if (!authHeader) return null;
  const parts = authHeader.split(' ');
  if (parts.length !== 2 || parts[0].toLowerCase() !== 'bearer') return null;
  return parts[1].trim() || null;
}

export function authenticate(req: Request, _res: Response, next: NextFunction): void {
  const token = extractBearerToken(req.headers.authorization);
  if (!token) {
    return next(AppError.unauthorized('Missing or invalid Authorization header', 'MISSING_TOKEN'));
  }

  try {
    req.user = verifyAccessToken(token);
    return next();
  } catch (err) {
    if (err instanceof jwt.TokenExpiredError) {
      return next(AppError.unauthorized('Access token expired', 'TOKEN_EXPIRED'));
    }
    return next(AppError.unauthorized('Invalid access token', 'INVALID_TOKEN'));
  }
}

/**
 * Authenticates SSE connections via Authorization header OR ?token= query param
 * (browser EventSource cannot attach custom Authorization headers).
 */
export function authenticateSSE(req: Request, _res: Response, next: NextFunction): void {
  const headerToken = extractBearerToken(req.headers.authorization);
  const queryToken = typeof req.query.token === 'string' ? req.query.token : null;
  const token = headerToken ?? queryToken;

  if (!token) {
    return next(AppError.unauthorized('Authentication required for tracking stream', 'MISSING_TOKEN'));
  }

  try {
    req.user = verifyAccessToken(token);
    return next();
  } catch (err) {
    if (err instanceof jwt.TokenExpiredError) {
      return next(AppError.unauthorized('Access token expired', 'TOKEN_EXPIRED'));
    }
    return next(AppError.unauthorized('Invalid access token', 'INVALID_TOKEN'));
  }
}

export function authorize(...allowedRoles: UserRole[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.user) {
      return next(AppError.unauthorized('Authentication required', 'UNAUTHORIZED'));
    }
    if (!allowedRoles.includes(req.user.role)) {
      return next(
        AppError.forbidden(
          `Role ${req.user.role} is not allowed to perform this action`,
          'FORBIDDEN_ROLE',
        ),
      );
    }
    return next();
  };
}
