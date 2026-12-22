import { createHash, randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../app';
import { sendEmail } from '../../shared/email';
import { prisma } from '../../shared/prisma';

// No real emails in tests: the stand-in records what would have been sent.
vi.mock('../../shared/email', () => ({ sendEmail: vi.fn() }));
const mail = vi.mocked(sendEmail);

const app = createApp();
const run = randomUUID().slice(0, 8);
const emailFor = (who: string) => `test-m1pw-${run}-${who}@planttrust.test`;
const oldPassword = 'correct-horse-9';
const newPassword = 'battery-staple-42';

const forgot = (email: string) => request(app).post('/api/users/password/forgot').send({ email });
const reset = (token: string, password = newPassword) =>
  request(app).post('/api/users/password/reset').send({ token, newPassword: password });
const login = (email: string, password: string) =>
  request(app).post('/api/users/login').send({ email, password, role: 'investor' });

async function signUp(who: string) {
  const res = await request(app)
    .post('/api/users/register')
    .send({ role: 'investor', name: `Reset ${who}`, email: emailFor(who), password: oldPassword });
  expect(res.status).toBe(201);
  return res.body.id as string;
}

/** Asks for a reset link and returns the token from the email that would have been sent. */
async function tokenFor(email: string): Promise<string> {
  mail.mockClear();
  expect((await forgot(email)).status).toBe(204);
  expect(mail).toHaveBeenCalledTimes(1);
  const token = /token=([\w-]+)/.exec(mail.mock.calls[0][0].text)?.[1];
  expect(token).toBeDefined();
  return token as string;
}

beforeAll(async () => {
  await signUp('main');
});

beforeEach(() => {
  mail.mockReset();
  mail.mockResolvedValue(undefined);
});

afterAll(async () => {
  await prisma.user.deleteMany({ where: { email: { startsWith: `test-m1pw-${run}-` } } });
  await prisma.$disconnect();
});

describe('m1 forgot / reset password', () => {
  it('emails a reset link to an existing account', async () => {
    expect((await forgot(emailFor('main'))).status).toBe(204);
    expect(mail).toHaveBeenCalledTimes(1);
    const sent = mail.mock.calls[0][0];
    expect(sent.to).toBe(emailFor('main'));
    expect(sent.subject).toBe('Reset your PlantTrust password');
    expect(sent.text).toContain('http://localhost:3000/reset-password?token=');
  });

  it('sets the new password, and the old one stops working', async () => {
    const email = emailFor('change');
    await signUp('change');
    const token = await tokenFor(email);

    expect((await reset(token)).status).toBe(204);
    expect((await login(email, newPassword)).status).toBe(200);
    expect((await login(email, oldPassword)).status).toBe(401);
  });

  it('a link works only once', async () => {
    await signUp('once');
    const token = await tokenFor(emailFor('once'));
    expect((await reset(token)).status).toBe(204);

    const again = await reset(token, 'another-pass-77');
    expect(again.status).toBe(400);
    expect(again.body.error.message).toBe(
      'This reset link is invalid or has expired. Ask for a new one.',
    );
  });

  it('an expired link is refused', async () => {
    const userId = await signUp('expired');
    const token = await tokenFor(emailFor('expired'));
    await prisma.passwordReset.updateMany({
      where: { userId },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    expect((await reset(token)).status).toBe(400);
  });

  it('a made-up token is refused', async () => {
    expect((await reset('x'.repeat(43))).status).toBe(400);
  });

  it('asking again cancels the earlier link', async () => {
    await signUp('twice');
    const first = await tokenFor(emailFor('twice'));
    const second = await tokenFor(emailFor('twice'));
    expect((await reset(first)).status).toBe(400);
    expect((await reset(second)).status).toBe(204);
  });

  it('answers the same for an unknown email, and sends nothing', async () => {
    const res = await forgot(emailFor('nobody'));
    expect(res.status).toBe(204);
    expect(mail).not.toHaveBeenCalled();
  });

  it('sends nothing to a suspended account', async () => {
    const userId = await signUp('suspended');
    await prisma.user.update({ where: { id: userId }, data: { status: 'suspended' } });
    expect((await forgot(emailFor('suspended'))).status).toBe(204);
    expect(mail).not.toHaveBeenCalled();
  });

  it('needs a valid email', async () => {
    const res = await forgot('not-an-email');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('uses the sign-up password rules, and a refused password keeps the link usable', async () => {
    await signUp('weak');
    const token = await tokenFor(emailFor('weak'));
    expect((await reset(token, 'short')).status).toBe(400);
    expect((await reset(token, 'Password123')).status).toBe(400);
    expect((await reset(token)).status).toBe(204);
  });

  it('stores only a hash of the token', async () => {
    const userId = await signUp('hash');
    const token = await tokenFor(emailFor('hash'));
    const row = await prisma.passwordReset.findFirstOrThrow({ where: { userId } });
    expect(row.tokenHash).not.toBe(token);
    expect(row.tokenHash).toBe(createHash('sha256').update(token).digest('hex'));
  });
});
