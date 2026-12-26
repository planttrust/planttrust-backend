import { Router } from 'express';
import { z } from 'zod';
import {
  clearSessionCookie,
  requireAuth,
  requireRole,
  ROLES,
  setSessionCookie,
  signToken,
} from '../../shared/auth';
import { badRequest, forbidden, unauthorized } from '../../shared/errors';
import { upload } from '../../shared/upload';
import { loginAccount, registerAccount } from './m1.accounts';
import { isCommonPassword } from './commonPasswords';
import { getDocument, listDocuments, uploadDocument } from './m1.documents';
import { userService } from './m1.service';

const email = z.string().trim().toLowerCase().max(254).pipe(z.email());
const name = z.string().trim().min(2).max(100);
// bcrypt only uses the first 72 bytes, and Sinhala / Tamil letters are 3 bytes each.
const newPassword = z
  .string()
  .min(8)
  .max(72)
  .refine((p) => Buffer.byteLength(p, 'utf8') <= 72, {
    message: 'Password is too long (max 72 bytes)',
  })
  .refine((p) => !isCommonPassword(p), {
    message: 'This password is too common. Choose a different one.',
  });

const companyDetails = z.object({
  companyName: z.string().trim().min(2).max(200),
  registrationNumber: z.string().trim().min(2).max(50),
  contactEmail: email,
});

const registerBody = z.discriminatedUnion('role', [
  z
    .object({
      role: z.literal('investor'),
      name,
      email,
      password: newPassword,
    })
    .strict(),
  z
    .object({
      role: z.literal('company'),
      name,
      email,
      password: newPassword,
      company: companyDetails,
    })
    .strict(),
]);

const roleField = z.object({ role: z.string() });

const documentId = z.string().min(1).max(100);

const documentBody = z.object({
  documentType: z.enum(['BUSINESS_REGISTRATION', 'LAND_DEED', 'OTHER']),
});

const loginBody = z.object({
  email,
  password: z.string().min(1).max(72),
  role: z.enum(ROLES),
});

export const m1Router = Router();

m1Router.get('/health', (_req, res) => {
  res.json({ module: 'm1-users', status: 'ok' });
});

m1Router.post('/register', async (req, res) => {
  const requested = roleField.safeParse(req.body);
  if (
    requested.success &&
    (requested.data.role === 'admin' || requested.data.role === 'regulator')
  ) {
    throw forbidden('Admin and regulator accounts are created by invitation');
  }
  const data = registerBody.parse(req.body);
  const user = await registerAccount(data);
  setSessionCookie(res, signToken({ id: user.id, role: user.role }));
  res.status(201).json(user);
});

m1Router.post('/login', async (req, res) => {
  const user = await loginAccount(loginBody.parse(req.body));
  setSessionCookie(res, signToken({ id: user.id, role: user.role }));
  res.json(user);
});

m1Router.post('/logout', (_req, res) => {
  clearSessionCookie(res);
  res.status(204).end();
});

m1Router.get('/me', requireAuth, async (req, res) => {
  const user = req.user ? await userService.getById(req.user.id) : null;
  if (!user) throw unauthorized();
  res.json({ id: user.id, role: user.role, name: user.name });
});

// Company documents (Sprint 2). Companies only; admins get a review queue in Sprint 3.
const companyOnly = [requireAuth, requireRole('company')];

/** Upload one file in the "file" field. 202: saved and anchored, still being read. */
m1Router.post('/documents', ...companyOnly, upload.single('file'), async (req, res) => {
  if (!req.user) throw unauthorized();
  if (!req.file) throw badRequest('Attach a file in the "file" field.');
  const { documentType } = documentBody.parse(req.body);
  res.status(202).json(await uploadDocument(req.user.id, documentType, req.file));
});

/** The company's own documents, newest first. */
m1Router.get('/documents', ...companyOnly, async (req, res) => {
  if (!req.user) throw unauthorized();
  res.json(await listDocuments(req.user.id));
});

/** One document with the text that was read. Another company's document gives 404. */
m1Router.get('/documents/:id', ...companyOnly, async (req, res) => {
  if (!req.user) throw unauthorized();
  res.json(await getDocument(req.user.id, documentId.parse(req.params.id)));
});
