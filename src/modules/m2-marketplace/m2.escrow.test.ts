import { Prisma, type EscrowState } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpError } from '../../shared/errors';
import { transitionEscrow } from './m2.escrow';
import { computeTransitionHash, verifyTransitionChain, ZERO_HASH } from './m2.hashing';

interface Row {
  id: string;
  escrowId: string;
  fromState: EscrowState | null;
  toState: EscrowState;
  actorId: string;
  reason: string;
  reportId: string | null;
  previousHash: string;
  transitionHash: string;
  createdAt: Date;
}

// A small in-memory database. $transaction restores the snapshot when the callback throws.
const db = vi.hoisted(() => ({
  escrows: new Map<string, { id: string; investmentId: string; state: EscrowState }>(),
  rows: [] as Row[],
  failInsert: null as Error | null,
}));

vi.mock('../../shared/prisma', () => {
  const tick = () => Promise.resolve(); // lets parallel calls interleave

  const tx = {
    escrowRecord: {
      findUnique: async ({ where }: { where: { id: string } }) => {
        await tick();
        const escrow = db.escrows.get(where.id);
        return escrow ? { ...escrow } : null;
      },
      updateMany: async ({
        where,
        data,
      }: {
        where: { id: string; state: EscrowState };
        data: { state: EscrowState };
      }) => {
        await tick();
        const escrow = db.escrows.get(where.id);
        if (!escrow || escrow.state !== where.state) return { count: 0 };
        escrow.state = data.state;
        return { count: 1 };
      },
    },
    escrowStateTransition: {
      findFirst: async ({ where }: { where: { escrowId: string } }) => {
        await tick();
        const mine = db.rows.filter((r) => r.escrowId === where.escrowId);
        mine.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
        return mine[0] ?? null;
      },
      create: async ({ data }: { data: Row }) => {
        await tick();
        if (db.failInsert) throw db.failInsert;
        db.rows.push({ ...data });
        return { ...data };
      },
    },
  };

  const prisma = {
    $transaction: async (fn: (t: typeof tx) => Promise<unknown>) => {
      const snapshot = {
        escrows: new Map([...db.escrows].map(([k, v]) => [k, { ...v }])),
        rows: [...db.rows],
      };
      try {
        return await fn(tx);
      } catch (err) {
        db.escrows = snapshot.escrows;
        db.rows = snapshot.rows;
        throw err;
      }
    },
  };
  return { prisma };
});

function seed(state: EscrowState = 'PENDING') {
  db.escrows.set('es-1', { id: 'es-1', investmentId: 'inv-1', state });
}

const req = (toState: EscrowState, extra = {}) => ({
  escrowId: 'es-1',
  toState,
  actorId: 'user-1',
  reason: 'test',
  ...extra,
});

async function status(promise: Promise<unknown>): Promise<number | 'ok'> {
  try {
    await promise;
    return 'ok';
  } catch (err) {
    return err instanceof HttpError ? err.status : 500;
  }
}

beforeEach(() => {
  db.escrows = new Map();
  db.rows = [];
  db.failInsert = null;
  vi.restoreAllMocks();
});

describe('transitionEscrow', () => {
  it('returns 404 for an unknown escrow', async () => {
    expect(await status(transitionEscrow(req('COMMITTED')))).toBe(404);
  });

  it('rejects an illegal move with 409 and writes nothing', async () => {
    seed('PENDING');
    expect(await status(transitionEscrow(req('LOCKED')))).toBe(409);
    expect(db.rows).toHaveLength(0);
    expect(db.escrows.get('es-1')?.state).toBe('PENDING');
  });

  it('moves the state and inserts a transition that starts the chain with ZERO_HASH', async () => {
    seed('PENDING');
    const { transition, escrow } = await transitionEscrow(req('COMMITTED'));

    expect(escrow).toEqual({ id: 'es-1', investmentId: 'inv-1', state: 'COMMITTED' });
    expect(db.escrows.get('es-1')?.state).toBe('COMMITTED');
    expect(transition.fromState).toBe('PENDING');
    expect(transition.previousHash).toBe(ZERO_HASH);
    expect(transition.transitionHash).toBe(computeTransitionHash(transition));
    expect(db.rows).toHaveLength(1);
  });

  it('links the second transition to the first and builds a verifiable chain', async () => {
    seed('PENDING');
    const first = await transitionEscrow(req('COMMITTED'));
    const second = await transitionEscrow(req('LOCKED', { actorId: 'system' }));

    expect(second.transition.previousHash).toBe(first.transition.transitionHash);
    expect(verifyTransitionChain(db.rows)).toEqual({ valid: true });
  });

  it('keeps createdAt strictly increasing even when the clock does not move', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-01T10:00:00.000Z'));
    seed('PENDING');
    const first = await transitionEscrow(req('COMMITTED'));
    const second = await transitionEscrow(req('LOCKED'));

    expect(second.transition.createdAt.getTime()).toBe(first.transition.createdAt.getTime() + 1);
  });

  it('keeps the clock when it is already later than the previous row', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-01T10:00:00.000Z'));
    seed('PENDING');
    await transitionEscrow(req('COMMITTED'));
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-01T10:00:05.000Z'));
    const second = await transitionEscrow(req('LOCKED'));

    expect(second.transition.createdAt.toISOString()).toBe('2026-12-01T10:00:05.000Z');
  });

  it('stores reportId as null when it is not given, and keeps it when given', async () => {
    seed('LOCKED');
    const { transition } = await transitionEscrow(req('RELEASED', { reportId: 'report-1' }));
    expect(transition.reportId).toBe('report-1');

    seed('PENDING');
    db.rows = [];
    const other = await transitionEscrow(req('CANCELLED'));
    expect(other.transition.reportId).toBeNull();
  });

  it('refuses a state outside allowedFrom with 409', async () => {
    seed('LOCKED');
    expect(
      await status(transitionEscrow(req('CANCELLED', { allowedFrom: ['PENDING', 'COMMITTED'] }))),
    ).toBe(409);
    expect(db.escrows.get('es-1')?.state).toBe('LOCKED');
  });

  it('rolls back the state change when the insert fails', async () => {
    seed('PENDING');
    db.failInsert = new Error('disk full');

    await expect(transitionEscrow(req('COMMITTED'))).rejects.toThrow('disk full');
    expect(db.escrows.get('es-1')?.state).toBe('PENDING');
    expect(db.rows).toHaveLength(0);
  });

  it('maps a unique-key violation to 409 and rolls back', async () => {
    seed('PENDING');
    db.failInsert = new Prisma.PrismaClientKnownRequestError('duplicate', {
      code: 'P2002',
      clientVersion: 'test',
    });

    expect(await status(transitionEscrow(req('COMMITTED')))).toBe(409);
    expect(db.escrows.get('es-1')?.state).toBe('PENDING');
  });

  it('lets exactly one of two parallel commits win; the other gets 409', async () => {
    seed('PENDING');
    const results = await Promise.all([
      status(transitionEscrow(req('COMMITTED'))),
      status(transitionEscrow(req('COMMITTED'))),
    ]);

    expect(results.filter((r) => r === 'ok')).toHaveLength(1);
    expect(results.filter((r) => r === 409)).toHaveLength(1);
    expect(db.rows).toHaveLength(1);
  });

  it('lets exactly one of a parallel commit and cancel win', async () => {
    seed('PENDING');
    const results = await Promise.all([
      status(transitionEscrow(req('COMMITTED'))),
      status(transitionEscrow(req('CANCELLED'))),
    ]);

    expect(results.filter((r) => r === 'ok')).toHaveLength(1);
    expect(db.rows).toHaveLength(1);
    expect(verifyTransitionChain(db.rows)).toEqual({ valid: true });
  });

  it('allows nothing after a final state', async () => {
    seed('CANCELLED');
    expect(await status(transitionEscrow(req('COMMITTED')))).toBe(409);
    seed('RELEASED');
    expect(await status(transitionEscrow(req('CANCELLED')))).toBe(409);
  });
});
