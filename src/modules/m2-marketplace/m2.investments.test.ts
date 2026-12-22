import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../app';
import { signToken } from '../../shared/auth';
import { prisma } from '../../shared/prisma';
import { userService } from '../m1-users/m1.service';
import { projectService, type ProjectSummary } from '../m4-geofencing/m4.service';
import { auditService, trustIndexService } from '../m5-audit/m5.service';
import { investmentEscrowService } from './m2.escrowService';
import { investmentService } from './m2.investmentService';
import { escrowService } from './m2.service';

vi.mock('../../shared/prisma', () => ({
  prisma: {
    $transaction: vi.fn(),
    $queryRaw: vi.fn(),
    investment: { aggregate: vi.fn(), findMany: vi.fn(), findUnique: vi.fn() },
  },
}));

const transactionMock = prisma.$transaction as unknown as ReturnType<typeof vi.fn>;
const investorToken = signToken({ id: 'inv-user', role: 'investor' });
const otherToken = signToken({ id: 'other-user', role: 'investor' });
const adminToken = signToken({ id: 'admin-1', role: 'admin' });
const companyToken = signToken({ id: 'co-1', role: 'company' });
const regulatorToken = signToken({ id: 'reg-1', role: 'regulator' });
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

const project: ProjectSummary = {
  id: 'project-1',
  companyId: 'company-1',
  title: 'Tea',
  location: 'Kandy',
  fundingGoal: 1000,
  status: 'open',
  district: 'Kandy',
  cropType: 'Tea',
  photoUrl: null,
  expectedReturnPct: 12,
  durationMonths: 24,
  anchorId: null,
};

const investorUser = { id: 'inv-user', role: 'investor', name: 'N', verified: true } as const;

const tx = {
  $executeRaw: vi.fn(),
  $queryRaw: vi.fn(),
  investment: { create: vi.fn(), aggregate: vi.fn() },
  escrowRecord: { create: vi.fn() },
};

function row(over: Record<string, unknown> = {}, state = 'PENDING') {
  return {
    id: 'i-1',
    investorId: 'inv-user',
    projectId: 'project-1',
    amount: '100.00',
    trustIndexSnapshot: 50,
    createdAt: new Date('2026-12-01T10:00:00.000Z'),
    escrowRecord: { id: 'e-1', investmentId: 'i-1', state, transitions: [] },
    ...over,
  };
}

const post = (body: unknown, token = investorToken) =>
  request(createApp())
    .post('/api/marketplace/investments')
    .set(bearer(token))
    .send(body as object);

beforeEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(userService, 'getVerified').mockResolvedValue(investorUser);
  vi.spyOn(projectService, 'getById').mockResolvedValue(project);
  vi.spyOn(trustIndexService, 'get').mockResolvedValue({
    companyId: 'company-1',
    score: 72,
    components: { verification: 72 },
    updatedAt: '2026-12-01T00:00:00.000Z',
  });
  vi.spyOn(auditService, 'anchor').mockResolvedValue({} as never);
  tx.$executeRaw.mockResolvedValue(1);
  // Database time, and nothing for the expiry sweep to do.
  tx.$queryRaw.mockResolvedValue([{ now: new Date('2026-12-01T10:00:00.000Z') }]);
  vi.mocked(prisma.$queryRaw).mockResolvedValue([{ now: new Date('2026-12-01T10:00:00.000Z') }]);
  vi.mocked(prisma.investment.findMany).mockResolvedValue([]);
  tx.investment.aggregate.mockResolvedValue({ _sum: { amount: null } });
  // Echoes the saved snapshot, so the response and audit payload follow what was written.
  tx.investment.create.mockImplementation(
    async ({ data }: { data: { trustIndexSnapshot: number | null } }) => ({
      id: 'i-1',
      investorId: 'inv-user',
      projectId: 'project-1',
      amount: '100.00',
      trustIndexSnapshot: data.trustIndexSnapshot,
      createdAt: new Date('2026-12-01T10:00:00.000Z'),
    }),
  );
  tx.escrowRecord.create.mockResolvedValue({ id: 'e-1', investmentId: 'i-1', state: 'PENDING' });
  transactionMock.mockImplementation(async (fn: unknown) =>
    (fn as (t: unknown) => Promise<unknown>)(tx),
  );
});

describe('POST /investments', () => {
  it('creates an investment with a PENDING escrow and a Trust Index snapshot', async () => {
    const res = await post({ projectId: 'project-1', amount: 100 });

    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      id: 'i-1',
      investorId: 'inv-user',
      projectId: 'project-1',
      amount: 100,
      trustIndexSnapshot: 72,
      state: 'PENDING',
      createdAt: '2026-12-01T10:00:00.000Z',
      expiresAt: '2026-12-01T10:30:00.000Z',
    });
    expect(trustIndexService.get).toHaveBeenCalledWith('company-1');
    expect(tx.investment.create.mock.calls[0][0].data).toMatchObject({
      investorId: 'inv-user',
      projectId: 'project-1',
      amount: '100.00',
      trustIndexSnapshot: 72,
    });
    expect(tx.escrowRecord.create.mock.calls[0][0].data).toEqual({
      investmentId: 'i-1',
      state: 'PENDING',
    });
  });

  it.each<[string, number, Record<string, number>, number | null]>([
    ['empty components with the placeholder 50', 50, {}, null],
    ['a calculated score of 50', 50, { verification: 50 }, 50],
    ['another calculated score', 83.5, { verification: 90, delivery: 77 }, 83.5],
  ])('saves the right Trust Index snapshot for %s', async (_n, score, components, expected) => {
    vi.mocked(trustIndexService.get).mockResolvedValue({
      companyId: 'company-1',
      score,
      components,
      updatedAt: '2026-12-01T00:00:00.000Z',
    });

    const res = await post({ projectId: 'project-1', amount: 100 });

    expect(res.status).toBe(201);
    expect(tx.investment.create.mock.calls[0][0].data.trustIndexSnapshot).toBe(expected);
    expect(res.body.trustIndexSnapshot).toBe(expected);
    expect(auditService.anchor).toHaveBeenCalledWith('INVESTMENT_CREATED', 'i-1', {
      investorId: 'inv-user',
      projectId: 'project-1',
      amount: 100,
      trustIndexSnapshot: expected,
    });
  });

  it('uses the investor id from the token and ignores one in the body', async () => {
    await post({ projectId: 'project-1', amount: 100, investorId: 'attacker' });
    expect(userService.getVerified).toHaveBeenCalledWith('inv-user');
    expect(tx.investment.create.mock.calls[0][0].data.investorId).toBe('inv-user');
  });

  it('creates both rows in one transaction and writes nothing if the escrow insert fails', async () => {
    tx.escrowRecord.create.mockRejectedValue(new Error('db'));
    const res = await post({ projectId: 'project-1', amount: 100 });
    expect(res.status).toBe(500);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(auditService.anchor).not.toHaveBeenCalled();
  });

  it('anchors INVESTMENT_CREATED after the transaction, with the contract payload', async () => {
    const order: string[] = [];
    transactionMock.mockImplementation(async (fn: unknown) => {
      const r = await (fn as (t: unknown) => Promise<unknown>)(tx);
      order.push('commit');
      return r;
    });
    vi.mocked(auditService.anchor).mockImplementation(async () => {
      order.push('anchor');
      return {} as never;
    });

    await post({ projectId: 'project-1', amount: 100 });

    expect(order).toEqual(['commit', 'anchor']);
    expect(auditService.anchor).toHaveBeenCalledWith('INVESTMENT_CREATED', 'i-1', {
      investorId: 'inv-user',
      projectId: 'project-1',
      amount: 100,
      trustIndexSnapshot: 72,
    });
  });

  it('still returns 201 when the audit call fails', async () => {
    vi.mocked(auditService.anchor).mockRejectedValue(new Error('chain'));
    expect((await post({ projectId: 'project-1', amount: 100 })).status).toBe(201);
  });

  it('accepts the exact remaining amount, counting PENDING and funded escrow states', async () => {
    tx.investment.aggregate.mockResolvedValue({ _sum: { amount: '900.00' } });
    expect((await post({ projectId: 'project-1', amount: 100 })).status).toBe(201);
    expect(tx.investment.aggregate.mock.calls[0][0]).toMatchObject({
      where: {
        projectId: 'project-1',
        OR: [
          { escrowRecord: { is: { state: { in: ['COMMITTED', 'LOCKED', 'RELEASED'] } } } },
          {
            createdAt: { gt: new Date('2026-12-01T09:30:00.000Z') },
            escrowRecord: { is: { state: 'PENDING' } },
          },
        ],
      },
    });
  });

  it('returns 409 when the amount is above the remaining funding', async () => {
    tx.investment.aggregate.mockResolvedValue({ _sum: { amount: '900.00' } });
    const res = await post({ projectId: 'project-1', amount: 100.01 });
    expect(res.status).toBe(409);
    expect(tx.investment.create).not.toHaveBeenCalled();
  });

  it('reports the remaining funding with exactly two decimal places', async () => {
    tx.investment.aggregate.mockResolvedValue({ _sum: { amount: '900.00' } });
    const res = await post({ projectId: 'project-1', amount: 100.01 });
    expect(res.body.error.message).toBe('The amount is more than the remaining funding (100.00)');
  });

  it('accepts the exact remaining cents without float drift (0.1 + 0.2 = 0.3)', async () => {
    vi.mocked(projectService.getById).mockResolvedValue({ ...project, fundingGoal: 0.3 });
    tx.investment.aggregate.mockResolvedValue({ _sum: { amount: '0.10' } });
    expect((await post({ projectId: 'project-1', amount: 0.2 })).status).toBe(201);
    expect(tx.investment.create.mock.calls[0][0].data.amount).toBe('0.20');
  });

  it('rejects one cent above the remaining cents', async () => {
    vi.mocked(projectService.getById).mockResolvedValue({ ...project, fundingGoal: 0.3 });
    tx.investment.aggregate.mockResolvedValue({ _sum: { amount: '0.10' } });
    const res = await post({ projectId: 'project-1', amount: 0.21 });
    expect(res.status).toBe(409);
    expect(res.body.error.message).toContain('(0.20)');
  });

  it('accepts the largest allowed amount 999999999999.99 and writes it exactly', async () => {
    vi.mocked(projectService.getById).mockResolvedValue({
      ...project,
      fundingGoal: 999999999999.99,
    });
    expect((await post({ projectId: 'project-1', amount: 999999999999.99 })).status).toBe(201);
    expect(tx.investment.create.mock.calls[0][0].data.amount).toBe('999999999999.99');
  });

  it('returns 409 when the goal is already reached', async () => {
    tx.investment.aggregate.mockResolvedValue({ _sum: { amount: '1000.00' } });
    expect((await post({ projectId: 'project-1', amount: 1 })).status).toBe(409);
  });

  it.each([0, -5, '100', null, 1e16, 1000000000000, 10.123, 1.005, 1e-7, 0.001])(
    'returns 400 for amount %s',
    async (amount) => {
      expect((await post({ projectId: 'project-1', amount })).status).toBe(400);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    },
  );

  it('returns 400 for a missing projectId', async () => {
    expect((await post({ amount: 10 })).status).toBe(400);
  });

  it('returns 404 for an unknown project', async () => {
    vi.mocked(projectService.getById).mockResolvedValue(null);
    expect((await post({ projectId: 'nope', amount: 10 })).status).toBe(404);
  });

  it.each(['draft', 'funded', 'completed'] as const)(
    'returns 409 for a %s project',
    async (status) => {
      vi.mocked(projectService.getById).mockResolvedValue({ ...project, status });
      expect((await post({ projectId: 'project-1', amount: 10 })).status).toBe(409);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    },
  );

  it('returns 403 when the investor is missing or not verified', async () => {
    vi.mocked(userService.getVerified).mockResolvedValue(null);
    expect((await post({ projectId: 'project-1', amount: 10 })).status).toBe(403);
    expect(projectService.getById).not.toHaveBeenCalled();
  });

  it('returns 403 when the user found is not an investor or not verified', async () => {
    vi.mocked(userService.getVerified).mockResolvedValue({ ...investorUser, role: 'company' });
    expect((await post({ projectId: 'project-1', amount: 10 })).status).toBe(403);
    vi.mocked(userService.getVerified).mockResolvedValue({ ...investorUser, verified: false });
    expect((await post({ projectId: 'project-1', amount: 10 })).status).toBe(403);
  });

  it('returns 401 without a token and 403 for other roles', async () => {
    const body = { projectId: 'project-1', amount: 10 };
    expect(
      (await request(createApp()).post('/api/marketplace/investments').send(body)).status,
    ).toBe(401);
    for (const t of [companyToken, adminToken, regulatorToken]) {
      expect((await post(body, t)).status).toBe(403);
    }
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});

describe('commit and cancel routes', () => {
  it('commit calls the escrow service as the logged-in investor', async () => {
    const spy = vi.spyOn(investmentEscrowService, 'commit').mockResolvedValue({ state: 'LOCKED' });
    const res = await request(createApp())
      .post('/api/marketplace/investments/i-1/commit')
      .set(bearer(investorToken));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ state: 'LOCKED' });
    expect(spy).toHaveBeenCalledWith('i-1', { id: 'inv-user', role: 'investor' });
  });

  it('commit: 401 without login, 403 for an admin', async () => {
    const spy = vi.spyOn(investmentEscrowService, 'commit');
    const url = '/api/marketplace/investments/i-1/commit';
    expect((await request(createApp()).post(url)).status).toBe(401);
    expect((await request(createApp()).post(url).set(bearer(adminToken))).status).toBe(403);
    expect(spy).not.toHaveBeenCalled();
  });

  it('cancel works for an investor and an admin', async () => {
    const spy = vi
      .spyOn(investmentEscrowService, 'cancel')
      .mockResolvedValue({ state: 'CANCELLED' });
    const url = '/api/marketplace/investments/i-1/cancel';
    for (const t of [investorToken, adminToken]) {
      const res = await request(createApp()).post(url).set(bearer(t));
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ state: 'CANCELLED' });
    }
    expect(spy.mock.calls[1][1]).toEqual({ id: 'admin-1', role: 'admin' });
  });

  it('cancel: 401 without login, 403 for a company or regulator', async () => {
    const url = '/api/marketplace/investments/i-1/cancel';
    expect((await request(createApp()).post(url)).status).toBe(401);
    expect((await request(createApp()).post(url).set(bearer(companyToken))).status).toBe(403);
    expect((await request(createApp()).post(url).set(bearer(regulatorToken))).status).toBe(403);
  });

  it.each(['commit', 'cancel'])(
    '%s on another investor’s investment answers exactly like an unknown id',
    async (action) => {
      const send = () =>
        request(createApp())
          .post(`/api/marketplace/investments/i-1/${action}`)
          .set(bearer(otherToken));

      vi.mocked(prisma.investment.findUnique).mockResolvedValueOnce(row() as never);
      const foreign = await send();
      vi.mocked(prisma.investment.findUnique).mockResolvedValueOnce(null);
      const unknown = await send();

      expect(foreign.status).toBe(404);
      expect(unknown.status).toBe(404);
      expect(foreign.body).toEqual(unknown.body);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    },
  );
});

describe('GET /investments/mine and /investments/:id', () => {
  it('lists only the logged-in investor’s investments', async () => {
    vi.mocked(prisma.investment.findMany).mockResolvedValue([row()] as never);
    const res = await request(createApp())
      .get('/api/marketplace/investments/mine')
      .set(bearer(investorToken));
    expect(res.status).toBe(200);
    expect(res.body).toEqual([
      {
        id: 'i-1',
        investorId: 'inv-user',
        projectId: 'project-1',
        amount: 100,
        trustIndexSnapshot: 50,
        state: 'PENDING',
        createdAt: '2026-12-01T10:00:00.000Z',
        expiresAt: '2026-12-01T10:30:00.000Z',
      },
    ]);
    expect(vi.mocked(prisma.investment.findMany).mock.calls[0][0]).toMatchObject({
      where: { investorId: 'inv-user' },
    });
  });

  it('mine: 401 without login, 403 for an admin', async () => {
    const url = '/api/marketplace/investments/mine';
    expect((await request(createApp()).get(url)).status).toBe(401);
    expect((await request(createApp()).get(url).set(bearer(adminToken))).status).toBe(403);
  });

  const withHistory = () => row({}, 'COMMITTED');

  it('returns one investment with its history to the owner and to an admin', async () => {
    const r = withHistory() as { escrowRecord: { transitions: unknown[] } };
    r.escrowRecord.transitions = [
      {
        id: 't-1',
        escrowId: 'e-1',
        fromState: 'PENDING',
        toState: 'COMMITTED',
        actorId: 'inv-user',
        reason: 'Investor committed funds',
        reportId: null,
        previousHash: '0'.repeat(64),
        transitionHash: 'h1',
        createdAt: new Date('2026-12-01T10:01:00.000Z'),
      },
    ];
    vi.mocked(prisma.investment.findUnique).mockResolvedValue(r as never);

    for (const t of [investorToken, adminToken]) {
      const res = await request(createApp()).get('/api/marketplace/investments/i-1').set(bearer(t));
      expect(res.status).toBe(200);
      expect(res.body.state).toBe('COMMITTED');
      expect(res.body.expiresAt).toBeNull();
      expect(res.body.transitions).toEqual([
        {
          id: 't-1',
          from: 'PENDING',
          to: 'COMMITTED',
          actorId: 'inv-user',
          reason: 'Investor committed funds',
          reportId: null,
          previousHash: '0'.repeat(64),
          transitionHash: 'h1',
          createdAt: '2026-12-01T10:01:00.000Z',
        },
      ]);
    }
  });

  it('answers another investor like an unknown id; 403 for other roles, 401 anonymous', async () => {
    vi.mocked(prisma.investment.findUnique).mockResolvedValue(row() as never);
    const url = '/api/marketplace/investments/i-1';
    const foreign = await request(createApp()).get(url).set(bearer(otherToken));
    for (const t of [companyToken, regulatorToken]) {
      expect((await request(createApp()).get(url).set(bearer(t))).status).toBe(403);
    }
    expect((await request(createApp()).get(url)).status).toBe(401);

    vi.mocked(prisma.investment.findUnique).mockResolvedValue(null);
    const unknown = await request(createApp()).get(url).set(bearer(otherToken));

    expect(foreign.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(foreign.body).toEqual(unknown.body);
  });
});

describe('existing behaviour is unchanged', () => {
  it('health and listings still work', async () => {
    expect((await request(createApp()).get('/api/marketplace/health')).body).toEqual({
      module: 'm2-marketplace',
      status: 'ok',
    });
    vi.spyOn(projectService, 'listOpen').mockResolvedValue([project]);
    vi.spyOn(investmentService, 'fundedAmountsByProject').mockResolvedValue(new Map());
    const res = await request(createApp()).get('/api/marketplace/listings');
    expect(res.status).toBe(200);
    expect(res.body[0]).toMatchObject({ projectId: 'project-1', fundedAmount: 0 });
    expect(res.body[0]).not.toHaveProperty('companyId');
  });

  it('the Sprint 3 release stub still works', async () => {
    await expect(escrowService.release('project-1', 'report-1')).resolves.toEqual({
      projectId: 'project-1',
      reportId: 'report-1',
      status: 'RELEASED',
      amount: 0,
    });
  });
});
