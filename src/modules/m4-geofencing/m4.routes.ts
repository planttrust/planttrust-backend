import { Prisma } from '@prisma/client';
import { Router } from 'express';
import { z } from 'zod';
import { requireAuth, requireRole } from '../../shared/auth';
import { badRequest, unauthorized } from '../../shared/errors';
import { upload } from '../../shared/upload';
import { areaLimitProblem, validateBoundary } from './m4.geometry';
import { checkLocation, checkPhoto, listCompanyProjects, registerProject } from './m4.service';

export const SRI_LANKA_DISTRICTS = [
  'Ampara',
  'Anuradhapura',
  'Badulla',
  'Batticaloa',
  'Colombo',
  'Galle',
  'Gampaha',
  'Hambantota',
  'Jaffna',
  'Kalutara',
  'Kandy',
  'Kegalle',
  'Kilinochchi',
  'Kurunegala',
  'Mannar',
  'Matale',
  'Matara',
  'Monaragala',
  'Mullaitivu',
  'Nuwara Eliya',
  'Polonnaruwa',
  'Puttalam',
  'Ratnapura',
  'Trincomalee',
  'Vavuniya',
] as const;

const latLng = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

const boundary = z
  .array(latLng)
  .max(500, 'The boundary can have at most 500 points')
  .superRefine((ring, ctx) => {
    const problems = validateBoundary(ring);
    // The area only means something for a well-formed boundary.
    const sizeProblem = problems.length === 0 ? areaLimitProblem(ring) : null;
    if (sizeProblem) problems.push(sizeProblem);
    for (const message of problems) ctx.addIssue({ code: 'custom', message });
  });

const registerProjectBody = z.object({
  // 1. Project & photo
  title: z.string().trim().min(3).max(120),
  description: z.string().trim().min(1).max(5000),
  cropType: z.string().trim().min(1).max(60),
  photoUrl: z.url().optional(),
  // 2. Land & location
  location: z.string().trim().min(1).max(120),
  district: z.enum(SRI_LANKA_DISTRICTS),
  boundary,
  // 3. Documents
  documents: z
    .array(
      z.object({
        documentType: z.enum(['LAND_DEED', 'SURVEY_PLAN', 'OTHER']),
        name: z.string().trim().min(1).max(200),
        url: z.url(),
        fileHash: z
          .string()
          .regex(/^[0-9a-f]{64}$/, 'fileHash must be a SHA-256 hash: 64 lowercase hex characters'),
      }),
    )
    .max(20)
    .default([]),
  // 4. Funding & terms
  // At most 2 decimal places (the column scale), so the saved goal equals the anchored one.
  fundingGoal: z
    .number()
    .positive()
    .max(999_999_999_999)
    .refine((n) => new Prisma.Decimal(n).decimalPlaces() <= 2, {
      message: 'fundingGoal can have at most 2 decimal places',
    }),
  expectedReturnPct: z.number().min(0).max(100),
  durationMonths: z.number().int().min(1).max(360),
  // 5. Milestones & risks
  milestones: z
    .array(
      z.object({
        title: z.string().trim().min(1).max(200),
        targetDate: z.iso.date(),
        description: z.string().trim().max(2000).optional(),
      }),
    )
    .max(50)
    .default([]),
  risks: z.string().trim().max(5000).default(''),
  // 6. Review
  status: z.enum(['draft', 'open']).default('open'),
});

const checkBody = z.object({
  projectId: z.string().trim().min(1),
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

const photoCheckBody = z.object({ projectId: z.string().trim().min(1) });

export const m4Router = Router();

m4Router.get('/health', (_req, res) => {
  res.json({ module: 'm4-geofencing', status: 'ok' });
});

m4Router.post('/projects', requireAuth, requireRole('company'), async (req, res) => {
  if (!req.user) throw unauthorized();
  const input = registerProjectBody.parse(req.body);
  const project = await registerProject(req.user.id, input);
  res.status(201).json(project);
});

m4Router.get('/projects/mine', requireAuth, requireRole('company'), async (req, res) => {
  if (!req.user) throw unauthorized();
  res.json(await listCompanyProjects(req.user.id));
});

// multipart/form-data: `photo` (JPEG only, with GPS EXIF) and `projectId`.
m4Router.post(
  '/photos/check',
  requireAuth,
  requireRole('company'),
  upload.single('photo'),
  async (req, res) => {
    if (!req.user) throw unauthorized();
    const { projectId } = photoCheckBody.parse(req.body);
    if (!req.file) throw badRequest('A photo file is required (field "photo")');
    if (req.file.mimetype !== 'image/jpeg') throw badRequest('The photo must be a JPEG');
    res.json(await checkPhoto(req.user.id, projectId, req.file.buffer));
  },
);

m4Router.post('/check', requireAuth, async (req, res) => {
  const { projectId, lat, lng } = checkBody.parse(req.body);
  res.json(await checkLocation(projectId, { lat, lng }));
});
