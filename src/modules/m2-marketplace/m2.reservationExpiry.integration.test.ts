// Real PostgreSQL tests for the 30-minute PENDING expiry (contract 2.4). Like the funding reservation
// tests they use the planttrust_test database. Races are ordered by holding the project lock and
// waiting until the requests queue on it (pg_locks). Transition history is append-only, so these
// tests leave their rows behind; every run uses new project ids.

import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../app';
import { signToken, type AuthUser } from '../../shared/auth';
import { prisma } from '../../shared/prisma';
import { userService } from '../m1-users/m1.service';
import { projectService, type ProjectSummary } from '../m4-geofencing/m4.service';
import { auditService, trustIndexService } from '../m5-audit/m5.service';
import { investmentEscrowService } from './m2.escrowService';
import {
  dbNow,
  lockProjectFunding,
  RESERVATION_TTL_MS,
  SWEEP_BATCH_SIZE,
  sweepExpiredReservations,
} from './m2.expiry';
import { verifyTransitionChain } from './m2.hashing';
import { investmentService, reservedAmountOf } from './m2.investmentService';

const runId = `exp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
let counter = 0;
const newProject = () => `${runId}-p${++counter}`;

const MINUTE = 60 * 1000;
const owner: AuthUser = { id: 'owner-1', role: 'investor' };
const stranger: AuthUser = { id: 'stranger-1', role: 'investor' };
const admin: AuthUser = { id: 'admin-1', role: 'admin' };

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(userService, 'getVerified').mockImplementation(
    async (id: string) => ({ id, role: 'investor', name: 'N', verified: true }) as never,
  );
  vi.spyOn(projectService, 'getById').mockImplementation(
    async (id: string) =>
      ({
        id,
        companyId: 'company-1',
        fundingGoal: 1000,
        status: 'open',
      }) as ProjectSummary,
  );
  vi.spyOn(trustIndexService, 'get').mockResolvedValue({
    companyId: 'company-1',
    score: 72,
    components: {},
    updatedAt: '2026-12-01T00:00:00.000Z',
  });
  vi.spyOn(auditService, 'anchor').mockResolvedValue({} as never);
});

afterAll(() => prisma.$disconnect());

/** An investment of the owner that was created `ageMs` ago by the database clock. */
async function seed(projectId: string, ageMs: number, amount = '1000.00', state = 'PENDING') {
  const createdAt = new Date((await dbNow(prisma)).getTime() - ageMs);
  const investment = await prisma.investment.create({
    data: { investorId: owner.id, projectId, amount, createdAt },
  });
  const escrow = await prisma.escrowRecord.create({
    data: { investmentId: investment.id, state: state as never },
  });
  return { id: investment.id, escrowId: escrow.id, createdAt };
}

const stateOf = async (escrowId: string) =>
  (await prisma.escrowRecord.findUniqueOrThrow({ where: { id: escrowId } })).state;
const historyOf = (escrowId: string) =>
  prisma.escrowStateTransition.findMany({ where: { escrowId }, orderBy: { createdAt: 'asc' } });
const reserved = async (projectId: string) =>
  (await reservedAmountOf(prisma, projectId, await dbNow(prisma))).toFixed(2);

const anchored = (investmentId: string) =>
  vi
    .mocked(auditService.anchor)
    .mock.calls.filter(
      ([type, , data]) =>
        type === 'ESCROW_STATE_CHANGED' &&
        (data as { investmentId: string }).investmentId === investmentId,
    );

/** Exactly one system expiry row, a valid hash chain, and one audit event for it. */
async function expectExpiredOnce(seeded: { id: string; escrowId: string }) {
  expect(await stateOf(seeded.escrowId)).toBe('CANCELLED');
  const rows = await historyOf(seeded.escrowId);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    fromState: 'PENDING',
    toState: 'CANCELLED',
    actorId: 'system',
    reason: 'Reservation expired',
  });
  expect(verifyTransitionChain(rows)).toEqual({ valid: true });
  expect(anchored(seeded.id).map(([, refId]) => refId)).toEqual([rows[0].id]);
}

/** Holds the project's funding lock until release() is called. */
async function holdLock(projectId: string) {
  let release!: () => void;
  const released = new Promise<void>((r) => (release = r));
  let taken!: () => void;
  const lockTaken = new Promise<void>((r) => (taken = r));
  const holder = prisma.$transaction(async (tx) => {
    await lockProjectFunding(tx, projectId);
    taken();
    await released;
  });
  await lockTaken;
  return async () => {
    release();
    await holder;
  };
}

/** Waits until `count` transactions are queued on the project's lock. */
async function untilQueued(projectId: string, count: number) {
  const key = `m2:project-funding:${projectId}`;
  await vi.waitFor(
    async () => {
      const rows = await prisma.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM pg_locks
        WHERE locktype = 'advisory' AND NOT granted
          AND ((classid::bigint << 32) | objid::bigint) = hashtextextended(${key}, 0)`;
      expect(rows[0].n).toBe(count);
    },
    { timeout: 3000, interval: 20 },
  );
}

/** Settles into a value either way, so a queued request can never be an unhandled rejection. */
const outcome = <T>(promise: Promise<T>) =>
  promise.then(
    (value) => ({ value, error: undefined }),
    (error: unknown) => ({ value: undefined, error }),
  );

const expired = { status: 409, code: 'RESERVATION_EXPIRED' };

describe('which reservations count', () => {
  it('counts a 29-minute PENDING reservation and can still commit it', async () => {
    const p = newProject();
    const r = await seed(p, 29 * MINUTE);
    expect(await reserved(p)).toBe('1000.00');
    await expect(investmentService.create('other', p, 1)).rejects.toMatchObject({ status: 409 });
    expect(await historyOf(r.escrowId)).toHaveLength(0);
    await expect(investmentEscrowService.commit(r.id, owner)).resolves.toEqual({ state: 'LOCKED' });
  });

  it('does not count a 31-minute PENDING reservation, even before it is cancelled', async () => {
    const p = newProject();
    const r = await seed(p, 31 * MINUTE);
    expect(await reserved(p)).toBe('0.00');
    expect(await stateOf(r.escrowId)).toBe('PENDING');
  });

  it('expires at exactly 30 minutes', async () => {
    const p = newProject();
    const r = await seed(p, 0);
    const at = async (ms: number) =>
      (await reservedAmountOf(prisma, p, new Date(r.createdAt.getTime() + ms))).toFixed(2);
    expect(await at(RESERVATION_TTL_MS - 1)).toBe('1000.00');
    expect(await at(RESERVATION_TTL_MS)).toBe('0.00');
  });

  it.each(['COMMITTED', 'LOCKED', 'RELEASED'])('never expires %s', async (state) => {
    const p = newProject();
    const r = await seed(p, 24 * 60 * MINUTE, '1000.00', state);
    await sweepExpiredReservations(p);
    expect(await reserved(p)).toBe('1000.00');
    expect(await stateOf(r.escrowId)).toBe(state);
    expect(await historyOf(r.escrowId)).toHaveLength(0);
  });
});

describe('reinvestment and the sweep', () => {
  it('frees expired capacity, cancels the old reservation and audits it after the commit', async () => {
    const p = newProject();
    const old = await seed(p, 31 * MINUTE);
    const seenByAudit: string[] = [];
    vi.mocked(auditService.anchor).mockImplementation(async (type) => {
      // Read on another connection: only a committed cancellation is visible here.
      if (type === 'ESCROW_STATE_CHANGED') seenByAudit.push(await stateOf(old.escrowId));
      return {} as never;
    });

    const view = await investmentService.create('next', p, 1000);

    expect(view.state).toBe('PENDING');
    expect(Date.parse(view.expiresAt!) - Date.parse(view.createdAt)).toBe(RESERVATION_TTL_MS);
    expect(seenByAudit).toEqual(['CANCELLED']);
    await expectExpiredOnce(old);
    expect(await reserved(p)).toBe('1000.00');
  });

  it('still accepts the investment when the sweep cannot search', async () => {
    const p = newProject();
    const old = await seed(p, 31 * MINUTE);
    const search = vi.spyOn(prisma.investment, 'findMany').mockRejectedValue(new Error('down'));

    await expect(investmentService.create('next', p, 1000)).resolves.toBeDefined();

    expect(search).toHaveBeenCalled();
    expect(await stateOf(old.escrowId)).toBe('PENDING');
    expect(await reserved(p)).toBe('1000.00');
  });

  it('still accepts the investment when cancelling a row fails', async () => {
    const p = newProject();
    const old = await seed(p, 31 * MINUTE);
    const failing = vi
      .spyOn(prisma, '$transaction')
      .mockImplementationOnce((() => Promise.reject(new Error('down'))) as never);

    await expect(investmentService.create('next', p, 1000)).resolves.toBeDefined();

    expect(failing).toHaveBeenCalledTimes(2); // the failed expiry, then the investment
    expect(await stateOf(old.escrowId)).toBe('PENDING');
    expect(await historyOf(old.escrowId)).toHaveLength(0);
  });

  it('keeps the cancellation and the new investment when the audit call fails', async () => {
    const p = newProject();
    const old = await seed(p, 31 * MINUTE);
    vi.mocked(auditService.anchor).mockRejectedValue(new Error('chain down'));

    const view = await investmentService.create('next', p, 1000);

    expect(view.state).toBe('PENDING');
    expect(await stateOf(old.escrowId)).toBe('CANCELLED');
  });

  it('cancels at most one batch per sweep', async () => {
    const p = newProject();
    for (let i = 0; i < SWEEP_BATCH_SIZE + 2; i++) await seed(p, 31 * MINUTE, '1.00');
    const left = () =>
      prisma.investment.count({
        where: { projectId: p, escrowRecord: { is: { state: 'PENDING' } } },
      });

    await sweepExpiredReservations(p);
    expect(await left()).toBe(2);
    await sweepExpiredReservations(p);
    expect(await left()).toBe(0);
  });
});

describe('commit and cancel after expiry', () => {
  it('persists the cancellation before the 409, and every retry gets the same code', async () => {
    const p = newProject();
    const r = await seed(p, 31 * MINUTE);

    for (let attempt = 0; attempt < 3; attempt++) {
      await expect(investmentEscrowService.commit(r.id, owner)).rejects.toMatchObject(expired);
    }
    await expectExpiredOnce(r);
  });

  it('answers RESERVATION_EXPIRED after a sweep cancelled the reservation', async () => {
    const p = newProject();
    const r = await seed(p, 31 * MINUTE);
    await sweepExpiredReservations(p);
    await expect(investmentEscrowService.commit(r.id, owner)).rejects.toMatchObject(expired);
    await expectExpiredOnce(r);
  });

  it('returns RESERVATION_EXPIRED over HTTP when the audit call fails too', async () => {
    const p = newProject();
    const r = await seed(p, 31 * MINUTE);
    vi.mocked(auditService.anchor).mockRejectedValue(new Error('chain down'));

    const res = await request(createApp())
      .post(`/api/marketplace/investments/${r.id}/commit`)
      .set({ Authorization: `Bearer ${signToken(owner)}` });

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('RESERVATION_EXPIRED');
    expect(await stateOf(r.escrowId)).toBe('CANCELLED');
  });

  it.each([
    ['the owner', owner],
    ['an admin', admin],
  ])('cancel by %s returns CANCELLED and records a system expiry, once', async (_n, actor) => {
    const p = newProject();
    const r = await seed(p, 31 * MINUTE);

    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(investmentEscrowService.cancel(r.id, actor)).resolves.toEqual({
        state: 'CANCELLED',
      });
    }
    await expectExpiredOnce(r);
  });

  it('keeps the usual errors for a reservation the owner cancelled in time', async () => {
    const p = newProject();
    const r = await seed(p, 0);
    await investmentEscrowService.cancel(r.id, owner);

    expect((await historyOf(r.escrowId))[0].reason).toBe('Cancelled by investor');
    const invalid = { status: 409, code: 'ESCROW_INVALID_TRANSITION' };
    await expect(investmentEscrowService.commit(r.id, owner)).rejects.toMatchObject(invalid);
    await expect(investmentEscrowService.cancel(r.id, owner)).rejects.toMatchObject(invalid);
  });

  it('keeps the history append-only', async () => {
    const p = newProject();
    const r = await seed(p, 31 * MINUTE);
    await sweepExpiredReservations(p);
    await expect(
      prisma.escrowStateTransition.deleteMany({ where: { escrowId: r.escrowId } }),
    ).rejects.toThrow('append-only');
  });
});

describe('ownership privacy and roles on expired reservations', () => {
  const call = (method: 'get' | 'post', path: string, actor: AuthUser) =>
    request(createApp())
      [method](`/api/marketplace/investments/${path}`)
      .set({ Authorization: `Bearer ${signToken(actor)}` });

  it.each([
    ['not yet cancelled', false],
    ['already cancelled by expiry', true],
  ])('answers another investor like an unknown id (%s)', async (_n, swept) => {
    const p = newProject();
    const r = await seed(p, 31 * MINUTE);
    if (swept) await sweepExpiredReservations(p);
    const rowsBefore = (await historyOf(r.escrowId)).length;

    for (const [method, suffix] of [
      ['get', ''],
      ['post', '/commit'],
      ['post', '/cancel'],
    ] as const) {
      const foreign = await call(method, r.id + suffix, stranger);
      const unknown = await call(method, `no-such-id${suffix}`, stranger);
      expect(foreign.status).toBe(404);
      expect(foreign.body).toEqual(unknown.body);
    }
    expect(await historyOf(r.escrowId)).toHaveLength(rowsBefore);
  });

  it('still refuses an admin commit and a regulator cancel', async () => {
    const p = newProject();
    const r = await seed(p, 31 * MINUTE);

    expect((await call('post', `${r.id}/commit`, admin)).status).toBe(403);
    const regulator: AuthUser = { id: 'reg-1', role: 'regulator' };
    expect((await call('post', `${r.id}/cancel`, regulator)).status).toBe(403);
    expect(await stateOf(r.escrowId)).toBe('PENDING');
  });
});

describe('races', () => {
  it('reads the time after the lock: a commit that waits past expiry is refused', async () => {
    const p = newProject();
    const r = await seed(p, RESERVATION_TTL_MS - 1500);
    const release = await holdLock(p);

    const commit = outcome(investmentEscrowService.commit(r.id, owner));
    await untilQueued(p, 1); // its transaction started while the reservation was still alive
    await new Promise((done) => setTimeout(done, 1800));
    await release();

    expect((await commit).error).toMatchObject(expired);
    await expectExpiredOnce(r);
  });

  it('counts a commit that is queued ahead of a create', async () => {
    const p = newProject();
    const r = await seed(p, 29 * MINUTE);
    const release = await holdLock(p);

    const commit = outcome(investmentEscrowService.commit(r.id, owner));
    await untilQueued(p, 1);
    const create = outcome(investmentService.create('next', p, 1000));
    await untilQueued(p, 2);
    await release();

    expect((await commit).value).toEqual({ state: 'LOCKED' });
    expect((await create).error).toMatchObject({ status: 409 });
    expect(await reserved(p)).toBe('1000.00');
  });

  it('refuses a commit that is queued behind a create for the expired capacity', async () => {
    const p = newProject();
    const r = await seed(p, 31 * MINUTE);
    const release = await holdLock(p);

    const create = outcome(investmentService.create('next', p, 1000));
    await untilQueued(p, 1);
    const commit = outcome(investmentEscrowService.commit(r.id, owner));
    await untilQueued(p, 2);
    await release();

    expect((await create).value).toMatchObject({ state: 'PENDING' });
    expect((await commit).error).toMatchObject(expired);
    await expectExpiredOnce(r);
    expect(await reserved(p)).toBe('1000.00');
  });

  it('never exceeds the goal when creates and a commit run together', async () => {
    const p = newProject();
    const r = await seed(p, 31 * MINUTE);

    const [commit, ...creates] = await Promise.all([
      outcome(investmentEscrowService.commit(r.id, owner)),
      ...['a', 'b', 'c'].map((id) => outcome(investmentService.create(id, p, 1000))),
    ]);

    expect(commit.error).toMatchObject(expired);
    expect(creates.filter((c) => c.value)).toHaveLength(1);
    expect(await reserved(p)).toBe('1000.00');
    await expectExpiredOnce(r);
  });

  it.each(['cancel first', 'sweep first'])('cancel and sweep together, %s', async (order) => {
    const p = newProject();
    const r = await seed(p, 31 * MINUTE);
    const release = await holdLock(p);

    const cancel = () => outcome(investmentEscrowService.cancel(r.id, owner));
    const sweep = () => outcome(sweepExpiredReservations(p));
    const [first, second] = order === 'cancel first' ? [cancel, sweep] : [sweep, cancel];
    const a = first();
    await untilQueued(p, 1);
    const b = second();
    await untilQueued(p, 2);
    await release();

    for (const result of await Promise.all([a, b])) expect(result.error).toBeUndefined();
    await expectExpiredOnce(r);
  });

  it('writes one transition and one audit event when sweeps run at the same time', async () => {
    const p = newProject();
    const r = await seed(p, 31 * MINUTE);
    const release = await holdLock(p);

    const sweeps = [1, 2, 3].map(() => sweepExpiredReservations(p));
    await untilQueued(p, 3); // all three have already picked the row as a candidate
    await release();
    await Promise.all(sweeps);

    await expectExpiredOnce(r);
    expect(console.error).not.toHaveBeenCalled();
  });
});
