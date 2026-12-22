import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    env: {
      NODE_ENV: 'test',
      JWT_SECRET: 'test-secret-not-used-anywhere-else',
      DATABASE_URL: 'postgresql://planttrust:planttrust@localhost:5433/planttrust_test',
      CORS_ORIGIN: 'http://localhost:3000',
      // Tests send many requests quickly. rateLimit.test.ts turns limits on itself.
      RATE_LIMIT_ENABLED: 'false',
      // Test uploads go in their own folder (inside the git-ignored uploads/), and are deleted after.
      UPLOAD_DIR: 'uploads/test',
    },
    restoreMocks: true,
  },
});
