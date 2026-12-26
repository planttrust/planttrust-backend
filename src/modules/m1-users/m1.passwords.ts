// M1 only: forgot / reset password, used by m1.routes.ts.
import { createHash, randomBytes } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { env } from '../../config/env';
import { sendEmail } from '../../shared/email';
import { badRequest } from '../../shared/errors';
import { prisma } from '../../shared/prisma';
import { BCRYPT_ROUNDS } from './m1.accounts';

const RESET_LIFETIME_MS = 30 * 60 * 1000;

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

/** Emails a reset link if an active account has this email. Always resolves the same way. */
export async function requestPasswordReset(email: string): Promise<void> {
  const user = await prisma.user.findUnique({
    where: { email },
    select: { id: true, name: true, status: true },
  });
  if (!user || user.status === 'suspended') return; // nothing to do, but the caller can't tell

  const token = randomBytes(32).toString('base64url'); // 43 random characters, safe in a link
  await prisma.$transaction([
    // Older links stop working.
    prisma.passwordReset.deleteMany({ where: { userId: user.id, usedAt: null } }),
    prisma.passwordReset.create({
      data: {
        userId: user.id,
        tokenHash: hashToken(token),
        expiresAt: new Date(Date.now() + RESET_LIFETIME_MS),
      },
    }),
  ]);

  const link = `${env.FRONTEND_URL}/reset-password?token=${token}`;
  // Not awaited: waiting for the mail server would make "account exists" slower to answer than "no account".
  sendEmail({
    to: email,
    subject: 'Reset your PlantTrust password',
    text:
      `Hi ${user.name},\n\nSomeone asked to reset the password for your PlantTrust account. ` +
      `To choose a new password, open this link within 30 minutes:\n\n${link}\n\n` +
      `If this wasn't you, ignore this email. Your password stays the same.`,
  }).catch((err: unknown) => console.error('Password reset email failed', err));
}

/** Sets a new password from a reset link. Wrong, used or expired link → 400. */
export async function resetPassword(token: string, newPassword: string): Promise<void> {
  const reset = await prisma.passwordReset.findUnique({ where: { tokenHash: hashToken(token) } });
  if (!reset || reset.usedAt || reset.expiresAt < new Date()) {
    throw badRequest('This reset link is invalid or has expired. Ask for a new one.');
  }
  const passwordHash = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);
  await prisma.$transaction([
    prisma.user.update({ where: { id: reset.userId }, data: { passwordHash } }),
    prisma.passwordReset.update({ where: { id: reset.id }, data: { usedAt: new Date() } }),
    // Any other links for this account stop working too.
    prisma.passwordReset.deleteMany({ where: { userId: reset.userId, usedAt: null } }),
  ]);
}
