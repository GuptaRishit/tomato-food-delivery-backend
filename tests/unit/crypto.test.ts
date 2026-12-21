import {
  parseSignatureHeader,
  signWebhookPayload,
  verifyWebhookSignature,
} from '../../src/common/utils/crypto';

describe('Payment Webhook HMAC-SHA256 Signature Verification', () => {
  const secret = 'whsec_aiopen_r2_test';
  const payload = JSON.stringify({
    id: 'evt_123',
    type: 'payment.succeeded',
    data: { order_id: '550e8400-e29b-41d4-a716-446655440000', amount: 500 },
  });
  const rawBody = Buffer.from(payload, 'utf8');

  it('verifies a valid signature within the timestamp tolerance window', () => {
    const now = 1_750_000_000;
    const header = signWebhookPayload(secret, rawBody, now);
    const result = verifyWebhookSignature(secret, rawBody, header, 300, now + 30);
    expect(result).toEqual({ valid: true, timestamp: now });
  });

  it('rejects a missing X-Signature header', () => {
    const result = verifyWebhookSignature(secret, rawBody, undefined, 300);
    expect(result.valid).toBe(false);
    expect(result.reason).toBe('MISSING_HEADER');
  });

  it('rejects malformed X-Signature headers', () => {
    expect(parseSignatureHeader('invalid')).toBeNull();
    expect(verifyWebhookSignature(secret, rawBody, 't=abc,v1=123', 300).reason).toBe(
      'MALFORMED_HEADER',
    );
  });

  it('rejects stale timestamps outside tolerance (replay attack protection)', () => {
    const now = 1_750_000_000;
    const header = signWebhookPayload(secret, rawBody, now - 600);
    const result = verifyWebhookSignature(secret, rawBody, header, 300, now);
    expect(result.valid).toBe(false);
    expect(result.reason).toBe('STALE_TIMESTAMP');
  });

  it('rejects tampered payloads (raw body mismatch)', () => {
    const now = 1_750_000_000;
    const header = signWebhookPayload(secret, rawBody, now);
    const tampered = Buffer.from(payload.replace('500', '1'), 'utf8');
    const result = verifyWebhookSignature(secret, tampered, header, 300, now);
    expect(result.valid).toBe(false);
    expect(result.reason).toBe('INVALID_SIGNATURE');
  });

  it('rejects signatures generated with the wrong secret', () => {
    const now = 1_750_000_000;
    const header = signWebhookPayload('whsec_wrong_secret', rawBody, now);
    const result = verifyWebhookSignature(secret, rawBody, header, 300, now);
    expect(result.valid).toBe(false);
    expect(result.reason).toBe('INVALID_SIGNATURE');
  });

  it('distinguishes whitespace changes in exact raw bytes', () => {
    const now = 1_750_000_000;
    const prettyBody = Buffer.from(JSON.stringify(JSON.parse(payload), null, 2), 'utf8');
    const header = signWebhookPayload(secret, prettyBody, now);
    // Verifying with compact bytes instead of exact raw pretty bytes MUST fail
    expect(verifyWebhookSignature(secret, rawBody, header, 300, now).valid).toBe(false);
    // Verifying with exact raw pretty bytes MUST succeed
    expect(verifyWebhookSignature(secret, prettyBody, header, 300, now).valid).toBe(true);
  });
});
