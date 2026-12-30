// Module 2 – Escrow state machine (pure: no database access).
// Who may trigger a move is NOT decided here; see m2.escrowService.ts.

import type { EscrowState } from '@prisma/client';
import { HttpError } from '../../shared/errors';

export const ALLOWED_TRANSITIONS: Readonly<Record<EscrowState, readonly EscrowState[]>> = {
  PENDING: ['COMMITTED', 'CANCELLED'],
  COMMITTED: ['LOCKED', 'CANCELLED'],
  LOCKED: ['RELEASED', 'CANCELLED'],
  RELEASED: [],
  CANCELLED: [],
};

export function isFinalState(state: EscrowState): boolean {
  return ALLOWED_TRANSITIONS[state].length === 0;
}

export function canTransition(from: EscrowState, to: EscrowState): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

/** Throws HTTP 409 when the move is not in the transition table. */
export function assertTransition(from: EscrowState, to: EscrowState): void {
  if (!canTransition(from, to)) {
    throw new HttpError(
      409,
      'ESCROW_INVALID_TRANSITION',
      `Escrow cannot move from ${from} to ${to}`,
    );
  }
}
