import type { EscrowState } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthUser } from '../../shared/auth';
import { HttpError } from '../../shared/errors';
import { prisma } from '../../shared/prisma';
import { auditService } from '../m5-audit/m5.service';
import * as escrow from './m2.escrow';
import { investmentEscrowService } from './m2.escrowService';
import { projectService, type ProjectSummary } from '../m4-geofencing/m4.service';

vi.mock('../../shared/prisma', () => ({
  prisma: { $transaction: vi.fn(), investment: { findUnique: vi.fn() } },
}));
vi.mock('./m2.escrow', () => ({ transitionEscrow: vi.fn() }));
vi.mock('../m5-audit/m5.service', () => ({ auditService: { anchor: vi.fn() } }));
vi.mock('../m4-geofencing/m4.service', () => ({ projectService: { getById: vi.fn() } }));

const owner: AuthUser = { id: 'investor-1', role: 'investor' };
const otherInvestor: AuthUser = { id: 'investor-2', role: 'investor' };
const admin: AuthUser = { id: 'admin-1', role: 'admin' };
const regulator: AuthUser = { id: 'reg-1', role: 'regulator' };

const createdAt = new Date('2026-12-01T10:00:00.000Z');
const tx = { $executeRaw: vi.fn(), $queryRaw: vi.fn(), escrowRecord: { findUnique: vi.fn() } };

/** The state both reads see: the one before the lock and the one under it. */
function setState(state: EscrowState) {
  const escrowRecord = { id: 'es-1', investmentId: 'inv-1', state };
  vi.mocked(prisma.investment.findUnique).mockResolvedValue({
    id: 'inv-1',
    investorId: owner.id,
    projectId: 'project-1',
    createdAt,
    escrowRecord,
  } as never);
  tx.escrowRecord.findUnique.mockResolvedValue({ ...escrowRecord, transitions: [] });
}

/** The underlying M4 project status (the escrow lock depends on this, not on M2's derived listing). */
function listingStatus(status: 'open' | 'funded' | 'draft' | 'completed' | null) {
  vi.mocked(projectService.getById).mockResolvedValue(
    status ? ({ status, fundingGoal: 1000 } as ProjectSummary) : null,
  );
}

/** The transition mock moves to whatever state was asked for. */
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(escrow.transitionEscrow).mockImplementation(async (req) => ({
    transition: {
      id: `tr-${req.toState}`,
      escrowId: req.escrowId,
      fromState: null,
      toState: req.toState,
      actorId: req.actorId,
      reason: req.reason,
      transitionHash: `hash-${req.toState}`,
    } as never,
    escrow: { id: req.escrowId, investmentId: 'inv-1', state: req.toState },
  }));
  vi.mocked(auditService.anchor).mockResolvedValue({} as never);
  vi.mocked(prisma.$transaction).mockImplementation((async (fn: (t: unknown) => unknown) =>
    fn(tx)) as never);
  tx.$queryRaw.mockResolvedValue([{ now: createdAt }]); // a reservation made just now
});

/** Moves the database clock to `ms` after the investment was created. */
const clockAt = (ms: number) =>
  tx.$queryRaw.mockResolvedValue([{ now: new Date(createdAt.getTime() + ms) }]);

const targets = () => vi.mocked(escrow.transitionEscrow).mock.calls.map(([r]) => r.toState);
const statusOf = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return e instanceof HttpError ? e.status : 500;
  }
};

describe('commit', () => {
  it('commits then locks when the listing is open, as two transitions', async () => {
    setState('PENDING');
    listingStatus('open');

    await expect(investmentEscrowService.commit('inv-1', owner)).resolves.toEqual({
      state: 'LOCKED',
    });
    expect(targets()).toEqual(['COMMITTED', 'LOCKED']);
    expect(vi.mocked(escrow.transitionEscrow).mock.calls[1][0].actorId).toBe('system');
  });

  it('stays COMMITTED when the listing is not open', async () => {
    setState('PENDING');
    listingStatus('funded');

    await expect(investmentEscrowService.commit('inv-1', owner)).resolves.toEqual({
      state: 'COMMITTED',
    });
    expect(targets()).toEqual(['COMMITTED']);
  });

  it('retry: when already COMMITTED it only locks and does not write a second commit', async () => {
    setState('COMMITTED');
    listingStatus('open');

    await expect(investmentEscrowService.commit('inv-1', owner)).resolves.toEqual({
      state: 'LOCKED',
    });
    expect(targets()).toEqual(['LOCKED']);
  });

  it('retry after a failed lock completes the lock without repeating the commit', async () => {
    listingStatus('open');
    setState('PENDING');
    vi.mocked(escrow.transitionEscrow)
      .mockImplementationOnce(async (req) => ({
        transition: { id: 't1', toState: req.toState, transitionHash: 'h1' } as never,
        escrow: { id: req.escrowId, investmentId: 'inv-1', state: 'COMMITTED' },
      }))
      .mockRejectedValueOnce(new Error('db down'));

    await expect(investmentEscrowService.commit('inv-1', owner)).rejects.toThrow('db down');
    expect(targets()).toEqual(['COMMITTED', 'LOCKED']);

    vi.mocked(escrow.transitionEscrow).mockClear();
    setState('COMMITTED'); // what the database now holds
    await investmentEscrowService.commit('inv-1', owner);
    expect(targets()).toEqual(['LOCKED']);
  });

  it.each(['funded', 'draft', 'completed', null] as const)(
    'retry: COMMITTED stays COMMITTED with 200 when the M4 project is %s',
    async (status) => {
      setState('COMMITTED');
      listingStatus(status);
      await expect(investmentEscrowService.commit('inv-1', owner)).resolves.toEqual({
        state: 'COMMITTED',
      });
      expect(targets()).toEqual([]);
    },
  );

  it('gives the same answer on the first call and on a repeat when the project is not open', async () => {
    listingStatus('funded');
    setState('PENDING');
    const first = await investmentEscrowService.commit('inv-1', owner);
    setState('COMMITTED');
    const second = await investmentEscrowService.commit('inv-1', owner);
    expect(second).toEqual(first);
    expect(targets()).toEqual(['COMMITTED']);
  });

  it('locks even when M2 would show the listing as funded, while the M4 project is open', async () => {
    // The investment that reaches the funding goal: M4 still says open, so it must lock.
    vi.mocked(projectService.getById).mockResolvedValue({
      status: 'open',
      fundingGoal: 1000,
    } as ProjectSummary);
    setState('PENDING');
    await expect(investmentEscrowService.commit('inv-1', owner)).resolves.toEqual({
      state: 'LOCKED',
    });
    expect(targets()).toEqual(['COMMITTED', 'LOCKED']);
  });

  it('does not lock when the lock-time project read fails, and a retry then locks', async () => {
    setState('PENDING');
    vi.mocked(projectService.getById).mockRejectedValueOnce(new Error('m4 down'));
    await expect(investmentEscrowService.commit('inv-1', owner)).rejects.toThrow('m4 down');
    expect(targets()).toEqual(['COMMITTED']);

    vi.mocked(escrow.transitionEscrow).mockClear();
    setState('COMMITTED');
    listingStatus('open');
    await expect(investmentEscrowService.commit('inv-1', owner)).resolves.toEqual({
      state: 'LOCKED',
    });
    expect(targets()).toEqual(['LOCKED']);
  });

  it.each<EscrowState>(['LOCKED', 'RELEASED', 'CANCELLED'])('returns 409 when %s', async (s) => {
    setState(s);
    listingStatus('open');
    expect(await statusOf(investmentEscrowService.commit('inv-1', owner))).toBe(409);
    expect(targets()).toEqual([]);
  });

  it('returns 404 for another investor, the same as for an unknown id', async () => {
    setState('PENDING');
    await expect(investmentEscrowService.commit('inv-1', otherInvestor)).rejects.toMatchObject({
      status: 404,
      code: 'NOT_FOUND',
      message: 'Investment not found',
    });
    expect(targets()).toEqual([]);
  });

  it.each([
    ['an admin', admin],
    ['a regulator', regulator],
  ])('returns 403 for %s', async (_n, actor) => {
    setState('PENDING');
    expect(await statusOf(investmentEscrowService.commit('inv-1', actor))).toBe(403);
    expect(targets()).toEqual([]);
  });

  it('returns 404 for an unknown investment', async () => {
    vi.mocked(prisma.investment.findUnique).mockResolvedValue(null);
    expect(await statusOf(investmentEscrowService.commit('nope', owner))).toBe(404);
  });
});

describe('cancel', () => {
  it.each<EscrowState>(['PENDING', 'COMMITTED'])('lets the owner cancel from %s', async (s) => {
    setState(s);
    await expect(investmentEscrowService.cancel('inv-1', owner)).resolves.toEqual({
      state: 'CANCELLED',
    });
    expect(vi.mocked(escrow.transitionEscrow).mock.calls[0][0].allowedFrom).toEqual([
      'PENDING',
      'COMMITTED',
    ]);
  });

  it('refuses the owner on LOCKED (403) but lets an admin cancel it', async () => {
    setState('LOCKED');
    expect(await statusOf(investmentEscrowService.cancel('inv-1', owner))).toBe(403);
    expect(targets()).toEqual([]);

    await expect(investmentEscrowService.cancel('inv-1', admin)).resolves.toEqual({
      state: 'CANCELLED',
    });
    expect(vi.mocked(escrow.transitionEscrow).mock.calls[0][0].actorId).toBe('admin-1');
  });

  it('uses fixed server-generated reasons for investor and admin cancellations', async () => {
    setState('PENDING');
    // A third argument (old free-text reason) is ignored and never reaches the transition.
    await (investmentEscrowService.cancel as (...a: unknown[]) => Promise<unknown>)(
      'inv-1',
      owner,
      'my name is Jane Doe, call 0771234567',
    );
    await investmentEscrowService.cancel('inv-1', admin);
    const reasons = vi.mocked(escrow.transitionEscrow).mock.calls.map(([r]) => r.reason);
    expect(reasons).toEqual(['Cancelled by investor', 'Cancelled by admin']);
  });

  it('lets an admin cancel an investment they do not own', async () => {
    setState('PENDING');
    await expect(investmentEscrowService.cancel('inv-1', admin)).resolves.toEqual({
      state: 'CANCELLED',
    });
  });

  // Every state, so a foreign id never reveals itself through a 403 (LOCKED) or 409 (final).
  it.each<EscrowState>(['PENDING', 'COMMITTED', 'LOCKED', 'RELEASED', 'CANCELLED'])(
    'returns 404 to another investor when %s',
    async (s) => {
      setState(s);
      await expect(investmentEscrowService.cancel('inv-1', otherInvestor)).rejects.toMatchObject({
        status: 404,
        code: 'NOT_FOUND',
        message: 'Investment not found',
      });
      expect(targets()).toEqual([]);
    },
  );

  it('returns 403 for a regulator', async () => {
    setState('PENDING');
    expect(await statusOf(investmentEscrowService.cancel('inv-1', regulator))).toBe(403);
    expect(targets()).toEqual([]);
  });

  it.each<EscrowState>(['RELEASED', 'CANCELLED'])('returns 409 from final state %s', async (s) => {
    setState(s);
    expect(await statusOf(investmentEscrowService.cancel('inv-1', admin))).toBe(409);
    expect(targets()).toEqual([]);
  });
});

describe('reservation expiry', () => {
  const THIRTY_MINUTES = 30 * 60 * 1000;

  it('still commits one millisecond before the 30 minutes are up', async () => {
    setState('PENDING');
    listingStatus('open');
    clockAt(THIRTY_MINUTES - 1);

    await expect(investmentEscrowService.commit('inv-1', owner)).resolves.toEqual({
      state: 'LOCKED',
    });
  });

  it('expires at exactly 30 minutes: cancelled by the system, then 409', async () => {
    setState('PENDING');
    clockAt(THIRTY_MINUTES);

    await expect(investmentEscrowService.commit('inv-1', owner)).rejects.toMatchObject({
      status: 409,
      code: 'RESERVATION_EXPIRED',
    });
    expect(targets()).toEqual(['CANCELLED']);
    expect(vi.mocked(escrow.transitionEscrow).mock.calls[0][0]).toMatchObject({
      actorId: 'system',
      reason: 'Reservation expired',
      allowedFrom: ['PENDING'],
    });
    expect(projectService.getById).not.toHaveBeenCalled();
  });

  it('takes the project lock before reading the database time', async () => {
    setState('PENDING');
    listingStatus('funded');
    await investmentEscrowService.commit('inv-1', owner);

    expect(tx.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
      tx.$queryRaw.mock.invocationCallOrder[0],
    );
  });

  it.each<EscrowState>(['COMMITTED', 'LOCKED', 'RELEASED'])('never expires %s', async (s) => {
    setState(s);
    listingStatus('funded');
    clockAt(THIRTY_MINUTES * 100);

    await investmentEscrowService.commit('inv-1', owner).catch(() => undefined);
    expect(targets()).toEqual([]);
  });
});

describe('audit events', () => {
  it('anchors ESCROW_STATE_CHANGED once per transition with the contract payload', async () => {
    setState('PENDING');
    listingStatus('open');
    await investmentEscrowService.commit('inv-1', owner);

    const calls = vi.mocked(auditService.anchor).mock.calls;
    expect(calls.map(([type, refId]) => [type, refId])).toEqual([
      ['ESCROW_STATE_CHANGED', 'tr-COMMITTED'],
      ['ESCROW_STATE_CHANGED', 'tr-LOCKED'],
    ]);
    expect(calls[0][2]).toMatchObject({
      escrowId: 'es-1',
      investmentId: 'inv-1',
      projectId: 'project-1',
      to: 'COMMITTED',
      actor: 'investor-1',
      transitionHash: 'hash-COMMITTED',
    });
  });

  it('does not anchor when the transaction fails', async () => {
    setState('PENDING');
    vi.mocked(escrow.transitionEscrow).mockRejectedValue(new HttpError(409, 'X', 'conflict'));

    expect(await statusOf(investmentEscrowService.commit('inv-1', owner))).toBe(409);
    expect(auditService.anchor).not.toHaveBeenCalled();
  });

  it('anchors only after the transition has finished', async () => {
    setState('PENDING');
    const order: string[] = [];
    vi.mocked(escrow.transitionEscrow).mockImplementation(async (req) => {
      order.push('commit-tx');
      return {
        transition: { id: 't', toState: req.toState } as never,
        escrow: { id: req.escrowId, investmentId: 'inv-1', state: req.toState },
      };
    });
    vi.mocked(auditService.anchor).mockImplementation(async () => {
      order.push('anchor');
      return {} as never;
    });

    await investmentEscrowService.cancel('inv-1', owner);
    expect(order).toEqual(['commit-tx', 'anchor']);
  });

  it('keeps the state change when the audit call fails', async () => {
    setState('PENDING');
    vi.mocked(auditService.anchor).mockRejectedValue(new Error('chain down'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await expect(investmentEscrowService.cancel('inv-1', owner)).resolves.toEqual({
      state: 'CANCELLED',
    });
  });
});
