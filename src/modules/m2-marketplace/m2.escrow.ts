// Module 2 – One escrow state change in one database transaction.
// No authorization here (see m2.escrowService.ts) and no audit call: the caller anchors after commit.

import { randomUUID } from 'node:crypto';
import { Prisma, type EscrowState, type EscrowStateTransition } from '@prisma/client';
import { HttpError, notFoundError } from '../../shared/errors';
import { prisma } from '../../shared/prisma';
import { computeTransitionHash, ZERO_HASH } from './m2.hashing';
import { assertTransition } from './m2.stateMachine';

export interface TransitionRequest {
  escrowId: string;
  toState: EscrowState;
  actorId: string; // user id, or 'system' for the automatic lock
  reason: string;
  reportId?: string | null;
  /** The state must be one of these when the transaction runs, otherwise 409. Guards against stale reads. */
  allowedFrom?: readonly EscrowState[];
}

export interface TransitionResult {
  transition: EscrowStateTransition;
  escrow: { id: string; investmentId: string; state: EscrowState };
}

const concurrentChange = () =>
  new HttpError(409, 'ESCROW_CONCURRENT_CHANGE', 'The escrow state was changed by another request');

/**
 * Moves an escrow to a new state:
 * 1. read the state and check the transition table,
 * 2. compare-and-set the state (this takes the row lock, so changes to one escrow run one at a time),
 * 3. read the previous hash, compute the new hash, insert the transition row.
 * Any failure throws, and the whole transaction rolls back.
 */
export async function transitionEscrow(
  request: TransitionRequest,
  db: Prisma.TransactionClient | typeof prisma = prisma,
): Promise<TransitionResult> {
  const run = async (tx: Prisma.TransactionClient): Promise<TransitionResult> => {
    const current = await tx.escrowRecord.findUnique({ where: { id: request.escrowId } });
    if (!current) throw notFoundError('Escrow not found');

    if (request.allowedFrom && !request.allowedFrom.includes(current.state)) {
      throw new HttpError(
        409,
        'ESCROW_INVALID_TRANSITION',
        `Escrow cannot move from ${current.state} to ${request.toState} for this request`,
      );
    }
    assertTransition(current.state, request.toState);

    const updated = await tx.escrowRecord.updateMany({
      where: { id: current.id, state: current.state },
      data: { state: request.toState },
    });
    if (updated.count === 0) throw concurrentChange();

    const previous = await tx.escrowStateTransition.findFirst({
      where: { escrowId: current.id },
      orderBy: { createdAt: 'desc' },
      select: { transitionHash: true, createdAt: true },
    });

    // Strictly later than the previous row, so the order of the chain is never ambiguous.
    const now = Date.now();
    const createdAt = new Date(previous ? Math.max(now, previous.createdAt.getTime() + 1) : now);
    const previousHash = previous?.transitionHash ?? ZERO_HASH;
    const id = randomUUID();
    const reportId = request.reportId ?? null;

    const transitionHash = computeTransitionHash({
      id,
      escrowId: current.id,
      fromState: current.state,
      toState: request.toState,
      actorId: request.actorId,
      reason: request.reason,
      reportId,
      previousHash,
      createdAt,
    });

    const transition = await tx.escrowStateTransition.create({
      data: {
        id,
        escrowId: current.id,
        fromState: current.state,
        toState: request.toState,
        actorId: request.actorId,
        reason: request.reason,
        reportId,
        previousHash,
        transitionHash,
        createdAt,
      },
    });

    return {
      transition,
      escrow: { id: current.id, investmentId: current.investmentId, state: request.toState },
    };
  };

  try {
    // A client that is already a transaction client is used as is.
    return '$transaction' in db ? await db.$transaction((tx) => run(tx)) : await run(db);
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      throw concurrentChange();
    }
    throw err;
  }
}
