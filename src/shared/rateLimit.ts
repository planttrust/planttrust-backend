import type { RequestHandler } from 'express';
import { rateLimit } from 'express-rate-limit';
import { tooManyRequests } from './errors';

const MINUTE = 60 * 1000;

/** One limiter: at most `limit` requests per IP in `windowMs`, then 429. */
function limiter(windowMs: number, limit: number, message: string): RequestHandler {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-8', // tells the client its limit and when it resets
    legacyHeaders: false, // skip the old X-RateLimit-* headers
    handler: (_req, _res, next) => next(tooManyRequests(message)),
  });
}

/** A fresh set of limiters for each app, so their counts never leak between apps or tests. */
export function createRateLimiters() {
  return {
    api: limiter(15 * MINUTE, 300, 'Too many requests, please try again later'),
    login: limiter(15 * MINUTE, 10, 'Too many login attempts, please try again later'),
    register: limiter(
      60 * MINUTE,
      5,
      'Too many sign-ups from this network, please try again later',
    ),
    password: limiter(15 * MINUTE, 5, 'Too many password reset requests, please try again later'),
    verifyEmail: limiter(15 * MINUTE, 10, 'Too many verification requests, please try again later'),
    chat: limiter(MINUTE, 20, 'Too many messages, please slow down'),
  };
}
