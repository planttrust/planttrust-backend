import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { createApp } from '../app';
import { prisma } from './prisma';

const wrongLogin = {
  email: 'nobody@planttrust.test',
  password: 'wrong-password',
  role: 'investor',
};

afterAll(async () => {
  await prisma.$disconnect();
});

describe('rate limits', () => {
  it('blocks the 11th login attempt from one IP with 429', async () => {
    const app = createApp({ rateLimit: true });
    for (let i = 0; i < 10; i++) {
      const res = await request(app).post('/api/users/login').send(wrongLogin);
      expect(res.status).toBe(401);
    }

    const blocked = await request(app).post('/api/users/login').send(wrongLogin);
    expect(blocked.status).toBe(429);
    expect(blocked.body.error).toEqual({
      code: 'TOO_MANY_REQUESTS',
      message: 'Too many login attempts, please try again later',
    });
    expect(blocked.headers['ratelimit']).toBeDefined();
  });

  it('blocks the 6th sign-up from one IP with 429', async () => {
    const app = createApp({ rateLimit: true });
    for (let i = 0; i < 5; i++) {
      const res = await request(app).post('/api/users/register').send({});
      expect(res.status).toBe(400);
    }

    const blocked = await request(app).post('/api/users/register').send({});
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe('TOO_MANY_REQUESTS');
  });

  it('counts chat messages before the login check, and blocks the 21st with 429', async () => {
    const app = createApp({ rateLimit: true });
    for (let i = 0; i < 20; i++) {
      const res = await request(app).post('/api/mcp-ai/chat').send({ message: 'hi' });
      expect(res.status).toBe(401);
    }

    const blocked = await request(app).post('/api/mcp-ai/chat').send({ message: 'hi' });
    expect(blocked.status).toBe(429);
  });

  it('a blocked login does not block other routes', async () => {
    const app = createApp({ rateLimit: true });
    for (let i = 0; i < 11; i++) await request(app).post('/api/users/login').send(wrongLogin);

    expect((await request(app).post('/api/users/login').send(wrongLogin)).status).toBe(429);
    expect((await request(app).get('/api/health')).status).toBe(200);
  });

  it('is off when disabled, so other tests are never limited', async () => {
    const app = createApp({ rateLimit: false });
    for (let i = 0; i < 15; i++) {
      const res = await request(app).post('/api/users/login').send(wrongLogin);
      expect(res.status).toBe(401);
    }
  });
});
