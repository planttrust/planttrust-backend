// Real PostgreSQL tests for the funding reservation (contract 2.1). They use the planttrust_test
// database from docker-compose (npm run db:deploy against it first). Mocks cannot prove advisory-lock
// behaviour, so these run against the database. M1, M4 and M5 are stubbed through their services.

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../shared/prisma';
import { userService } from '../m1-users/m1.service';
import { projectService, type ProjectSummary } from '../m4-geofencing/m4.service';
import { auditService, trustIndexService } from '../m5-audit/m5.service';
import { investmentService, lockProjectFunding, reservedAmountOf } from './m2.investmentService';

const runId = `it-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
let counter = 0;
const newProjectId = () => `${runId}-p${++counter}`;
const projectIds: string[] = [];

function projectOf(id: string, fundingGoal = 1000): ProjectSummary {
  return {
    id,
    companyId: 'company-1',
    title: 'Tea',
    location: 'Kandy',
    fundingGoal,
    status: 'open',
    district: 'Kandy',
    cropType: 'Tea',
    photoUrl: null,
    expectedReturnPct: 12,
    durationMonths: 24,
    anchorId: null,
  };
}

function setupProject(): string {
  const id = newProjectId();
  projectIds.push(id);
  return id;
}

let goals: Map<string, number>;

beforeEach(() => {
  goals = new Map();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(userService, 'getVerified').mockImplementation(
    async (id: string) => ({ id, role: 'investor', name: 'N', verified: true }) as never,
  );
  vi.spyOn(projectService, 'getById').mockImplementation(async (id: string) =>
    projectOf(id, goals.get(id) ?? 1000),
  );
  vi.spyOn(trustIndexService, 'get').mockResolvedValue({
    companyId: 'company-1',
    score: 72,
    components: {},
    updatedAt: '2026-12-01T00:00:00.000Z',
  });
  vi.spyOn(auditService, 'anchor').mockResolvedValue({} as never);
});

afterEach(async () => {
  const investments = await prisma.investment.findMany({
    where: { projectId: { in: projectIds } },
    select: { id: true },
  });
  const ids = investments.map((i) => i.id);
  await prisma.escrowStateTransition.deleteMany({
    where: { escrow: { investmentId: { in: ids } } },
  });
  await prisma.escrowRecord.deleteMany({ where: { investmentId: { in: ids } } });
  await prisma.investment.deleteMany({ where: { id: { in: ids } } });
  projectIds.length = 0;
});

afterAll(() => prisma.$disconnect());

async function seed(projectId: string, amount: number, state: string) {
  const investment = await prisma.investment.create({
    data: { investorId: 'seed-investor', projectId, amount: amount.toFixed(2) },
  });
  await prisma.escrowRecord.create({
    data: { investmentId: investment.id, state: state as never },
  });
}

const reserved = (projectId: string) => reservedAmountOf(prisma, projectId);

describe('reservedAmount', () => {
  it('counts PENDING, COMMITTED, LOCKED and RELEASED but not CANCELLED', async () => {
    const p = setupProject();
    await seed(p, 100, 'PENDING');
    await seed(p, 200, 'COMMITTED');
    await seed(p, 300, 'LOCKED');
    await seed(p, 50, 'RELEASED');
    await seed(p, 999, 'CANCELLED');
    expect(await reserved(p)).toBe(650);
  });

  it('lets a PENDING investment reserve capacity, and a cancelled one release it', async () => {
    const p = setupProject();
    await seed(p, 900, 'PENDING');
    await expect(investmentService.create('inv-1', p, 101)).rejects.toMatchObject({ status: 409 });
    expect((await investmentService.create('inv-1', p, 100)).state).toBe('PENDING');

    await prisma.escrowRecord.updateMany({
      where: { investment: { projectId: p, amount: '900.00' } },
      data: { state: 'CANCELLED' },
    });
    expect((await investmentService.create('inv-2', p, 900)).state).toBe('PENDING');
  });

  it('rejects an amount above the remaining reserved capacity (committed, locked, released)', async () => {
    const p = setupProject();
    await seed(p, 400, 'COMMITTED');
    await seed(p, 300, 'LOCKED');
    await seed(p, 200, 'RELEASED');
    await expect(investmentService.create('inv-1', p, 100.01)).rejects.toMatchObject({
      status: 409,
    });
    await expect(investmentService.create('inv-1', p, 100)).resolves.toBeDefined();
    await expect(investmentService.create('inv-1', p, 1)).rejects.toMatchObject({ status: 409 });
  });
});

describe('concurrent investments', () => {
  it('cannot collectively exceed the funding goal for the same project', async () => {
    const p = setupProject();
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, (_, i) => investmentService.create(`inv-${i}`, p, 300)),
    );
    const ok = results.filter((r) => r.status === 'fulfilled');
    const failed = results.filter((r) => r.status === 'rejected');
    expect(ok).toHaveLength(3); // 3 x 300 = 900 <= 1000 < 1200
    expect(failed).toHaveLength(5);
    for (const f of failed)
      expect((f as PromiseRejectedResult).reason).toMatchObject({ status: 409 });
    expect(await reserved(p)).toBe(900);
  });

  it('lets two requests that exactly fill the goal succeed once only', async () => {
    const p = setupProject();
    const results = await Promise.allSettled([
      investmentService.create('a', p, 1000),
      investmentService.create('b', p, 1000),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await reserved(p)).toBe(1000);
  });

  it('accepts investments for different projects independently', async () => {
    const a = setupProject();
    const b = setupProject();
    const results = await Promise.all([
      investmentService.create('a', a, 1000),
      investmentService.create('b', b, 1000),
    ]);
    expect(results).toHaveLength(2);
    expect(await reserved(a)).toBe(1000);
    expect(await reserved(b)).toBe(1000);
  });

  it('does not block a different project while one project holds its lock', async () => {
    const a = setupProject();
    const b = setupProject();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const lockTaken = new Promise<void>((r) => (locked = r));

    const holder = prisma.$transaction(async (tx) => {
      await lockProjectFunding(tx, a);
      locked();
      await held;
    });
    await lockTaken;

    // Different project proceeds while A is locked.
    await expect(investmentService.create('b', b, 100)).resolves.toBeDefined();

    // Same project waits until the lock holder finishes.
    let sameDone = false;
    const same = investmentService.create('a', a, 100).then(() => (sameDone = true));
    await new Promise((r) => setTimeout(r, 300));
    expect(sameDone).toBe(false);
    release();
    await holder;
    await same;
    expect(sameDone).toBe(true);
  });
});

describe('rollback', () => {
  it('leaves no Investment or EscrowRecord when the transaction fails', async () => {
    const p = setupProject();
    const realTransaction = prisma.$transaction.bind(prisma) as (fn: unknown) => Promise<unknown>;
    vi.spyOn(prisma, '$transaction').mockImplementation(((fn: (tx: unknown) => Promise<unknown>) =>
      realTransaction((tx: object) =>
        fn(
          new Proxy(tx, {
            get: (target, prop, receiver) =>
              prop === 'escrowRecord'
                ? {
                    create: async () => {
                      throw new Error('escrow insert failed');
                    },
                  }
                : Reflect.get(target, prop, receiver),
          }),
        ),
      )) as never);

    await expect(investmentService.create('inv-1', p, 100)).rejects.toThrow('escrow insert failed');

    expect(await prisma.investment.count({ where: { projectId: p } })).toBe(0);
    expect(await prisma.escrowRecord.count({ where: { investment: { projectId: p } } })).toBe(0);
    expect(auditService.anchor).not.toHaveBeenCalled();
  });
});
