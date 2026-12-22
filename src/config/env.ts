import 'dotenv/config';
import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(4000),
  DATABASE_URL: z.url(),
  JWT_SECRET: z.string().min(16, 'must be at least 16 characters'),
  CORS_ORIGIN: z.url().default('http://localhost:3000'),
  COOKIE_SECURE: z.stringbool().default(false),
  // Per-IP request limits (src/shared/rateLimit.ts). Tests turn them off.
  RATE_LIMIT_ENABLED: z.stringbool().default(true),
  // How many proxies sit in front of the server (0 locally, 1 behind Render/Nginx), so the real IP is used.
  TRUST_PROXY: z.coerce.number().int().min(0).default(0),
  // Folder for uploaded files (src/shared/storage.ts), relative to where the server starts.
  UPLOAD_DIR: z.string().min(1).default('uploads'),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  const problems = parsed.error.issues
    .map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`)
    .join('\n');
  throw new Error(`Invalid environment variables in .env:\n${problems}`);
}

export const env = parsed.data;
