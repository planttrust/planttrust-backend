// Module 2 – Escrow workflows for investors and admins: authorization, transitions, audit events.
// Only m2.escrow.ts touches the database transaction. Audit calls happen after it commits.

import type { EscrowRecord, EscrowState, Investment } from '@prisma/client';
import type { AuthUser } from '../../shared/auth';
import { forbidden, HttpError, notFoundError } from '../../shared/errors';
import { prisma } from '../../shared/prisma';
import { projectService } from '../m4-geofencing/m4.service';
import { auditService } from '../m5-audit/m5.service';
import { transitionEscrow, type TransitionResult } from './m2.escrow';

type InvestmentWithEscrow = Investment & { escrowRecord: EscrowRecord };

async function loadInvestment(investmentId: string): Promise<InvestmentWithEscrow> {
  const investment = await prisma.investment.findUnique({
    where: { id: investmentId },
    include: { escrowRecord: true },
  });
  if (!investment?.escrowRecord) throw notFoundError('Investment not found');
  return investment as InvestmentWithEscrow;
}

/** Contract 6.2. Runs only after the transaction has committed; a failure never undoes the change. */
async function anchorTransition(investment: Investment, result: TransitionResult): Promise<void> {
  const { transition } = result;
  try {
    await auditService.anchor('ESCROW_STATE_CHANGED', transition.id, {
      escrowId: transition.escrowId,
      investmentId: investment.id,
      projectId: investment.projectId,
      from: transition.fromState,
      to: transition.toState,
      actor: transition.actorId,
      reason: transition.reason,
      transitionHash: transition.transitionHash,
    });
  } catch (err) {
    console.error('ESCROW_STATE_CHANGED audit event failed', transition.id, err);
  }
}

function assertOwner(investment: Investment, actor: AuthUser): void {
  if (actor.role !== 'investor' || investment.investorId !== actor.id) {
    throw forbidden('Only the investor who owns this investment can do this');
  }
}

async function runAndAnchor(
  investment: Investment,
  request: Parameters<typeof transitionEscrow>[0],
): Promise<TransitionResult> {
  const result = await transitionEscrow(request); // throws on failure; nothing is anchored then
  await anchorTransition(investment, result);
  return result;
}

export const investmentEscrowService = {
  /**
   * PENDING -> COMMITTED, then COMMITTED -> LOCKED while the listing is open (two transitions).
   * Retry: if the escrow is already COMMITTED (the lock failed earlier), only the lock is done.
   * The lock needs M4's project status to be 'open'; otherwise the escrow stays COMMITTED (200).
   * The commit row is never written twice. Owner investor only.
   */
  async commit(investmentId: string, actor: AuthUser): Promise<{ state: EscrowState }> {
    const investment = await loadInvestment(investmentId);
    assertOwner(investment, actor);

    let state = investment.escrowRecord.state;
    const escrowId = investment.escrowRecord.id;

    if (state === 'PENDING') {
      const committed = await runAndAnchor(investment, {
        escrowId,
        toState: 'COMMITTED',
        actorId: actor.id,
        reason: 'Investor committed funds',
        allowedFrom: ['PENDING'],
      });
      state = committed.escrow.state;
    } else if (state !== 'COMMITTED') {
      throw new HttpError(409, 'ESCROW_INVALID_TRANSITION', `Escrow is already ${state}`);
    }

    // Reached with COMMITTED, either from the step above or from a retry.
    // The lock depends on M4's own project status. M2's derived 'funded' listing status (goal reached)
    // must not block it: a COMMITTED escrow counts toward the goal, so the investment that fills the
    // goal would otherwise never lock.
    const project = await projectService.getById(investment.projectId);
    if (project?.status === 'open') {
      // If this fails, the commit stays recorded and the client retries commit() to finish the lock.
      const locked = await runAndAnchor(investment, {
        escrowId,
        toState: 'LOCKED',
        actorId: 'system',
        reason: 'Automatic lock after commit while the listing is open',
        allowedFrom: ['COMMITTED'],
      });
      state = locked.escrow.state;
    }
    // Otherwise nothing is left to do: the escrow stays COMMITTED and the answer is the same
    // on every call (200, COMMITTED) for the same escrow state and project status.

    return { state };
  },

  /**
   * Cancel from PENDING or COMMITTED: owner investor or admin. From LOCKED: admin only.
   * RELEASED and CANCELLED are final (409).
   */
  async cancel(investmentId: string, actor: AuthUser): Promise<{ state: EscrowState }> {
    const investment = await loadInvestment(investmentId);
    const isAdmin = actor.role === 'admin';
    if (!isAdmin) assertOwner(investment, actor);

    // Re-checked inside the transaction, so a state change after the read above cannot widen the rights.
    const allowedFrom: EscrowState[] = isAdmin
      ? ['PENDING', 'COMMITTED', 'LOCKED']
      : ['PENDING', 'COMMITTED'];
    if (!allowedFrom.includes(investment.escrowRecord.state)) {
      if (investment.escrowRecord.state === 'LOCKED') {
        throw forbidden('Only an admin can cancel a locked investment');
      }
      throw new HttpError(
        409,
        'ESCROW_INVALID_TRANSITION',
        `Escrow is already ${investment.escrowRecord.state}`,
      );
    }

    const result = await runAndAnchor(investment, {
      escrowId: investment.escrowRecord.id,
      toState: 'CANCELLED',
      actorId: actor.id,
      // Fixed text only: user input never enters the hash chain or the audit payload.
      reason: isAdmin ? 'Cancelled by admin' : 'Cancelled by investor',
      allowedFrom,
    });
    return { state: result.escrow.state };
  },
};
