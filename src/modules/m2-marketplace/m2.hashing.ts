// Module 2 – Escrow transition hash chain (pure).
// transitionHash = SHA-256(previousHash + canonicalStringify(row fields)). See contract 5.3.

import type { EscrowState } from '@prisma/client';
// Reuses M5's hashing helpers on purpose (same canonical form as the audit hashes); m5.service does not export them.
// eslint-disable-next-line no-restricted-imports
import { canonicalStringify, sha256 } from '../m5-audit/m5.hashing';

/** previousHash of the first transition of an escrow. */
export const ZERO_HASH = '0'.repeat(64);

export interface TransitionHashInput {
  id: string;
  escrowId: string;
  fromState: EscrowState | null;
  toState: EscrowState;
  actorId: string;
  reason: string;
  reportId: string | null; // null, never undefined
  previousHash: string;
  createdAt: Date;
}

export function computeTransitionHash(input: TransitionHashInput): string {
  const data = {
    id: input.id,
    escrowId: input.escrowId,
    fromState: input.fromState,
    toState: input.toState,
    actorId: input.actorId,
    reason: input.reason,
    reportId: input.reportId,
    previousHash: input.previousHash,
    createdAt: input.createdAt,
  };
  return sha256(input.previousHash + canonicalStringify(data));
}

export type ChainVerification = { valid: true } | { valid: false; brokenAt: string };

/** Checks one escrow's rows, oldest first. brokenAt is the id of the first bad row. */
export function verifyTransitionChain(
  rows: readonly (TransitionHashInput & { transitionHash: string })[],
): ChainVerification {
  let expectedPrevious = ZERO_HASH;
  for (const row of rows) {
    if (
      row.previousHash !== expectedPrevious ||
      computeTransitionHash(row) !== row.transitionHash
    ) {
      return { valid: false, brokenAt: row.id };
    }
    expectedPrevious = row.transitionHash;
  }
  return { valid: true };
}
