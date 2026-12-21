import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config();

const booleanString = z
  .string()
  .optional()
  .transform((val) => val === 'true' || val === '1');

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),

  DATABASE_URL: z
    .string()
    .min(1)
    .default('postgresql://tomato:tomato@localhost:5432/tomato_dev?schema=public'),
  REDIS_URL: z.string().min(1).default('redis://localhost:6379'),

  JWT_SECRET: z
    .string()
    .min(16, 'JWT_SECRET must be at least 16 characters')
    .default('tomato_dev_jwt_secret_change_in_production_2026'),
  JWT_EXPIRES_IN: z.string().default('24h'),

  PAYMENT_WEBHOOK_SECRET: z.string().min(1).default('whsec_aiopen_r2_test'),
  PAYMENT_WEBHOOK_TOLERANCE_SECONDS: z.coerce.number().int().positive().default(300),

  DISPATCH_OFFER_TTL_SECONDS: z.coerce.number().int().positive().default(30),
  DISPATCH_INITIAL_RADIUS_KM: z.coerce.number().positive().default(2),
  DISPATCH_MAX_RADIUS_KM: z.coerce.number().positive().default(15),
  DISPATCH_RADIUS_STEP_KM: z.coerce.number().positive().default(2),
  DISPATCH_MAX_ATTEMPTS: z.coerce.number().int().positive().default(15),
  DISPATCH_WORKER_CONCURRENCY: z.coerce.number().int().positive().default(20),
  RIDER_HEARTBEAT_TTL_SECONDS: z.coerce.number().int().positive().default(60),
  RIDER_LOCATION_FLUSH_INTERVAL_MS: z.coerce.number().int().positive().default(15000),
  RIDER_INACTIVITY_SWEEP_INTERVAL_MS: z.coerce.number().int().positive().default(10000),

  AVERAGE_RIDER_SPEED_KMH: z.coerce.number().positive().default(25),
  SSE_HEARTBEAT_INTERVAL_MS: z.coerce.number().int().positive().default(15000),
  RESTAURANT_DEFAULT_PREP_MINUTES: z.coerce.number().int().positive().default(15),
  SURGE_DEMAND_THRESHOLD: z.coerce.number().positive().default(1.5),

  OPENAI_API_KEY: z.string().optional().default(''),
  OPENAI_MODEL: z.string().default('gpt-4o-mini'),

  ENABLE_EVAL_ENDPOINTS: booleanString,

  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60000),
  RATE_LIMIT_MAX_REQUESTS: z.coerce.number().int().positive().default(300),
});

export type Env = z.infer<typeof envSchema>;

const parsed = envSchema.safeParse(process.env);
if (!parsed.success) {
  console.error('Invalid environment configuration:', parsed.error.issues);
  throw new Error('Invalid environment configuration');
}

export const env: Env = parsed.data;

export function isEvalEnabled(): boolean {
  return process.env.ENABLE_EVAL_ENDPOINTS === 'true' || process.env.ENABLE_EVAL_ENDPOINTS === '1';
}
