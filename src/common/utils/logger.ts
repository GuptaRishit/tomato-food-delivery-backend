import { env } from '../../config/env';

type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const SENSITIVE_KEYS = new Set([
  'password',
  'passwordhash',
  'password_hash',
  'token',
  'authorization',
  'secret',
  'jwt_secret',
  'payment_webhook_secret',
  'openai_api_key',
  'x-signature',
  'signature',
]);

function redact(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
      stack: env.NODE_ENV === 'production' ? undefined : value.stack,
    };
  }
  if (Array.isArray(value)) return value.map(redact);
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEYS.has(k.toLowerCase())) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redact(v);
      }
    }
    return out;
  }
  return value;
}

class Logger {
  private readonly minPriority: number;
  private readonly context: Record<string, unknown>;

  constructor(context: Record<string, unknown> = {}) {
    this.minPriority = LEVEL_PRIORITY[env.LOG_LEVEL] ?? LEVEL_PRIORITY.info;
    this.context = context;
  }

  child(extra: Record<string, unknown>): Logger {
    return new Logger({ ...this.context, ...extra });
  }

  private emit(level: LogLevel, message: string, meta?: Record<string, unknown>): void {
    if (env.NODE_ENV === 'test' && level !== 'error') return;
    if (LEVEL_PRIORITY[level] < this.minPriority) return;

    const record = {
      ts: new Date().toISOString(),
      level,
      msg: message,
      ...this.context,
      ...(meta ? (redact(meta) as Record<string, unknown>) : {}),
    };

    const line = JSON.stringify(record);
    if (level === 'error') {
      console.error(line);
    } else if (level === 'warn') {
      console.warn(line);
    } else {
      console.log(line);
    }
  }

  debug(msg: string, meta?: Record<string, unknown>): void {
    this.emit('debug', msg, meta);
  }

  info(msg: string, meta?: Record<string, unknown>): void {
    this.emit('info', msg, meta);
  }

  warn(msg: string, meta?: Record<string, unknown>): void {
    this.emit('warn', msg, meta);
  }

  error(msg: string, meta?: Record<string, unknown>): void {
    this.emit('error', msg, meta);
  }
}

export const logger = new Logger({ service: 'tomato-backend' });
