// Module 2 – Escrow workflows for investors and admins: authorization, transitions, audit events.
// Only m2.escrow.ts touches the database transaction. Audit calls happen after it commits.

import type { EscrowRecord, EscrowState, Investment, Prisma } from '@prisma/client';
import type { AuthUser } from '../../shared/auth';
import { forbidden, HttpError, notFoundError } from '../../shared/errors';
import { prisma } from '../../shared/prisma';
import { projectService } from '../m4-geofencing/m4.service';
import { transitionEscrow } from './m2.escrow';
import {
  anchorTransition,
  dbNow,
  EXPIRY_REASON,
  expireReservation,
  isExpired,
  lockProjectFunding,
} from './m2.expiry';

type InvestmentWithEscrow = Investment & { escrowRecord: EscrowRecord };

async function loadInvestment(investmentId: string): Promise<InvestmentWithEscrow> {
  const investment = await prisma.investment.findUnique({
    where: { id: investmentId },
    include: { escrowRecord: true },
  });
  if (!investment?.escrowRecord) throw notFoundError('Investment not found');
  return investment as InvestmentWithEscrow;
}

/** The escrow as it is while this transaction holds the project lock. */
interface LockedEscrow {
  state: EscrowState;
  /** PENDING and past its 30 minutes: it must be expired, never committed. */
  isStale: boolean;
  /** Already CANCELLED by a system expiry. */
  wasExpired: boolean;
}

/**
 * Runs `work` in one transaction that holds the project's funding lock, so no other funding change
 * of this project can happen in between. The state and the database time are read after the lock.
 */
function withProjectLock<T>(
  investment: InvestmentWithEscrow,
  work: (tx: Prisma.TransactionClient, escrow: LockedEscrow) => Promise<T>,
): Promise<T> {
  return prisma.$transaction(async (tx) => {
    await lockProjectFunding(tx, investment.projectId);
    const current = await tx.escrowRecord.findUnique({
      where: { id: investment.escrowRecord.id },
      include: { transitions: { orderBy: { createdAt: 'desc' }, take: 1 } },
    });
    if (!current) throw notFoundError('Investment not found');

    const last = current.transitions[0];
    return work(tx, {
      state: current.state,
      isStale: current.state === 'PENDING' && isExpired(investment.createdAt, await dbNow(tx)),
      wasExpired:
        current.state === 'CANCELLED' &&
        last?.actorId === 'system' &&
        last.reason === EXPIRY_REASON,
    });
  });
}

/** Wrong role: 403. Another investor's investment: the same 404 as an unknown id, so ids don't leak. */
function assertOwner(investment: Investment, actor: AuthUser): void {
  if (actor.role !== 'investor') {
    throw forbidden('Only the investor who owns this investment can do this');
  }
  if (investment.investorId !== actor.id) throw notFoundError('Investment not found');
}

const reservationExpired = () =>
  new HttpError(
    409,
    'RESERVATION_EXPIRED',
    'This reservation has expired. Create a new investment.',
  );

export const investmentEscrowService = {
  /**
   * PENDING -> COMMITTED, then COMMITTED -> LOCKED while the listing is open (two transitions).
   * Retry: if the escrow is already COMMITTED (the lock failed earlier), only the lock is done.
   * The lock needs M4's project status to be 'open'; otherwise the escrow stays COMMITTED (200).
   * The commit row is never written twice. Owner investor only.
   * An expired reservation is cancelled, and every commit of it answers 409 RESERVATION_EXPIRED.
   */
  async commit(investmentId: string, actor: AuthUser): Promise<{ state: EscrowState }> {
    const investment = await loadInvestment(investmentId);
    assertOwner(investment, actor);
    const escrowId = investment.escrowRecord.id;

    const outcome = await withProjectLock(investment, async (tx, escrow) => {
      // Returned, not thrown: throwing here would roll the cancellation back.
      if (escrow.isStale) {
        return { expired: true, result: await expireReservation(tx, escrowId) };
      }
      if (escrow.wasExpired) return { expired: true, result: null };
      if (escrow.state === 'COMMITTED') return { expired: false, result: null };
      if (escrow.state !== 'PENDING') {
        throw new HttpError(409, 'ESCROW_INVALID_TRANSITION', `Escrow is already ${escrow.state}`);
      }
      const committed = await transitionEscrow(
        {
          escrowId,
          toState: 'COMMITTED',
          actorId: actor.id,
          reason: 'Investor committed funds',
          allowedFrom: ['PENDING'],
        },
        tx,
      );
      return { expired: false, result: committed };
    });

    if (outcome.result) await anchorTransition(investment, outcome.result);
    if (outcome.expired) throw reservationExpired();

    let state: EscrowState = 'COMMITTED'; // from the step above, or from an earlier call

    // The lock depends on M4's own project status. M2's derived 'funded' listing status (goal reached)
    // must not block it: a COMMITTED escrow counts toward the goal, so the investment that fills the
    // goal would otherwise never lock.
    const project = await projectService.getById(investment.projectId);
    if (project?.status === 'open') {
      // If this fails, the commit stays recorded and the client retries commit() to finish the lock.
      const locked = await withProjectLock(investment, (tx) =>
        transitionEscrow(
          {
            escrowId,
            toState: 'LOCKED',
            actorId: 'system',
            reason: 'Automatic lock after commit while the listing is open',
            allowedFrom: ['COMMITTED'],
          },
          tx,
        ),
      );
      await anchorTransition(investment, locked);
      state = locked.escrow.state;
    }
    // Otherwise nothing is left to do: the escrow stays COMMITTED and the answer is the same
    // on every call (200, COMMITTED) for the same escrow state and project status.

    return { state };
  },

  /**
   * Cancel from PENDING or COMMITTED: owner investor or admin. From LOCKED: admin only.
   * RELEASED and CANCELLED are final (409), except that an expired reservation answers 200
   * CANCELLED: it is recorded as a system expiry, whether this call or an earlier one wrote it.
   */
  async cancel(investmentId: string, actor: AuthUser): Promise<{ state: EscrowState }> {
    const investment = await loadInvestment(investmentId);
    const isAdmin = actor.role === 'admin';
    if (!isAdmin) assertOwner(investment, actor);
    const escrowId = investment.escrowRecord.id;

    const allowedFrom: EscrowState[] = isAdmin
      ? ['PENDING', 'COMMITTED', 'LOCKED']
      : ['PENDING', 'COMMITTED'];

    const result = await withProjectLock(investment, async (tx, escrow) => {
      if (escrow.isStale) return expireReservation(tx, escrowId);
      if (escrow.wasExpired) return null;
      if (!allowedFrom.includes(escrow.state)) {
        if (escrow.state === 'LOCKED') {
          throw forbidden('Only an admin can cancel a locked investment');
        }
        throw new HttpError(409, 'ESCROW_INVALID_TRANSITION', `Escrow is already ${escrow.state}`);
      }
      return transitionEscrow(
        {
          escrowId,
          toState: 'CANCELLED',
          actorId: actor.id,
          // Fixed text only: user input never enters the hash chain or the audit payload.
          reason: isAdmin ? 'Cancelled by admin' : 'Cancelled by investor',
          allowedFrom,
        },
        tx,
      );
    });

    if (result) await anchorTransition(investment, result);
    return { state: 'CANCELLED' };
  },
};
