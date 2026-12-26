// M1 only: email verification with a 6-digit code, used by m1.routes.ts.
import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import { env } from '../../config/env';
import { sendEmail } from '../../shared/email';
import { badRequest, conflict, tooManyRequests, unauthorized } from '../../shared/errors';
import { prisma } from '../../shared/prisma';

const CODE_LIFETIME_MS = 10 * 60 * 1000;
const RESEND_AFTER_MS = 60 * 1000;
const MAX_ATTEMPTS = 5;

// Keyed with the server secret: a 6-digit code has only a million values, so a plain hash would be
// easy to reverse from a stolen database.
const hashCode = (userId: string, code: string) =>
  createHmac('sha256', env.JWT_SECRET).update(`${userId}:${code}`).digest('hex');

const latestCode = (userId: string) =>
  prisma.emailVerification.findFirst({
    where: { userId, usedAt: null },
    orderBy: { createdAt: 'desc' },
  });

/** Emails a new 6-digit code to the logged-in user. */
export async function sendVerificationCode(userId: string): Promise<void> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { email: true, name: true, emailVerifiedAt: true },
  });
  if (!user) throw unauthorized();
  if (user.emailVerifiedAt) throw conflict('Your email is already verified.');

  const latest = await latestCode(userId);
  if (latest && Date.now() - latest.createdAt.getTime() < RESEND_AFTER_MS) {
    throw tooManyRequests('Please wait a minute before asking for another code.');
  }

  const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
  await prisma.$transaction([
    // Older codes stop working.
    prisma.emailVerification.deleteMany({ where: { userId, usedAt: null } }),
    prisma.emailVerification.create({
      data: {
        userId,
        codeHash: hashCode(userId, code),
        expiresAt: new Date(Date.now() + CODE_LIFETIME_MS),
      },
    }),
  ]);
  // Awaited: the user is logged in, so if sending fails they should be told.
  await sendEmail({
    to: user.email,
    subject: 'Your PlantTrust verification code',
    text:
      `Hi ${user.name},\n\nYour PlantTrust verification code is ${code}. It expires in 10 minutes.\n\n` +
      `If you didn't sign up for PlantTrust, ignore this email.`,
  });
}

/** Checks the code and marks the email verified. */
export async function verifyEmail(userId: string, code: string): Promise<void> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { emailVerifiedAt: true },
  });
  if (!user) throw unauthorized();
  if (user.emailVerifiedAt) throw conflict('Your email is already verified.');

  const row = await latestCode(userId);
  if (!row || row.expiresAt < new Date()) {
    throw badRequest('This code has expired. Ask for a new one.');
  }
  if (row.attempts >= MAX_ATTEMPTS)
    throw tooManyRequests('Too many wrong codes. Ask for a new one.');

  const ok = timingSafeEqual(
    Buffer.from(row.codeHash, 'hex'),
    Buffer.from(hashCode(userId, code), 'hex'),
  );
  if (!ok) {
    // Counted by the database, so two quick wrong tries can't both count as the first.
    const { attempts } = await prisma.emailVerification.update({
      where: { id: row.id },
      data: { attempts: { increment: 1 } },
    });
    const left = MAX_ATTEMPTS - attempts;
    if (left <= 0) throw tooManyRequests('Too many wrong codes. Ask for a new one.');
    throw badRequest(`That code is not right. ${left} ${left === 1 ? 'try' : 'tries'} left.`);
  }

  await prisma.$transaction([
    prisma.user.update({ where: { id: userId }, data: { emailVerifiedAt: new Date() } }),
    prisma.emailVerification.update({ where: { id: row.id }, data: { usedAt: new Date() } }),
  ]);
}
