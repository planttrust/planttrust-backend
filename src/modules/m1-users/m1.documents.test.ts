import { randomUUID } from 'node:crypto';
import { access } from 'node:fs/promises';
import path from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../app';
import { env } from '../../config/env';
import { prisma } from '../../shared/prisma';
import { removeFile } from '../../shared/storage';
import { auditService } from '../m5-audit/m5.service';
import { settleDocumentJobs } from './m1.documents';
import { readDocument } from './m1.ocr';

// The real reader downloads language data and takes seconds; tests use a stand-in.
vi.mock('./m1.ocr', () => ({ readDocument: vi.fn() }));
const ocr = vi.mocked(readDocument);

const app = createApp();
const run = randomUUID().slice(0, 8);
const emailFor = (who: string) => `test-m1doc-${run}-${who}@planttrust.test`;
const password = 'correct-horse-9';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
// Each file is different, so no test hits the "already uploaded" rule by accident.
const png = () => Buffer.concat([PNG_SIGNATURE, Buffer.from(randomUUID())]);
const pdf = () => Buffer.from(`%PDF-1.4\n${randomUUID()}`);
const DEED_TEXT = 'DEED OF TRANSFER No. 1234 Land called Hantana Estate, Kandy District';

const companyA = request.agent(app);
const companyB = request.agent(app);
const investor = request.agent(app);

function signUpCompany(agent: typeof companyA, who: string) {
  return agent.post('/api/users/register').send({
    role: 'company',
    name: `Doc Rep ${who}`,
    email: emailFor(who),
    password,
    company: {
      companyName: `Doc Estates ${who} (Pvt) Ltd`,
      registrationNumber: `PV-DOC-${run}-${who}`,
      contactEmail: emailFor(`${who}-contact`),
    },
  });
}

function uploadAs(
  agent: typeof companyA,
  file: Buffer,
  { name = 'deed.png', type = 'image/png', documentType = 'LAND_DEED' } = {},
) {
  return agent
    .post('/api/users/documents')
    .field('documentType', documentType)
    .attach('file', file, { filename: name, contentType: type });
}

beforeAll(async () => {
  expect((await signUpCompany(companyA, 'a')).status).toBe(201);
  expect((await signUpCompany(companyB, 'b')).status).toBe(201);
  const inv = await investor
    .post('/api/users/register')
    .send({ role: 'investor', name: 'Doc Investor', email: emailFor('inv'), password });
  expect(inv.status).toBe(201);
});

beforeEach(() => {
  ocr.mockReset();
  ocr.mockResolvedValue({ text: DEED_TEXT, confidence: 91.5 });
});

afterAll(async () => {
  await settleDocumentJobs();
  const users = await prisma.user.findMany({
    where: { email: { startsWith: `test-m1doc-${run}-` } },
    select: { id: true },
  });
  const docs = await prisma.companyDocument.findMany({
    where: { userId: { in: users.map((u) => u.id) } },
  });
  await Promise.all(docs.map((d) => removeFile(d.storagePath)));
  await prisma.auditTrail.deleteMany({ where: { refId: { in: docs.map((d) => d.id) } } });
  await prisma.user.deleteMany({ where: { id: { in: users.map((u) => u.id) } } });
  await prisma.$disconnect();
});

describe('m1 company documents', () => {
  describe('POST /api/users/documents', () => {
    it('saves a PNG, anchors its hash, and reads it in the background', async () => {
      const file = png();
      const res = await uploadAs(companyA, file);
      expect(res.status).toBe(202);
      expect(res.body).toMatchObject({
        documentType: 'LAND_DEED',
        originalName: 'deed.png',
        mimeType: 'image/png',
        sizeBytes: file.length,
        status: 'processing',
        processedAt: null,
      });
      expect(res.body.fileHash).toMatch(/^[0-9a-f]{64}$/);
      expect(res.body).not.toHaveProperty('storagePath');

      // The fingerprint is on the audit trail as DOCUMENT_UPLOADED for this document.
      const anchor = await prisma.auditTrail.findUnique({ where: { id: res.body.anchorId } });
      expect(anchor).toMatchObject({ type: 'DOCUMENT_UPLOADED', refId: res.body.id });

      // The file was saved where the row says.
      const row = await prisma.companyDocument.findUniqueOrThrow({ where: { id: res.body.id } });
      await expect(access(path.join(env.UPLOAD_DIR, row.storagePath))).resolves.toBeUndefined();

      await settleDocumentJobs();
      const detail = await companyA.get(`/api/users/documents/${res.body.id}`);
      expect(detail.status).toBe(200);
      expect(detail.body).toMatchObject({
        status: 'read',
        ocrText: DEED_TEXT,
        ocrConfidence: 91.5,
      });
      expect(detail.body.processedAt).toEqual(expect.any(String));
      expect(ocr).toHaveBeenCalledWith(expect.any(Buffer), 'image/png');
    });

    it('reads a PDF with text', async () => {
      ocr.mockResolvedValue({ text: DEED_TEXT, confidence: null });
      const res = await uploadAs(companyA, pdf(), {
        name: 'registration.pdf',
        type: 'application/pdf',
        documentType: 'BUSINESS_REGISTRATION',
      });
      expect(res.status).toBe(202);
      await settleDocumentJobs();
      const detail = await companyA.get(`/api/users/documents/${res.body.id}`);
      expect(detail.body).toMatchObject({ status: 'read', ocrConfidence: null });
    });

    it('marks a document needs_review when almost no text is found', async () => {
      ocr.mockResolvedValue({ text: 'x', confidence: 12 });
      const res = await uploadAs(companyA, png());
      await settleDocumentJobs();
      const detail = await companyA.get(`/api/users/documents/${res.body.id}`);
      expect(detail.body).toMatchObject({ status: 'needs_review', ocrText: 'x' });
    });

    it('marks a document failed when the reader crashes', async () => {
      ocr.mockRejectedValue(new Error('reader crashed'));
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const res = await uploadAs(companyA, png());
      expect(res.status).toBe(202);
      await settleDocumentJobs();
      const detail = await companyA.get(`/api/users/documents/${res.body.id}`);
      expect(detail.body).toMatchObject({ status: 'failed', ocrText: null });
    });

    it('still saves the document when anchoring fails', async () => {
      vi.spyOn(auditService, 'anchor').mockRejectedValue(new Error('audit down'));
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const res = await uploadAs(companyA, png());
      expect(res.status).toBe(202);
      expect(res.body.anchorId).toBeNull();
    });

    it('refuses the same file twice and keeps no extra file', async () => {
      const file = png();
      expect((await uploadAs(companyA, file)).status).toBe(202);
      const before = await prisma.companyDocument.count();
      const again = await uploadAs(companyA, file);
      expect(again.status).toBe(409);
      expect(await prisma.companyDocument.count()).toBe(before);
    });

    it('needs a login', async () => {
      const res = await uploadAs(request.agent(app), png());
      expect(res.status).toBe(401);
    });

    it('is for companies only', async () => {
      const res = await uploadAs(investor, png());
      expect(res.status).toBe(403);
    });

    it('needs a file', async () => {
      const res = await companyA.post('/api/users/documents').field('documentType', 'LAND_DEED');
      expect(res.status).toBe(400);
    });

    it('needs a known document type', async () => {
      const res = await uploadAs(companyA, png(), { documentType: 'PASSPORT' });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    });

    it('refuses other file types', async () => {
      const res = await uploadAs(companyA, Buffer.from('hello'), {
        name: 'notes.txt',
        type: 'text/plain',
      });
      expect(res.status).toBe(400);
    });

    it('refuses a file whose content does not match its type', async () => {
      const res = await uploadAs(companyA, Buffer.from('not really a png'), { name: 'fake.png' });
      expect(res.status).toBe(400);
      expect(res.body.error.message).toContain('does not match');
    });

    it('refuses files over 10 MB', async () => {
      const big = Buffer.concat([PNG_SIGNATURE, Buffer.alloc(10 * 1024 * 1024)]);
      const res = await uploadAs(companyA, big);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('UPLOAD_ERROR');
    });
  });

  describe('GET /api/users/documents', () => {
    it("lists only the company's own documents, newest first, without the text", async () => {
      const mine = await uploadAs(companyB, png(), { documentType: 'OTHER' });
      const res = await companyB.get('/api/users/documents');
      expect(res.status).toBe(200);
      expect(res.body[0].id).toBe(mine.body.id);
      expect(res.body[0]).not.toHaveProperty('ocrText');
      expect(res.body[0]).not.toHaveProperty('storagePath');

      const aIds = (await companyA.get('/api/users/documents')).body.map(
        (d: { id: string }) => d.id,
      );
      expect(aIds).not.toContain(mine.body.id);
    });

    it('is for companies only', async () => {
      expect((await investor.get('/api/users/documents')).status).toBe(403);
    });
  });

  describe('GET /api/users/documents/:id', () => {
    it("gives 404 for another company's document", async () => {
      const theirs = await uploadAs(companyB, png());
      const res = await companyA.get(`/api/users/documents/${theirs.body.id}`);
      expect(res.status).toBe(404);
    });

    it('gives 404 for an unknown id', async () => {
      const res = await companyA.get(`/api/users/documents/${randomUUID()}`);
      expect(res.status).toBe(404);
    });
  });
});
