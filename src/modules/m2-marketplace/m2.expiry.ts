// Module 2 – PENDING reservation expiry (contract 2.4), and the two helpers every funding state
// change shares: the per-project advisory lock and the audit call made after the commit.
// Expiry is lazy: there is no scheduler. An expired row stops counting immediately (see
// reservedAmountOf) and is moved to CANCELLED when commit, cancel or a new investment touches it.

import type { Investment, Prisma } from '@prisma/client';
import { prisma } from '../../shared/prisma';
import { auditService } from '../m5-audit/m5.service';
import { transitionEscrow, type TransitionResult } from './m2.escrow';

/** How long a PENDING investment reserves funding capacity. */
export const RESERVATION_TTL_MS = 30 * 60 * 1000;

/** Fixed transition reason of a system expiry. It also identifies an expired CANCELLED escrow. */
export const EXPIRY_REASON = 'Reservation expired';

/** Most expired reservations one sweep cancels; the rest wait for the next one. */
export const SWEEP_BATCH_SIZE = 50;

export function expiresAtOf(createdAt: Date): Date {
  return new Date(createdAt.getTime() + RESERVATION_TTL_MS);
}

/** A reservation is expired from the exact moment `expiresAt` is reached. */
export function isExpired(createdAt: Date, now: Date): boolean {
  return now.getTime() >= expiresAtOf(createdAt).getTime();
}

/** PENDING rows created at or before this moment are expired at `now`. */
export function expiryCutoff(now: Date): Date {
  return new Date(now.getTime() - RESERVATION_TTL_MS);
}

/**
 * PostgreSQL's current time. clock_timestamp(), not now(): now() is the start of the transaction,
 * which may be long before the advisory lock was granted. Read it after taking the lock.
 */
export async function dbNow(client: Pick<Prisma.TransactionClient, '$queryRaw'>): Promise<Date> {
  const rows = await client.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS "now"`;
  return rows[0].now;
}

/**
 * Takes a PostgreSQL transaction-level advisory lock for one project. Requests for the same project
 * wait for each other; other projects are not blocked. The lock is released automatically when the
 * surrounding transaction commits or rolls back. The key is a stable 64-bit hash of the project id.
 */
export async function lockProjectFunding(
  tx: Pick<Prisma.TransactionClient, '$executeRaw'>,
  projectId: string,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'m2:project-funding:' + projectId}, 0))`;
}

/** Contract 6.2. Call only after the transaction has committed; a failure never undoes the change. */
export async function anchorTransition(
  investment: Pick<Investment, 'id' | 'projectId'>,
  result: TransitionResult,
): Promise<void> {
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

/** PENDING -> CANCELLED by the system. The caller holds the project lock and has checked the age. */
export function expireReservation(
  tx: Prisma.TransactionClient,
  escrowId: string,
): Promise<TransitionResult> {
  return transitionEscrow(
    {
      escrowId,
      toState: 'CANCELLED',
      actorId: 'system',
      reason: EXPIRY_REASON,
      allowedFrom: ['PENDING'],
    },
    tx,
  );
}

/**
 * Cancels up to SWEEP_BATCH_SIZE expired reservations of one project, oldest first, each in its own
 * locked transaction. Best effort: it never throws, because capacity checks already ignore expired
 * rows. A row that another request has handled in the meantime is skipped.
 */
export async function sweepExpiredReservations(projectId: string): Promise<void> {
  try {
    const candidates = await prisma.investment.findMany({
      where: {
        projectId,
        createdAt: { lte: expiryCutoff(await dbNow(prisma)) },
        escrowRecord: { is: { state: 'PENDING' } },
      },
      include: { escrowRecord: true },
      orderBy: { createdAt: 'asc' },
      take: SWEEP_BATCH_SIZE,
    });

    for (const investment of candidates) {
      const escrowId = investment.escrowRecord?.id;
      if (!escrowId) continue;
      try {
        const result = await prisma.$transaction(async (tx) => {
          await lockProjectFunding(tx, projectId);
          const current = await tx.escrowRecord.findUnique({ where: { id: escrowId } });
          if (current?.state !== 'PENDING') return null;
          if (!isExpired(investment.createdAt, await dbNow(tx))) return null;
          return expireReservation(tx, escrowId);
        });
        if (result) await anchorTransition(investment, result);
      } catch (err) {
        console.error('Reservation expiry failed', investment.id, err);
      }
    }
  } catch (err) {
    console.error('Reservation expiry sweep failed', projectId, err);
  }
}
