// M1 only: account sign-up and login, used by m1.routes.ts.
// Other modules must not import this file; they use userService in m1.service.ts.
import bcrypt from 'bcryptjs';
import { Prisma } from '@prisma/client';
import type { Role } from '../../shared/auth';
import { conflict, forbidden, unauthorized } from '../../shared/errors';
import { prisma } from '../../shared/prisma';

// Shared with password reset (m1.passwords.ts), so every password is hashed the same way.
export const BCRYPT_ROUNDS = 10;

// Used when the email doesn't exist, so a wrong email takes as long as a wrong password.
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', BCRYPT_ROUNDS);

const ARTICLE: Record<Role, string> = { investor: 'an', company: 'a', admin: 'an', regulator: 'a' };

export interface AccountResult {
  id: string;
  role: Role;
  name: string;
}

export interface RegisterData {
  role: 'investor' | 'company';
  name: string;
  email: string;
  password: string;
  company?: { companyName: string; registrationNumber: string; contactEmail: string };
}

export async function registerAccount(data: RegisterData): Promise<AccountResult> {
  const passwordHash = await bcrypt.hash(data.password, BCRYPT_ROUNDS);

  try {
    return await prisma.user.create({
      data: {
        email: data.email,
        passwordHash,
        name: data.name,
        role: data.role,
        ...(data.role === 'company' && data.company
          ? { company: { create: data.company } }
          : { investor: { create: {} } }),
      },
      select: { id: true, role: true, name: true },
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      const fields = String(err.meta?.target ?? '');
      throw conflict(
        fields.includes('registrationNumber')
          ? 'A company with this registration number is already registered'
          : 'An account with this email already exists',
      );
    }
    throw err;
  }
}

export interface LoginData {
  email: string;
  password: string;
  role: Role;
}

export async function loginAccount(data: LoginData): Promise<AccountResult> {
  const user = await prisma.user.findUnique({ where: { email: data.email } });
  const passwordOk = await bcrypt.compare(data.password, user?.passwordHash ?? DUMMY_HASH);
  if (!user || !passwordOk) throw unauthorized('Invalid credentials');

  if (user.role !== data.role) {
    throw forbidden(`This account is not ${ARTICLE[data.role]} ${data.role} account`);
  }
  if (user.status === 'suspended') throw forbidden('This account is suspended');

  return { id: user.id, role: user.role, name: user.name };
}

export type ApplicationStatus = 'pending' | 'changes_required' | 'approved' | 'rejected';

export interface MeResult extends AccountResult {
  emailVerified: boolean;
  /** Only for company accounts. */
  company?: {
    companyName: string;
    registrationNumber: string;
    applicationStatus: ApplicationStatus;
  };
}

/** The logged-in user for GET /me; companies also get their application status. */
export async function getMe(userId: string): Promise<MeResult | null> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      role: true,
      name: true,
      emailVerifiedAt: true,
      company: { select: { companyName: true, registrationNumber: true, kycStatus: true } },
    },
  });
  if (!user) return null;
  const me: MeResult = {
    id: user.id,
    role: user.role,
    name: user.name,
    emailVerified: user.emailVerifiedAt !== null,
  };
  if (user.company) {
    me.company = {
      companyName: user.company.companyName,
      registrationNumber: user.company.registrationNumber,
      // Stored as kycStatus; a company sees it as its application.
      applicationStatus: user.company.kycStatus,
    };
  }
  return me;
}
