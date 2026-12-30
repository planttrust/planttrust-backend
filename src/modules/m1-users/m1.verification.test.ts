import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../app';
import { sendEmail } from '../../shared/email';
import { prisma } from '../../shared/prisma';

// No real emails in tests: the stand-in records what would have been sent.
vi.mock('../../shared/email', () => ({ sendEmail: vi.fn() }));
const mail = vi.mocked(sendEmail);

const app = createApp();
const run = randomUUID().slice(0, 8);
const emailFor = (who: string) => `test-m1ver-${run}-${who}@planttrust.test`;

/** A newly signed-up (and so logged-in) investor. */
async function newUser(who: string) {
  const agent = request.agent(app);
  const res = await agent.post('/api/users/register').send({
    role: 'investor',
    name: `Verify ${who}`,
    email: emailFor(who),
    password: 'correct-horse-9',
  });
  expect(res.status).toBe(201);
  return { agent, userId: res.body.id as string };
}

const send = (agent: ReturnType<typeof request.agent>) =>
  agent.post('/api/users/verify-email/send');
const verify = (agent: ReturnType<typeof request.agent>, code: string) =>
  agent.post('/api/users/verify-email').send({ code });

/** Sends a code and returns it, read from the email that would have been sent. */
async function codeFor(agent: ReturnType<typeof request.agent>): Promise<string> {
  mail.mockClear();
  expect((await send(agent)).status).toBe(204);
  const code = /code is (\d{6})/.exec(mail.mock.calls[0][0].text)?.[1];
  expect(code).toBeDefined();
  return code as string;
}

/** A 6-digit code that is not this one. */
const wrong = (code: string) => (code === '000000' ? '111111' : '000000');

/** Makes the latest code look a minute old, so a new one may be sent. */
const ageCodes = (userId: string) =>
  prisma.emailVerification.updateMany({
    where: { userId },
    data: { createdAt: new Date(Date.now() - 61 * 1000) },
  });

beforeEach(() => {
  mail.mockReset();
  mail.mockResolvedValue(undefined);
});

afterAll(async () => {
  await prisma.user.deleteMany({ where: { email: { startsWith: `test-m1ver-${run}-` } } });
  await prisma.$disconnect();
});

describe('m1 email verification', () => {
  it('a new account is not verified yet', async () => {
    const { agent } = await newUser('new');
    expect((await agent.get('/api/users/me')).body.emailVerified).toBe(false);
  });

  it('emails a 6-digit code', async () => {
    const { agent } = await newUser('send');
    expect((await send(agent)).status).toBe(204);
    expect(mail).toHaveBeenCalledTimes(1);
    const sent = mail.mock.calls[0][0];
    expect(sent.to).toBe(emailFor('send'));
    expect(sent.subject).toBe('Your PlantTrust verification code');
    expect(sent.text).toMatch(/code is \d{6}\. It expires in 10 minutes/);
  });

  it('the right code verifies the email, and then there is nothing more to do', async () => {
    const { agent } = await newUser('right');
    const code = await codeFor(agent);
    expect((await verify(agent, code)).status).toBe(204);
    expect((await agent.get('/api/users/me')).body.emailVerified).toBe(true);

    expect((await send(agent)).status).toBe(409);
    expect((await verify(agent, code)).status).toBe(409);
  });

  it('a wrong code says how many tries are left', async () => {
    const { agent } = await newUser('wrong');
    const code = await codeFor(agent);
    const res = await verify(agent, wrong(code));
    expect(res.status).toBe(400);
    expect(res.body.error.message).toBe('That code is not right. 4 tries left.');
  });

  it('after 5 wrong codes even the right one stops working', async () => {
    const { agent } = await newUser('locked');
    const code = await codeFor(agent);
    for (let i = 0; i < 4; i++) expect((await verify(agent, wrong(code))).status).toBe(400);
    expect((await verify(agent, wrong(code))).status).toBe(429);
    const res = await verify(agent, code);
    expect(res.status).toBe(429);
    expect(res.body.error.message).toBe('Too many wrong codes. Ask for a new one.');
  });

  it('an expired code is refused', async () => {
    const { agent, userId } = await newUser('expired');
    const code = await codeFor(agent);
    await prisma.emailVerification.updateMany({
      where: { userId },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const res = await verify(agent, code);
    expect(res.status).toBe(400);
    expect(res.body.error.message).toBe('This code has expired. Ask for a new one.');
  });

  it('a new code can be asked for only once a minute', async () => {
    const { agent } = await newUser('soon');
    await codeFor(agent);
    const res = await send(agent);
    expect(res.status).toBe(429);
    expect(mail).toHaveBeenCalledTimes(1);
  });

  it('a new code replaces the old one', async () => {
    const { agent, userId } = await newUser('resend');
    const first = await codeFor(agent);
    await ageCodes(userId);
    const second = await codeFor(agent);
    if (first !== second) expect((await verify(agent, first)).status).toBe(400);
    expect((await verify(agent, second)).status).toBe(204);
  });

  it('verifying before any code was sent is refused', async () => {
    const { agent } = await newUser('nocode');
    expect((await verify(agent, '123456')).status).toBe(400);
  });

  it('the code must be 6 digits', async () => {
    const { agent } = await newUser('format');
    const res = await verify(agent, '12ab');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('needs a login', async () => {
    expect((await request(app).post('/api/users/verify-email/send')).status).toBe(401);
    expect(
      (await request(app).post('/api/users/verify-email').send({ code: '123456' })).status,
    ).toBe(401);
  });

  it('stores only a keyed hash of the code', async () => {
    const { agent, userId } = await newUser('hash');
    const code = await codeFor(agent);
    const row = await prisma.emailVerification.findFirstOrThrow({ where: { userId } });
    expect(row.codeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.codeHash).not.toContain(code);
  });
});
