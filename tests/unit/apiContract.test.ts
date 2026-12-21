import request from 'supertest';
import { app } from '../../src/app';
import { signAccessToken } from '../../src/common/middleware/auth';
import { signWebhookPayload } from '../../src/common/utils/crypto';

describe('API Contract, Security & Validation (No DB Required)', () => {
  it('serves OpenAPI JSON specification at /docs.json', async () => {
    const res = await request(app).get('/docs.json');
    expect(res.status).toBe(200);
    expect(res.body.openapi).toBe('3.0.3');
    expect(res.body.paths['/api/orders']).toBeDefined();
    expect(res.body.paths['/api/payments/webhook']).toBeDefined();
    expect(res.body.paths['/api/eval/actors']).toBeDefined();
    expect(res.body.paths['/api/orders/{id}/track']).toBeDefined();
    expect(res.body.paths['/api/riders/{id}/offers']).toBeDefined();
    expect(res.body.paths['/api/support/ask']).toBeDefined();
  });

  it('blocks protected endpoints when Authorization token is missing', async () => {
    const res = await request(app).post('/api/orders').send({});
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('MISSING_TOKEN');
  });

  it('blocks SSE tracking endpoint when unauthenticated', async () => {
    const res = await request(app).get(
      '/api/orders/550e8400-e29b-41d4-a716-446655440000/track',
    );
    expect(res.status).toBe(401);
  });

  it('enforces RBAC so a CUSTOMER cannot post rider locations', async () => {
    const token = signAccessToken({
      userId: '550e8400-e29b-41d4-a716-446655440001',
      email: 'cust@test.com',
      role: 'CUSTOMER',
      customerId: '550e8400-e29b-41d4-a716-446655440002',
    });
    const res = await request(app)
      .post('/api/riders/550e8400-e29b-41d4-a716-446655440003/location')
      .set('Authorization', `Bearer ${token}`)
      .send({ lat: 28.61, lng: 77.2 });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN_ROLE');
  });

  it('rejects out-of-range GPS coordinates', async () => {
    const token = signAccessToken({
      userId: '550e8400-e29b-41d4-a716-446655440010',
      email: 'rider@test.com',
      role: 'RIDER',
      riderId: '550e8400-e29b-41d4-a716-446655440011',
    });
    const res = await request(app)
      .post('/api/riders/550e8400-e29b-41d4-a716-446655440011/location')
      .set('Authorization', `Bearer ${token}`)
      .send({ lat: 95.0, lng: 77.2 });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('rejects forged payment webhooks before touching the database', async () => {
    const payload = {
      id: 'evt_forged_1',
      type: 'payment.succeeded',
      data: { order_id: '550e8400-e29b-41d4-a716-446655440000', amount: 500 },
    };
    const forgedSig = signWebhookPayload('wrong_secret', JSON.stringify(payload));
    const res = await request(app)
      .post('/api/payments/webhook')
      .set('X-Signature', forgedSig)
      .send(payload);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('WEBHOOK_INVALID_SIGNATURE');
  });

  it('disables /api/eval/actors when ENABLE_EVAL_ENDPOINTS is false', async () => {
    process.env.ENABLE_EVAL_ENDPOINTS = 'false';
    const res = await request(app)
      .post('/api/eval/actors')
      .send({ riders: 1, restaurants: 1, customers: 1, near: { lat: 28.6, lng: 77.2 } });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('EVAL_DISABLED');
  });
});
