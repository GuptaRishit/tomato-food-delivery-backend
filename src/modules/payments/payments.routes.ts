import { Router, Request, Response, NextFunction } from 'express';
import { asyncHandler } from '../../common/utils/asyncHandler';
import { AppError } from '../../common/errors/AppError';
import { paymentWebhookSchema } from './payments.schemas';
import { processPaymentWebhook } from './payments.service';

export const paymentsRouter = Router();

paymentsRouter.post(
  '/webhook',
  asyncHandler(async (req: Request, res: Response, _next: NextFunction) => {
    // Ensure we validate the signature against the EXACT raw bytes sent over HTTP
    const rawBody =
      req.rawBody ?? Buffer.from(JSON.stringify(req.body ?? {}), 'utf8');

    if (!Buffer.isBuffer(rawBody) || rawBody.length === 0) {
      throw AppError.badRequest('Empty webhook payload', 'EMPTY_PAYLOAD');
    }

    const parsed = paymentWebhookSchema.parse(req.body);
    const signatureHeader = req.header('X-Signature') ?? undefined;

    const result = await processPaymentWebhook(rawBody, signatureHeader, parsed);
    res.status(200).json(result);
  }),
);
