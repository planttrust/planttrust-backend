import { defineConfig } from 'vitest/config';

const databaseUrl =
  process.env.DATABASE_URL ?? 'postgresql://planttrust:planttrust@localhost:5433/planttrust_test';
const database = URL.parse(databaseUrl);
if (database?.protocol !== 'postgresql:' || database.pathname !== '/planttrust_test') {
  throw new Error('Vitest requires the dedicated planttrust_test database');
}

export default defineConfig({
  envDir: false,
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    env: {
      NODE_ENV: 'test',
      JWT_SECRET: 'test-secret-not-used-anywhere-else',
      DATABASE_URL: databaseUrl,
      XRPL_WORKER_ENABLED: 'false',
      XRPL_WALLET_SEED: '',
      CORS_ORIGIN: 'http://localhost:3000',
      // Tests send many requests quickly. rateLimit.test.ts turns limits on itself.
      RATE_LIMIT_ENABLED: 'false',
      // Test uploads go in their own folder (inside the git-ignored uploads/), and are deleted after.
      UPLOAD_DIR: 'uploads/test',
    },
    restoreMocks: true,
  },
});
