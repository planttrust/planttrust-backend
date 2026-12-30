import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../app';
import { SESSION_COOKIE, signToken } from '../../shared/auth';
import { prisma } from '../../shared/prisma';
import { hashEvent, sha256 } from './m5.hashing';
import { auditService } from './m5.service';

const app = createApp();

describe('m5-audit', () => {
  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('GET /api/audit/health returns ok', async () => {
    const res = await request(app).get('/api/audit/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ module: 'm5-audit', status: 'ok' });
  });

  describe('audit API', () => {
    let refId: string;

    beforeEach(() => {
      refId = 'test-m5-api-' + randomUUID();
    });

    afterEach(async () => {
      await prisma.auditTrail.deleteMany({ where: { refId } });
    });

    const verify = (hash: string) =>
      request(app).get('/api/audit/verify/' + encodeURIComponent(hash));
    const dashboard = () => request(app).get('/api/audit/dashboard');
    const regulatorDashboard = () =>
      dashboard().set(
        'Cookie',
        SESSION_COOKIE + '=' + signToken({ id: 'test-regulator', role: 'regulator' }),
      );

    it('publicly returns the stored status for a pending hash', async () => {
      const receipt = await auditService.anchor('PROJECT_REGISTERED', refId, { fundingGoal: 100 });

      const res = await verify(receipt.hash);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        hash: receipt.hash,
        status: 'pending',
        txHash: null,
        ledgerIndex: null,
        anchoredAt: null,
      });
    });

    it('serializes the stored ledger index and timestamp for an anchored hash', async () => {
      const hash = sha256(refId);
      const txHash = 'F'.repeat(64);
      const anchoredAt = new Date('2026-11-29T04:30:00.000Z');
      await prisma.auditTrail.create({
        data: {
          type: 'PROJECT_REGISTERED',
          refId,
          hash,
          status: 'anchored',
          txHash,
          ledgerIndex: 9007199254740993n,
          anchoredAt,
        },
      });

      const res = await verify(hash);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        hash,
        status: 'anchored',
        txHash,
        ledgerIndex: '9007199254740993',
        anchoredAt: '2026-11-29T04:30:00.000Z',
      });
    });

    it('returns 404 for an unknown valid hash', async () => {
      const res = await verify(sha256(refId));

      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
    });

    it.each(['bad-hash', 'A'.repeat(64), 'g'.repeat(64), 'a'.repeat(64) + '\n'])(
      'returns 400 for invalid hash %j',
      async (hash) => {
        const res = await verify(hash);

        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('VALIDATION_ERROR');
      },
    );

    it('returns 401 for missing or invalid dashboard credentials', async () => {
      const responses = await Promise.all([
        dashboard(),
        dashboard().set('Authorization', 'Bearer invalid'),
      ]);

      for (const res of responses) {
        expect(res.status).toBe(401);
        expect(res.body.error.code).toBe('UNAUTHORIZED');
      }
    });

    it.each(['investor', 'company', 'admin'] as const)(
      'returns 403 for an authenticated %s on the dashboard',
      async (role) => {
        const res = await dashboard().set(
          'Authorization',
          'Bearer ' + signToken({ id: 'test-user', role }),
        );

        expect(res.status).toBe(403);
        expect(res.body.error.code).toBe('FORBIDDEN');
      },
    );

    const recentEvents = () => request(app).get('/api/audit/dashboard/events');

    it('restricts recent audit events to regulators', async () => {
      expect((await recentEvents()).status).toBe(401);
      const res = await recentEvents().set(
        'Authorization',
        'Bearer ' + signToken({ id: 'test-investor', role: 'investor' }),
      );
      expect(res.status).toBe(403);
    });

    it('lists recent audits with exact transaction metadata and no internal fields', async () => {
      const hash = sha256(refId);
      const pendingHash = sha256(refId + '-pending');
      const createdAt = new Date('2026-12-21T04:30:00.000Z');
      const anchoredAt = new Date('2026-12-22T04:30:00.000Z');
      await prisma.auditTrail.createMany({
        data: [
          { type: 'GENESIS', refId, hash: pendingHash, createdAt },
          {
            type: 'PROJECT_REGISTERED',
            refId,
            hash,
            createdAt: anchoredAt,
            anchoredAt,
            status: 'anchored',
            txHash: 'A'.repeat(64),
            ledgerIndex: 9007199254740993n,
          },
        ],
      });
      const res = await recentEvents().set(
        'Cookie',
        SESSION_COOKIE + '=' + signToken({ id: 'test-regulator', role: 'regulator' }),
      );

      expect(res.status).toBe(200);
      expect(res.body.length).toBeLessThanOrEqual(20);
      const fixtures = res.body.filter((event: { hash: string }) =>
        [hash, pendingHash].includes(event.hash),
      );
      expect(fixtures).toEqual([
        {
          hash,
          status: 'anchored',
          txHash: 'A'.repeat(64),
          ledgerIndex: '9007199254740993',
          anchoredAt: anchoredAt.toISOString(),
          createdAt: anchoredAt.toISOString(),
          type: 'PROJECT_REGISTERED',
        },
        {
          hash: pendingHash,
          status: 'pending',
          txHash: null,
          ledgerIndex: null,
          anchoredAt: null,
          createdAt: createdAt.toISOString(),
          type: 'GENESIS',
        },
      ]);
    });

    it('counts stored events by status and includes GENESIS', async () => {
      const before = await regulatorDashboard();
      expect(before.status).toBe(200);
      await prisma.auditTrail.createMany({
        data: [
          { type: 'GENESIS', refId, hash: sha256(refId + '-genesis'), status: 'anchored' },
          { type: 'PROJECT_REGISTERED', refId, hash: sha256(refId + '-project') },
          { type: 'DOCUMENT_UPLOADED', refId, hash: sha256(refId + '-document') },
        ],
      });

      const res = await regulatorDashboard();
      const pendingAfter = await prisma.auditTrail.count({ where: { status: 'pending' } });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        anchoredEvents: before.body.anchoredEvents + 1,
        pendingAnchors: expect.any(Number),
        companies: [],
      });
      // M4 can insert pending audit rows while the suite is running.
      expect(res.body.pendingAnchors).toBeGreaterThanOrEqual(before.body.pendingAnchors + 2);
      expect(res.body.pendingAnchors).toBeLessThanOrEqual(pendingAfter);
    });

    it('returns zero counts when the audit aggregate is empty', async () => {
      vi.spyOn(prisma.auditTrail, 'groupBy').mockResolvedValueOnce([]);

      const res = await regulatorDashboard();

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ anchoredEvents: 0, pendingAnchors: 0, companies: [] });
    });
  });

  describe('auditService.anchor', () => {
    const type = 'PROJECT_REGISTERED';
    let refId: string;

    beforeEach(() => {
      refId = 'test-m5-' + randomUUID();
    });

    afterEach(async () => {
      await prisma.auditTrail.deleteMany({ where: { type, refId } });
    });

    it('persists a pending record and returns its UUID and stored receipt values', async () => {
      const data = { companyId: 'company-1', fundingGoal: 100, areaHectares: 2.5 };

      const receipt = await auditService.anchor(type, refId, data);
      const row = await prisma.auditTrail.findUniqueOrThrow({ where: { id: receipt.anchorId } });

      expect(row).toMatchObject({ type, refId, status: 'pending', txHash: null });
      expect(row.id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
      expect(receipt).toEqual({
        anchorId: row.id,
        hash: hashEvent(type, refId, data),
        status: 'pending',
        txHash: null,
      });
      expect(row.hash).toBe(receipt.hash);
    });

    it('deduplicates identical and reordered payloads', async () => {
      const data = { companyId: 'company-1', fundingGoal: 100 };
      const first = await auditService.anchor(type, refId, data);

      expect(await auditService.anchor(type, refId, data)).toEqual(first);
      expect(
        await auditService.anchor(type, refId, { fundingGoal: 100, companyId: 'company-1' }),
      ).toEqual(first);
      expect(await prisma.auditTrail.count({ where: { type, refId } })).toBe(1);
    });

    it('returns the current stored receipt for an already anchored event', async () => {
      const data = { fundingGoal: 100 };
      const pending = await auditService.anchor(type, refId, data);
      const txHash = 'a'.repeat(64);
      await prisma.auditTrail.update({
        where: { id: pending.anchorId },
        data: { status: 'anchored', txHash },
      });

      expect(await auditService.anchor(type, refId, data)).toEqual({
        ...pending,
        status: 'anchored',
        txHash,
      });
    });

    it('converges on one receipt when identical events are submitted concurrently', async () => {
      const data = { fundingGoal: 100 };
      const results = await Promise.allSettled(
        Array.from({ length: 8 }, () => auditService.anchor(type, refId, data)),
      );

      const rows = await prisma.auditTrail.findMany({ where: { type, refId } });
      expect(rows).toHaveLength(1);
      const [row] = rows;
      for (const result of results) {
        expect(result).toEqual({
          status: 'fulfilled',
          value: { anchorId: row.id, hash: row.hash, status: 'pending', txHash: null },
        });
      }
    });

    it('creates distinct records for changed event data with the same reference', async () => {
      const first = await auditService.anchor(type, refId, { fundingGoal: 100 });
      const second = await auditService.anchor(type, refId, { fundingGoal: 101 });

      expect(second.anchorId).not.toBe(first.anchorId);
      expect(second.hash).not.toBe(first.hash);
      expect(await prisma.auditTrail.count({ where: { type, refId } })).toBe(2);
    });

    it('rejects the request when the database write fails', async () => {
      const failure = new Error('Database unavailable');
      vi.spyOn(prisma.auditTrail, 'createMany').mockRejectedValueOnce(failure);

      await expect(auditService.anchor(type, refId, { fundingGoal: 100 })).rejects.toBe(failure);
      expect(await prisma.auditTrail.count({ where: { type, refId } })).toBe(0);
    });
  });
});
