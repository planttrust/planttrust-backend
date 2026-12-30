import cookieParser from 'cookie-parser';
import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import { env } from './config/env';
import { m1Router } from './modules/m1-users/m1.routes';
import { m2Router } from './modules/m2-marketplace/m2.routes';
import { m3Router } from './modules/m3-mcp-ai/m3.routes';
import { m4Router } from './modules/m4-geofencing/m4.routes';
import { m5Router } from './modules/m5-audit/m5.routes';
import { errorHandler, notFound } from './shared/errors';
import { createRateLimiters } from './shared/rateLimit';

export function createApp(options: { rateLimit?: boolean } = {}) {
  const app = express();
  app.set('trust proxy', env.TRUST_PROXY);

  app.use(helmet());
  app.use(cors({ origin: env.CORS_ORIGIN, credentials: true }));

  // Per-IP limits, before the body is read, so blocked requests cost almost nothing.
  if (options.rateLimit ?? env.RATE_LIMIT_ENABLED) {
    const limits = createRateLimiters();
    app.use('/api', limits.api);
    app.use('/api/users/login', limits.login);
    app.use('/api/users/register', limits.register);
    app.use('/api/users/password', limits.password);
    app.use('/api/users/verify-email', limits.verifyEmail);
    app.use('/api/mcp-ai/chat', limits.chat);
  }

  app.use(express.json({ limit: '1mb' }));
  app.use(cookieParser());

  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok', service: 'planttrust-backend' });
  });

  app.use('/api/users', m1Router);
  app.use('/api/marketplace', m2Router);
  app.use('/api/mcp-ai', m3Router);
  app.use('/api/geofencing', m4Router);
  app.use('/api/audit', m5Router);

  app.use(notFound);
  app.use(errorHandler);

  return app;
}
