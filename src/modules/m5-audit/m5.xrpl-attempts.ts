import type { Prisma, PrismaClient, XrplAnchorAttempt } from '@prisma/client';
import type { AnchorOutcome, PreparedAnchorTx } from '../../shared/xrpl';

type AnchorStore = Pick<PrismaClient, '$transaction' | 'xrplAnchorAttempt'>;
export const unresolvedStates = ['prepared', 'submitted', 'unknown'] as const;

export async function persistPreparedAnchor(
  db: AnchorStore,
  auditTrailId: string,
  prepared: PreparedAnchorTx,
) {
  return db.$transaction((tx) => persistPreparedAnchorInTransaction(tx, auditTrailId, prepared));
}

export async function persistPreparedAnchorInTransaction(
  tx: Prisma.TransactionClient,
  auditTrailId: string,
  prepared: PreparedAnchorTx,
  nextActionAt?: Date,
) {
  const audit = await tx.auditTrail.findUnique({
    where: { id: auditTrailId, status: 'pending', hash: prepared.hash },
    select: { id: true },
  });
  if (!audit) throw new Error('Prepared XRPL transaction must match a pending audit record');

  // The migration's unique indexes arbitrate concurrent inserts for the audit and wallet.
  return tx.xrplAnchorAttempt.create({
    data: {
      auditTrailId,
      txHash: prepared.txHash,
      txBlob: prepared.txBlob,
      account: prepared.account,
      sequence: BigInt(prepared.sequence),
      searchFromLedger: BigInt(prepared.searchFromLedger),
      lastLedgerSequence: BigInt(prepared.lastLedgerSequence),
      ...(nextActionAt && { nextActionAt }),
    },
  });
}

export function restorePreparedAnchor(
  attempt: Pick<
    XrplAnchorAttempt,
    'txHash' | 'txBlob' | 'account' | 'sequence' | 'searchFromLedger' | 'lastLedgerSequence'
  > & { auditTrail: { hash: string } },
): PreparedAnchorTx {
  // Database checks bound these BIGINT fields to the XRPL unsigned 32-bit range.
  return {
    txHash: attempt.txHash,
    txBlob: attempt.txBlob,
    account: attempt.account,
    sequence: Number(attempt.sequence),
    searchFromLedger: Number(attempt.searchFromLedger),
    lastLedgerSequence: Number(attempt.lastLedgerSequence),
    hash: attempt.auditTrail.hash,
  };
}

export async function recordAnchorSubmission(
  db: Pick<AnchorStore, 'xrplAnchorAttempt'>,
  txHash: string,
  status: 'submitted' | 'unknown',
  nextActionAt: Date,
  recordedAt = new Date(),
) {
  return db.xrplAnchorAttempt.updateMany({
    where: { txHash, state: { in: [...unresolvedStates] } },
    data: {
      state: status,
      nextActionAt,
      lastSubmissionAt: recordedAt,
      lastError: status === 'unknown' ? 'submission_uncertain' : null,
    },
  });
}

type Expiry = Extract<AnchorOutcome, { status: 'expired-not-applied' }>;

async function requireExpiryProof(outcome: Expiry) {
  const { verifiedAnchorExpiryStart } = await import('../../shared/xrpl.js');
  const start = verifiedAnchorExpiryStart(outcome);
  if (start === undefined) {
    throw new Error('Verified ledger history is required to record XRPL expiry');
  }
  return start;
}

function unresolvedAttempt(txHash: string) {
  return { txHash, state: { in: [...unresolvedStates] } };
}

async function recordUnknown(
  db: Pick<AnchorStore, 'xrplAnchorAttempt'>,
  txHash: string,
  nextCheckAt: Date,
  checkedAt: Date,
) {
  const { count } = await db.xrplAnchorAttempt.updateMany({
    where: unresolvedAttempt(txHash),
    data: {
      state: 'unknown',
      nextActionAt: nextCheckAt,
      lastCheckedAt: checkedAt,
      lastError: 'lookup_uncertain',
    },
  });
  return count === 1;
}

export async function recordAnchorOutcome(
  db: AnchorStore,
  outcome: AnchorOutcome,
  nextCheckAt: Date,
  checkedAt = new Date(),
) {
  if (outcome.status === 'unknown')
    return recordUnknown(db, outcome.txHash, nextCheckAt, checkedAt);
  if (outcome.status === 'expired-not-applied') await requireExpiryProof(outcome);
  return db.$transaction((tx) =>
    recordAnchorOutcomeInTransaction(tx, outcome, nextCheckAt, checkedAt),
  );
}

export async function recordAnchorOutcomeInTransaction(
  tx: Prisma.TransactionClient,
  outcome: AnchorOutcome,
  nextCheckAt: Date,
  checkedAt: Date,
) {
  const where = unresolvedAttempt(outcome.txHash);
  if (outcome.status === 'unknown')
    return recordUnknown(tx, outcome.txHash, nextCheckAt, checkedAt);
  if (outcome.status === 'expired-not-applied') {
    const start = await requireExpiryProof(outcome);
    const { count } = await tx.xrplAnchorAttempt.updateMany({
      where: {
        ...where,
        searchFromLedger: BigInt(start),
        lastLedgerSequence: BigInt(outcome.lastLedgerSequence),
      },
      data: {
        state: 'expired_not_applied',
        nextActionAt: null,
        lastCheckedAt: checkedAt,
        resolvedAt: checkedAt,
        lastError: null,
      },
    });
    return count === 1;
  }

  const success = outcome.status === 'validated-success';
  const ledgerIndex = BigInt(outcome.ledgerIndex);
  const [attempt] = await tx.xrplAnchorAttempt.updateManyAndReturn({
    where,
    data: {
      state: success ? 'validated_success' : 'validated_failure',
      nextActionAt: null,
      lastCheckedAt: checkedAt,
      resolvedAt: checkedAt,
      validatedLedger: ledgerIndex,
      lastError: success ? null : 'validated_failure',
    },
    select: { auditTrailId: true },
  });
  if (!attempt) return false;

  if (success) {
    await tx.auditTrail.update({
      where: { id: attempt.auditTrailId, status: 'pending' },
      data: {
        status: 'anchored',
        txHash: outcome.txHash,
        ledgerIndex,
        anchoredAt: new Date(outcome.closeTime),
      },
    });
  }
  return true;
}
