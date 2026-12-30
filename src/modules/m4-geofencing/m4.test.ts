import { createHash, randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../app';
import { signToken } from '../../shared/auth';
import { prisma } from '../../shared/prisma';
import { userService } from '../m1-users/m1.service';
import { auditService } from '../m5-audit/m5.service';
import { buildJpeg } from './m4.exif.fixture';
import { projectService } from './m4.service';

const app = createApp();

// Unique ids per run, so tests never clash with seed data or each other.
const companyA = `test-m4-company-a-${randomUUID()}`;
const companyB = `test-m4-company-b-${randomUUID()}`;
const tokenA = signToken({ id: companyA, role: 'company' });
const tokenB = signToken({ id: companyB, role: 'company' });
const investorToken = signToken({ id: `test-m4-investor-${randomUUID()}`, role: 'investor' });

// About 1.1 km × 1.1 km near Kandy.
const boundary = [
  { lat: 7.29, lng: 80.63 },
  { lat: 7.29, lng: 80.64 },
  { lat: 7.3, lng: 80.64 },
  { lat: 7.3, lng: 80.63 },
  { lat: 7.29, lng: 80.63 },
];

const fileHash = 'a'.repeat(64);

const validBody = {
  title: 'Hantana tea restoration',
  description: 'Replanting a hill-country tea estate.',
  cropType: 'Tea',
  location: 'Hantana',
  district: 'Kandy',
  boundary,
  documents: [
    {
      documentType: 'LAND_DEED',
      name: 'Land deed',
      url: 'https://example.com/deed.pdf',
      fileHash,
    },
  ],
  fundingGoal: 12_000_000,
  expectedReturnPct: 12.5,
  durationMonths: 36,
  milestones: [{ title: 'Land clearing', targetDate: '2027-03-31' }],
  risks: 'Monsoon delays',
};

const register = (token: string, body: object = validBody) =>
  request(app).post('/api/geofencing/projects').set('Authorization', `Bearer ${token}`).send(body);

// M1's getVerified() will return null for unknown ids, so treat the test companies as verified.
// restoreMocks is on, so this spy is reset after every test.
beforeEach(() => {
  vi.spyOn(userService, 'getVerified').mockImplementation(async (id) => ({
    id,
    role: 'company',
    name: 'Test company',
    verified: true,
  }));
});

afterAll(async () => {
  const companyId = { in: [companyA, companyB] };
  // Registering a project anchors it with M5, so remove the test projects' audit records too.
  // Collect the document ids first: deleting the projects cascades to their documents.
  const projects = await prisma.project.findMany({
    where: { companyId },
    select: { id: true, documents: { select: { id: true } } },
  });
  const refIds = projects.flatMap((p) => [p.id, ...p.documents.map((d) => d.id)]);
  await prisma.auditTrail.deleteMany({ where: { refId: { in: refIds } } });
  await prisma.project.deleteMany({ where: { companyId } });
  await prisma.$disconnect();
});

describe('m4-geofencing', () => {
  it('GET /api/geofencing/health returns ok', async () => {
    const res = await request(app).get('/api/geofencing/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ module: 'm4-geofencing', status: 'ok' });
  });

  describe('POST /projects', () => {
    it('needs a login (401)', async () => {
      const res = await request(app).post('/api/geofencing/projects').send(validBody);
      expect(res.status).toBe(401);
    });

    it('is for companies only (403)', async () => {
      expect((await register(investorToken)).status).toBe(403);
    });

    it('refuses a company that is not verified (403)', async () => {
      vi.spyOn(userService, 'getVerified').mockResolvedValueOnce(null);
      expect((await register(tokenA)).status).toBe(403);
    });

    it('rejects a boundary that is not closed (400)', async () => {
      const res = await register(tokenA, { ...validBody, boundary: boundary.slice(0, -1) });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    });

    it('rejects a boundary with fewer than 3 points (400)', async () => {
      const res = await register(tokenA, {
        ...validBody,
        boundary: [boundary[0], boundary[1], boundary[0]],
      });
      expect(res.status).toBe(400);
    });

    it('rejects an invalid latitude (400)', async () => {
      const bad = boundary.map((p, i) => (i === 1 ? { lat: 95, lng: p.lng } : p));
      expect((await register(tokenA, { ...validBody, boundary: bad })).status).toBe(400);
    });

    it('rejects an unknown district and a missing title (400)', async () => {
      expect((await register(tokenA, { ...validBody, district: 'Atlantis' })).status).toBe(400);
      expect((await register(tokenA, { ...validBody, title: undefined })).status).toBe(400);
    });

    it('refuses land under 0.5 ha or over 5,000 ha (400)', async () => {
      // A square with sides of `size` degrees: 0.0005° is about 0.3 ha, 0.1° about 12,000 ha.
      const square = (size: number) => [
        { lat: 7.29, lng: 80.63 },
        { lat: 7.29, lng: 80.63 + size },
        { lat: 7.29 + size, lng: 80.63 + size },
        { lat: 7.29 + size, lng: 80.63 },
        { lat: 7.29, lng: 80.63 },
      ];
      const small = await register(tokenA, { ...validBody, boundary: square(0.0005) });
      expect(small.status).toBe(400);
      expect(JSON.stringify(small.body.error)).toContain('at least 0.5 hectares');

      const large = await register(tokenA, { ...validBody, boundary: square(0.1) });
      expect(large.status).toBe(400);
      expect(JSON.stringify(large.body.error)).toContain('at most 5000 hectares');
    });

    it('saves the project and its land, and anchors PROJECT_REGISTERED with hashes only', async () => {
      const anchor = vi.spyOn(auditService, 'anchor');
      const res = await register(tokenA);

      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({
        companyId: companyA,
        title: validBody.title,
        district: 'Kandy',
        fundingGoal: 12_000_000,
        expectedReturnPct: 12.5,
        status: 'open',
        boundary,
      });
      expect(res.body.areaHectares).toBeGreaterThan(121);
      expect(res.body.centroid.lat).toBeCloseTo(7.295, 5);
      expect(res.body.anchorId).toMatch(/\S+/);

      expect(res.body.documents).toEqual([
        {
          ...validBody.documents[0],
          id: expect.any(String),
          uploadedAt: expect.any(String),
        },
      ]);

      expect(anchor).toHaveBeenCalledTimes(2);
      const [type, refId, data] = anchor.mock.calls[0];
      expect(type).toBe('PROJECT_REGISTERED');
      expect(refId).toBe(res.body.id);
      expect(data).toEqual({
        projectId: res.body.id,
        companyId: companyA,
        polygonHash: expect.stringMatching(/^[0-9a-f]{64}$/),
        areaHectares: res.body.areaHectares.toFixed(4), // exact decimal strings at column scale
        fundingGoal: '12000000.00',
        documentHashes: [fileHash],
        registeredAt: res.body.createdAt,
      });
      expect(JSON.stringify(data)).not.toContain('80.63'); // no raw coordinates

      const doc = res.body.documents[0];
      expect(anchor.mock.calls[1]).toEqual([
        'DOCUMENT_UPLOADED',
        doc.id,
        {
          documentId: doc.id,
          projectId: res.body.id,
          companyId: companyA,
          documentType: 'LAND_DEED',
          fileHash,
          uploadedAt: doc.uploadedAt,
        },
      ]);
    });

    it('anchors values that can be rebuilt from the saved project', async () => {
      const anchor = vi.spyOn(auditService, 'anchor');
      const documents = [
        { ...validBody.documents[0], fileHash: 'b'.repeat(64) },
        { ...validBody.documents[0], documentType: 'SURVEY_PLAN', fileHash: 'a'.repeat(64) },
      ];
      const res = await register(tokenA, { ...validBody, fundingGoal: 1234.5, documents });
      expect(res.status).toBe(201);

      const saved = await prisma.project.findUniqueOrThrow({
        where: { id: res.body.id },
        include: { polygon: true, documents: true },
      });
      const data = anchor.mock.calls[0][2] as Record<string, unknown>;
      expect(data.fundingGoal).toBe(saved.fundingGoal.toFixed(2));
      expect(data.fundingGoal).toBe('1234.50');
      expect(data.areaHectares).toBe(saved.polygon!.areaHectares.toFixed(4));
      expect(data.documentHashes).toEqual(saved.documents.map((d) => d.fileHash).sort());
      expect(data.documentHashes).toEqual(['a'.repeat(64), 'b'.repeat(64)]);
    });

    it('rejects a fundingGoal with more than 2 decimal places (400)', async () => {
      expect((await register(tokenA, { ...validBody, fundingGoal: 1234.567 })).status).toBe(400);
      expect((await register(tokenA, { ...validBody, fundingGoal: 0.29 })).status).toBe(201);
    });

    it('rejects a document whose fileHash is not a SHA-256 hash (400)', async () => {
      const documents = [{ ...validBody.documents[0], fileHash: 'not-a-hash' }];
      expect((await register(tokenA, { ...validBody, documents })).status).toBe(400);
    });

    it('rejects an unknown document type (400)', async () => {
      const documents = [{ ...validBody.documents[0], documentType: 'PASSPORT' }];
      expect((await register(tokenA, { ...validBody, documents })).status).toBe(400);
    });

    it('still saves the project if anchoring fails', async () => {
      vi.spyOn(auditService, 'anchor').mockRejectedValueOnce(new Error('M5 down'));
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const res = await register(tokenA, { ...validBody, title: 'Saved without anchor' });
      expect(res.status).toBe(201);
      expect(res.body.anchorId).toBeNull();
    });
  });

  describe('GET /projects/mine', () => {
    it('lists only the logged-in company’s projects', async () => {
      await register(tokenB, { ...validBody, title: 'Company B project', status: 'draft' });

      const a = await request(app)
        .get('/api/geofencing/projects/mine')
        .set('Authorization', `Bearer ${tokenA}`);
      expect(a.status).toBe(200);
      expect(a.body.length).toBeGreaterThanOrEqual(2);
      expect(a.body.every((p: { companyId: string }) => p.companyId === companyA)).toBe(true);

      const b = await request(app)
        .get('/api/geofencing/projects/mine')
        .set('Authorization', `Bearer ${tokenB}`);
      expect(b.body).toHaveLength(1);
      expect(b.body[0]).toMatchObject({ title: 'Company B project', status: 'draft' });
    });

    it('is for companies only (403)', async () => {
      const res = await request(app)
        .get('/api/geofencing/projects/mine')
        .set('Authorization', `Bearer ${investorToken}`);
      expect(res.status).toBe(403);
    });
  });

  describe('projectService (for M2 / M3)', () => {
    it('listOpen returns open and funded projects but not drafts or completed', async () => {
      const funded = await register(tokenA, { ...validBody, title: 'Funded project' });
      const completed = await register(tokenA, { ...validBody, title: 'Completed project' });
      await prisma.project.update({ where: { id: funded.body.id }, data: { status: 'funded' } });
      await prisma.project.update({
        where: { id: completed.body.id },
        data: { status: 'completed' },
      });

      const listed = await projectService.listOpen();
      const ids = listed.map((p) => p.id);
      expect(listed.some((p) => p.companyId === companyA && p.status === 'open')).toBe(true);
      expect(ids).toContain(funded.body.id);
      expect(ids).not.toContain(completed.body.id);
      expect(listed.some((p) => p.companyId === companyB)).toBe(false);
      expect(listed.every((p) => p.status === 'open' || p.status === 'funded')).toBe(true);
    });

    it('listOpen gives the marketplace fields and no documents', async () => {
      const listed = await projectService.listOpen();
      const mine = listed.find((p) => p.companyId === companyA)!;
      expect(Object.keys(mine).sort()).toEqual(
        [
          'anchorId',
          'companyId',
          'cropType',
          'district',
          'durationMonths',
          'expectedReturnPct',
          'fundingGoal',
          'id',
          'location',
          'photoUrl',
          'status',
          'title',
        ].sort(),
      );
      expect(mine).toMatchObject({
        district: 'Kandy',
        cropType: 'Tea',
        expectedReturnPct: 12.5,
        durationMonths: 36,
      });
      expect(JSON.stringify(listed)).not.toContain('example.com/deed.pdf');
    });

    it('getById returns a saved project, and null for an unknown id', async () => {
      const [mine] = await projectService.listOpen();
      expect(await projectService.getById(mine.id)).toEqual(mine);
      expect(await projectService.getById(randomUUID())).toBeNull();
    });
  });

  describe('POST /check', () => {
    const check = (body: object, token = investorToken) =>
      request(app).post('/api/geofencing/check').set('Authorization', `Bearer ${token}`).send(body);

    it('says whether a point is inside the project land', async () => {
      const { body: project } = await register(tokenA, { ...validBody, title: 'Check me' });
      const inside = await check({ projectId: project.id, lat: 7.295, lng: 80.635 });
      expect(inside.status).toBe(200);
      expect(inside.body).toEqual({ projectId: project.id, inside: true });

      const outside = await check({ projectId: project.id, lat: 6.9271, lng: 79.8612 });
      expect(outside.body).toEqual({ projectId: project.id, inside: false });
    });

    it('returns 404 for an unknown project and 400 for bad coordinates', async () => {
      expect((await check({ projectId: randomUUID(), lat: 7, lng: 80 })).status).toBe(404);
      expect((await check({ projectId: 'x', lat: 200, lng: 80 })).status).toBe(400);
    });

    it('needs a login (401)', async () => {
      const res = await request(app).post('/api/geofencing/check').send({});
      expect(res.status).toBe(401);
    });
  });

  describe('POST /photos/check', () => {
    const checkPhotoRequest = (
      token: string,
      projectId: string,
      photo?: { data: Buffer; filename: string; contentType: string },
    ) => {
      const req = request(app)
        .post('/api/geofencing/photos/check')
        .set('Authorization', `Bearer ${token}`)
        .field('projectId', projectId);
      return photo
        ? req.attach('photo', photo.data, {
            filename: photo.filename,
            contentType: photo.contentType,
          })
        : req;
    };
    const jpeg = (data: Buffer) => ({ data, filename: 'site.jpg', contentType: 'image/jpeg' });

    it('says a photo taken inside the land is inside', async () => {
      const { body: project } = await register(tokenA, { ...validBody, title: 'Photo inside' });
      const data = buildJpeg({
        lat: 7.295,
        lng: 80.635,
        takenAt: '2026:12:10 09:30:00',
        offset: '+05:30',
        make: 'Google',
        model: 'Pixel 8',
      });
      const res = await checkPhotoRequest(tokenA, project.id, jpeg(data));
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        projectId: project.id,
        hasGps: true,
        inside: true,
        takenAt: '2026-12-10T04:00:00.000Z',
        device: 'Google Pixel 8',
      });
      expect(res.body.lat).toBeCloseTo(7.295, 5);
      expect(res.body.lng).toBeCloseTo(80.635, 5);
      expect(res.body.photoHash).toBe(createHash('sha256').update(data).digest('hex'));
    });

    it('says a photo taken elsewhere is outside', async () => {
      const { body: project } = await register(tokenA, { ...validBody, title: 'Photo outside' });
      const res = await checkPhotoRequest(
        tokenA,
        project.id,
        jpeg(buildJpeg({ lat: 6.9271, lng: 79.8612 })),
      );
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ hasGps: true, inside: false });
    });

    it('reports a photo without GPS data as inside: null', async () => {
      const { body: project } = await register(tokenA, { ...validBody, title: 'Photo no GPS' });
      const res = await checkPhotoRequest(tokenA, project.id, jpeg(buildJpeg()));
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        projectId: project.id,
        hasGps: false,
        lat: null,
        lng: null,
        inside: null,
        takenAt: null,
        device: null,
      });
      expect(res.body.photoHash).toMatch(/^[0-9a-f]{64}$/);
    });

    it("returns 404 for another company's project", async () => {
      const { body: project } = await register(tokenA, { ...validBody, title: 'Not yours' });
      const res = await checkPhotoRequest(
        tokenB,
        project.id,
        jpeg(buildJpeg({ lat: 7.295, lng: 80.635 })),
      );
      expect(res.status).toBe(404);
    });

    it('returns 404 for an unknown project', async () => {
      const res = await checkPhotoRequest(tokenA, randomUUID(), jpeg(buildJpeg()));
      expect(res.status).toBe(404);
    });

    it('returns 400 when the photo is missing or the file type is not allowed', async () => {
      const { body: project } = await register(tokenA, { ...validBody, title: 'Bad upload' });
      expect((await checkPhotoRequest(tokenA, project.id)).status).toBe(400);
      const text = { data: Buffer.from('hello'), filename: 'a.txt', contentType: 'text/plain' };
      expect((await checkPhotoRequest(tokenA, project.id, text)).status).toBe(400);
    });

    it('accepts JPEG only: PNG and PDF are refused (400)', async () => {
      const { body: project } = await register(tokenA, { ...validBody, title: 'JPEG only' });
      for (const contentType of ['image/png', 'application/pdf']) {
        const file = { data: Buffer.from('not a jpeg'), filename: 'site', contentType };
        const res = await checkPhotoRequest(tokenA, project.id, file);
        expect(res.status).toBe(400);
        expect(res.body.error.message).toBe('The photo must be a JPEG');
      }
    });

    it('needs a login (401) and the company role (403)', async () => {
      const anon = await request(app).post('/api/geofencing/photos/check');
      expect(anon.status).toBe(401);
      const investor = await checkPhotoRequest(investorToken, randomUUID(), jpeg(buildJpeg()));
      expect(investor.status).toBe(403);
    });
  });
});
