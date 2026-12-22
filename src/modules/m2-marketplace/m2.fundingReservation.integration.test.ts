// Real PostgreSQL tests for the funding reservation (contract 2.1). They use the planttrust_test
// database from docker-compose (npm run db:deploy against it first). Mocks cannot prove advisory-lock
// behaviour, so these run against the database. M1, M4 and M5 are stubbed through their services.

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../shared/prisma';
import { userService } from '../m1-users/m1.service';
import { projectService, type ProjectSummary } from '../m4-geofencing/m4.service';
import { auditService, trustIndexService } from '../m5-audit/m5.service';
import {
  fundedAmountOf,
  investmentService,
  lockProjectFunding,
  reservedAmountOf,
} from './m2.investmentService';
import { moneyOf } from './m2.money';
import { listingService } from './m2.service';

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
  // Investments with transition history stay: that history is append-only. Project ids are unique
  // per run, so leftovers never affect another test.
  const investments = await prisma.investment.findMany({
    where: {
      projectId: { in: projectIds },
      escrowRecord: { is: { transitions: { none: {} } } },
    },
    select: { id: true },
  });
  const ids = investments.map((i) => i.id);
  await prisma.escrowRecord.deleteMany({ where: { investmentId: { in: ids } } });
  await prisma.investment.deleteMany({ where: { id: { in: ids } } });
  projectIds.length = 0;
});

afterAll(() => prisma.$disconnect());

async function seed(projectId: string, amount: number | string, state: string) {
  const investment = await prisma.investment.create({
    data: {
      investorId: 'seed-investor',
      projectId,
      amount: typeof amount === 'string' ? amount : amount.toFixed(2),
    },
  });
  await prisma.escrowRecord.create({
    data: { investmentId: investment.id, state: state as never },
  });
}

// Decimal compared as an exact two-decimal string, never as a float.
const reserved = async (projectId: string) =>
  (await reservedAmountOf(prisma, projectId, new Date())).toFixed(2);
const funded = async (projectId: string) => (await fundedAmountOf(prisma, projectId)).toFixed(2);

describe('reservedAmount', () => {
  it('counts PENDING, COMMITTED, LOCKED and RELEASED but not CANCELLED', async () => {
    const p = setupProject();
    await seed(p, 100, 'PENDING');
    await seed(p, 200, 'COMMITTED');
    await seed(p, 300, 'LOCKED');
    await seed(p, 50, 'RELEASED');
    await seed(p, 999, 'CANCELLED');
    expect(await reserved(p)).toBe('650.00');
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
    expect(await reserved(p)).toBe('900.00');
  });

  it('lets two requests that exactly fill the goal succeed once only', async () => {
    const p = setupProject();
    const results = await Promise.allSettled([
      investmentService.create('a', p, 1000),
      investmentService.create('b', p, 1000),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await reserved(p)).toBe('1000.00');
  });

  it('accepts investments for different projects independently', async () => {
    const a = setupProject();
    const b = setupProject();
    const results = await Promise.all([
      investmentService.create('a', a, 1000),
      investmentService.create('b', b, 1000),
    ]);
    expect(results).toHaveLength(2);
    expect(await reserved(a)).toBe('1000.00');
    expect(await reserved(b)).toBe('1000.00');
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

describe('exact money arithmetic', () => {
  it('fills a goal of 0.30 exactly with 0.10 + 0.20 and rejects 0.01 more', async () => {
    const p = setupProject();
    goals.set(p, 0.3);
    await investmentService.create('a', p, 0.1);
    await expect(investmentService.create('b', p, 0.2)).resolves.toBeDefined();
    expect(await reserved(p)).toBe('0.30');
    await expect(investmentService.create('c', p, 0.01)).rejects.toMatchObject({ status: 409 });
  });

  it('rejects one cent over the remaining amount and reports it with two decimals', async () => {
    const p = setupProject();
    goals.set(p, 1000000.1);
    await seed(p, '400000.05', 'COMMITTED');
    await expect(investmentService.create('a', p, 600000.06)).rejects.toMatchObject({
      status: 409,
      message: 'The amount is more than the remaining funding (600000.05)',
    });
    await expect(investmentService.create('a', p, 600000.05)).resolves.toBeDefined();
    expect(await reserved(p)).toBe('1000000.10');
  });

  it('sums 100 investments of 0.01 to exactly 1.00 and then refuses another cent', async () => {
    const p = setupProject();
    goals.set(p, 1);
    for (let i = 0; i < 100; i++) await seed(p, '0.01', 'PENDING');
    expect(await reserved(p)).toBe('1.00');
    await expect(investmentService.create('a', p, 0.01)).rejects.toMatchObject({ status: 409 });
  });

  it('handles the largest accepted value 999999999999.99 without drift', async () => {
    const p = setupProject();
    goals.set(p, 999999999999.99);
    await seed(p, '999999999999.98', 'LOCKED');
    await expect(investmentService.create('a', p, 0.02)).rejects.toMatchObject({ status: 409 });
    const view = await investmentService.create('a', p, 0.01);
    expect(view.amount).toBe(0.01);
    expect(await reserved(p)).toBe('999999999999.99');
  });

  it('stores a large single investment exactly', async () => {
    const p = setupProject();
    goals.set(p, 999999999999.99);
    const view = await investmentService.create('a', p, 999999999999.99);
    expect(view.amount).toBe(999999999999.99);
    const row = await prisma.investment.findUniqueOrThrow({ where: { id: view.id } });
    expect(row.amount.toFixed(2)).toBe('999999999999.99');
  });

  it('keeps concurrent cent-level reservations within the goal', async () => {
    const p = setupProject();
    goals.set(p, 0.3);
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, (_, i) => investmentService.create(`inv-${i}`, p, 0.1)),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3);
    for (const r of results.filter((x) => x.status === 'rejected')) {
      expect((r as PromiseRejectedResult).reason).toMatchObject({ status: 409 });
    }
    expect(await reserved(p)).toBe('0.30');
  });

  it('keeps concurrent mixed cent amounts within the goal', async () => {
    const p = setupProject();
    goals.set(p, 1);
    const amounts = [0.33, 0.33, 0.33, 0.01, 0.01, 0.01, 0.5, 0.25];
    const results = await Promise.allSettled(
      amounts.map((a, i) => investmentService.create(`inv-${i}`, p, a)),
    );
    expect(results.some((r) => r.status === 'fulfilled')).toBe(true);
    const total = await reservedAmountOf(prisma, p, new Date());
    expect(total.lessThanOrEqualTo(moneyOf(goals.get(p) ?? 0))).toBe(true);
    expect(total.greaterThan(0)).toBe(true);
  });
});

describe('fundedAmount (contract 2.1)', () => {
  it('counts only COMMITTED, LOCKED and RELEASED', async () => {
    const p = setupProject();
    await seed(p, '100.10', 'PENDING');
    await seed(p, '200.20', 'COMMITTED');
    await seed(p, '300.30', 'LOCKED');
    await seed(p, '50.05', 'RELEASED');
    await seed(p, '999.99', 'CANCELLED');
    expect(await funded(p)).toBe('550.55');
    expect(await reserved(p)).toBe('650.65');
  });

  it('is returned by the listing, and raises the status to funded when the goal is reached', async () => {
    const open = setupProject();
    const full = setupProject();
    const empty = setupProject();
    goals.set(open, 1000);
    goals.set(full, 0.3);
    await seed(open, '999.99', 'COMMITTED');
    await seed(open, '5.00', 'PENDING');
    await seed(full, '0.10', 'COMMITTED');
    await seed(full, '0.20', 'LOCKED');
    vi.spyOn(projectService, 'listOpen').mockResolvedValue([
      projectOf(open, 1000),
      projectOf(full, 0.3),
      projectOf(empty, 1000),
    ]);
    const listings = await listingService.list();
    const byId = new Map(listings.map((l) => [l.projectId, l]));
    expect(byId.get(open)).toMatchObject({ fundedAmount: 999.99, status: 'open' });
    expect(byId.get(full)).toMatchObject({ fundedAmount: 0.3, status: 'funded' });
    expect(byId.get(empty)).toMatchObject({ fundedAmount: 0, status: 'open' });
  });
});
