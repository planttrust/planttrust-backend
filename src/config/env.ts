import 'dotenv/config';
import { z } from 'zod';

// A blank line such as "XRPL_WALLET_SEED=" arrives as "", so treat blank as "not set".
const blankToUndefined = (value: unknown) =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;

// M5 anchors on XRPL Testnet only. Anything else (Mainnet, look-alike hosts, other ports) is rejected.
// The value is the port as URL.port reports it: '' means the default wss port (443).
const XRPL_TESTNET_ENDPOINTS: Record<string, string> = {
  's.altnet.rippletest.net': '51233',
  'testnet.xrpl-labs.com': '',
};
const DEFAULT_XRPL_NETWORK_URL = 'wss://s.altnet.rippletest.net:51233';

function isXrplTestnetUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === 'wss:' &&
      Object.hasOwn(XRPL_TESTNET_ENDPOINTS, url.hostname) &&
      XRPL_TESTNET_ENDPOINTS[url.hostname] === url.port
    );
  } catch {
    return false; // not a URL at all
  }
}

function isXrplReconciliationUrl(value: string): boolean {
  const approved = 'wss://clio.altnet.rippletest.net:51233';
  return value === approved || value === approved + '/';
}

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
  // The frontend's address; email links point here (e.g. the reset-password page).
  FRONTEND_URL: z.url().default('http://localhost:3000'),
  // How to send email, e.g. smtp://user:pass@smtp.example.com:587. Empty = emails are only logged (dev).
  SMTP_URL: z.string().optional(),
  EMAIL_FROM: z.string().default('PlantTrust <no-reply@planttrust.test>'),
  // M5 XRPL anchoring (src/shared/xrpl.ts). Optional: without a seed, events stay "pending".
  XRPL_WORKER_ENABLED: z.stringbool().default(false),
  XRPL_NETWORK_URL: z.preprocess(
    blankToUndefined,
    z
      .string()
      .refine(isXrplTestnetUrl, 'must be an XRPL Testnet wss:// URL (Mainnet is not allowed)')
      .default(DEFAULT_XRPL_NETWORK_URL),
  ),
  XRPL_RECONCILIATION_URL: z.preprocess(
    blankToUndefined,
    z
      .string()
      .refine(isXrplReconciliationUrl, 'must be the approved Ripple Clio Testnet wss:// URL')
      .optional(),
  ),
  XRPL_WALLET_SEED: z.preprocess(blankToUndefined, z.string().optional()),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  const problems = parsed.error.issues
    .map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`)
    .join('\n');
  throw new Error(`Invalid environment variables in .env:\n${problems}`);
}

export const env = parsed.data;
