import crypto from 'crypto';

export interface ParsedSignature {
  timestamp: number;
  v1: string;
}

/**
 * Generates an X-Signature header in format:
 *   t=<unix seconds>,v1=<hex HMAC-SHA256>
 * Signed payload: "<t>.<rawBody>"
 */
export function signWebhookPayload(
  secret: string,
  rawBody: string | Buffer,
  timestamp: number = Math.floor(Date.now() / 1000),
): string {
  const bodyStr = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : rawBody;
  const mac = crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${bodyStr}`, 'utf8')
    .digest('hex');
  return `t=${timestamp},v1=${mac}`;
}

export function parseSignatureHeader(header: string | undefined): ParsedSignature | null {
  if (!header || typeof header !== 'string') return null;

  let timestamp: number | null = null;
  let v1: string | null = null;

  const parts = header.split(',');
  for (const part of parts) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (key === 't' && /^\d+$/.test(val)) {
      timestamp = Number(val);
    } else if (key === 'v1' && /^[0-9a-fA-F]{64}$/.test(val)) {
      v1 = val.toLowerCase();
    }
  }

  if (timestamp === null || v1 === null) return null;
  return { timestamp, v1 };
}

export interface VerifySignatureResult {
  valid: boolean;
  reason?: 'MISSING_HEADER' | 'MALFORMED_HEADER' | 'STALE_TIMESTAMP' | 'INVALID_SIGNATURE';
  timestamp?: number;
}

export function verifyWebhookSignature(
  secret: string,
  rawBody: Buffer,
  signatureHeader: string | undefined,
  toleranceSeconds: number,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): VerifySignatureResult {
  if (!signatureHeader) {
    return { valid: false, reason: 'MISSING_HEADER' };
  }

  const parsed = parseSignatureHeader(signatureHeader);
  if (!parsed) {
    return { valid: false, reason: 'MALFORMED_HEADER' };
  }

  const skew = Math.abs(nowSeconds - parsed.timestamp);
  if (skew > toleranceSeconds) {
    return { valid: false, reason: 'STALE_TIMESTAMP', timestamp: parsed.timestamp };
  }

  const expectedHex = crypto
    .createHmac('sha256', secret)
    .update(`${parsed.timestamp}.${rawBody.toString('utf8')}`, 'utf8')
    .digest('hex');

  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const receivedBuf = Buffer.from(parsed.v1, 'hex');

  if (expectedBuf.length !== receivedBuf.length) {
    return { valid: false, reason: 'INVALID_SIGNATURE', timestamp: parsed.timestamp };
  }

  const match = crypto.timingSafeEqual(expectedBuf, receivedBuf);
  if (!match) {
    return { valid: false, reason: 'INVALID_SIGNATURE', timestamp: parsed.timestamp };
  }

  return { valid: true, timestamp: parsed.timestamp };
}
