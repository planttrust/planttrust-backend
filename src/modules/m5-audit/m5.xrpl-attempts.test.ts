import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  persistPreparedAnchor,
  recordAnchorOutcome,
  recordAnchorSubmission,
  restorePreparedAnchor,
} from './m5.xrpl-attempts';

const prepared = {
  txHash: 'A'.repeat(64),
  txBlob: 'DEADBEEF',
  account: 'rTestWallet',
  sequence: 4_294_967_294,
  searchFromLedger: 4_000_000_000,
  lastLedgerSequence: 4_000_000_004,
  hash: 'b'.repeat(64),
};
const { hash, ...payload } = prepared;
const stored = {
  ...payload,
  auditTrailId: 'audit-1',
  sequence: BigInt(prepared.sequence),
  searchFromLedger: BigInt(prepared.searchFromLedger),
  lastLedgerSequence: BigInt(prepared.lastLedgerSequence),
};
const checkedAt = new Date('2027-01-01T00:00:05Z');
const nextCheckAt = new Date('2027-01-01T00:01:00Z');
const unresolved = {
  txHash: prepared.txHash,
  state: { in: ['prepared', 'submitted', 'unknown'] },
};

const tx = {
  auditTrail: { findUnique: vi.fn(), update: vi.fn() },
  xrplAnchorAttempt: { create: vi.fn(), updateMany: vi.fn(), updateManyAndReturn: vi.fn() },
};
const db = {
  xrplAnchorAttempt: tx.xrplAnchorAttempt,
  $transaction: vi.fn(async (run: (client: typeof tx) => unknown) => run(tx)),
};
const store = db as unknown as Parameters<typeof persistPreparedAnchor>[0];

beforeEach(() => {
  vi.clearAllMocks();
  tx.auditTrail.findUnique.mockResolvedValue({ id: stored.auditTrailId });
  tx.auditTrail.update.mockResolvedValue({});
  tx.xrplAnchorAttempt.create.mockResolvedValue(stored);
  tx.xrplAnchorAttempt.updateMany.mockResolvedValue({ count: 1 });
  tx.xrplAnchorAttempt.updateManyAndReturn.mockResolvedValue([
    { auditTrailId: stored.auditTrailId },
  ]);
});

describe('XRPL attempt persistence', () => {
  it('persists the original signed fields against a matching pending audit', async () => {
    await expect(persistPreparedAnchor(store, stored.auditTrailId, prepared)).resolves.toEqual(
      stored,
    );
    expect(tx.auditTrail.findUnique).toHaveBeenCalledWith({
      where: { id: stored.auditTrailId, status: 'pending', hash },
      select: { id: true },
    });
    expect(tx.xrplAnchorAttempt.create).toHaveBeenCalledWith({ data: stored });
    expect(tx.auditTrail.update).not.toHaveBeenCalled();
  });

  it('does not persist an attempt for a missing, anchored, or mismatched audit', async () => {
    tx.auditTrail.findUnique.mockResolvedValueOnce(null);
    await expect(persistPreparedAnchor(store, stored.auditTrailId, prepared)).rejects.toThrow(
      /match a pending audit/,
    );
    expect(tx.xrplAnchorAttempt.create).not.toHaveBeenCalled();
  });

  it('propagates a reservation conflict without rewriting the signed transaction', async () => {
    const conflict = Object.assign(new Error('unique constraint'), { code: 'P2002' });
    tx.xrplAnchorAttempt.create.mockRejectedValueOnce(conflict);
    await expect(persistPreparedAnchor(store, stored.auditTrailId, prepared)).rejects.toBe(
      conflict,
    );
    expect(tx.xrplAnchorAttempt.create).toHaveBeenCalledTimes(1);
  });

  it('restores the exact signed transaction, including values above PostgreSQL INTEGER range', () => {
    expect(restorePreparedAnchor({ ...stored, auditTrail: { hash } })).toEqual(prepared);
  });

  it.each([
    ['submitted', null],
    ['unknown', 'submission_uncertain'],
  ] as const)('records a provisional submission as %s', async (status, lastError) => {
    await recordAnchorSubmission(store, prepared.txHash, status, nextCheckAt, checkedAt);
    expect(tx.xrplAnchorAttempt.updateMany).toHaveBeenCalledWith({
      where: unresolved,
      data: { state: status, nextActionAt: nextCheckAt, lastSubmissionAt: checkedAt, lastError },
    });
    expect(tx.auditTrail.update).not.toHaveBeenCalled();
  });

  it('reschedules an unknown outcome without storing its raw reason', async () => {
    await expect(
      recordAnchorOutcome(
        store,
        { status: 'unknown', txHash: prepared.txHash, reason: 'raw remote response' },
        nextCheckAt,
        checkedAt,
      ),
    ).resolves.toBe(true);
    expect(tx.xrplAnchorAttempt.updateMany).toHaveBeenCalledWith({
      where: unresolved,
      data: {
        state: 'unknown',
        nextActionAt: nextCheckAt,
        lastCheckedAt: checkedAt,
        lastError: 'lookup_uncertain',
      },
    });
    expect(tx.auditTrail.update).not.toHaveBeenCalled();
  });

  it('rejects expiry until bounded ledger history verification exists', async () => {
    await expect(
      recordAnchorOutcome(
        store,
        {
          status: 'expired-not-applied',
          txHash: prepared.txHash,
          lastLedgerSequence: prepared.lastLedgerSequence,
        },
        nextCheckAt,
      ),
    ).rejects.toThrow(/verified ledger history/i);
    expect(tx.xrplAnchorAttempt.updateMany).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it('finalizes a validated success and anchors the audit in the same transaction', async () => {
    const closeTime = '2027-01-01T00:00:04Z';
    await expect(
      recordAnchorOutcome(
        store,
        {
          status: 'validated-success',
          txHash: prepared.txHash,
          ledgerIndex: prepared.lastLedgerSequence,
          closeTime,
        },
        nextCheckAt,
        checkedAt,
      ),
    ).resolves.toBe(true);
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.xrplAnchorAttempt.updateManyAndReturn).toHaveBeenCalledWith({
      where: unresolved,
      data: {
        state: 'validated_success',
        nextActionAt: null,
        lastCheckedAt: checkedAt,
        resolvedAt: checkedAt,
        validatedLedger: stored.lastLedgerSequence,
        lastError: null,
      },
      select: { auditTrailId: true },
    });
    expect(tx.auditTrail.update).toHaveBeenCalledWith({
      where: { id: stored.auditTrailId, status: 'pending' },
      data: {
        status: 'anchored',
        txHash: prepared.txHash,
        ledgerIndex: stored.lastLedgerSequence,
        anchoredAt: new Date(closeTime),
      },
    });
  });

  it('resolves a validated failure and preserves pending audit status', async () => {
    await expect(
      recordAnchorOutcome(
        store,
        {
          status: 'validated-failure',
          txHash: prepared.txHash,
          ledgerIndex: prepared.lastLedgerSequence,
          result: 'tecNO_PERMISSION',
        },
        nextCheckAt,
        checkedAt,
      ),
    ).resolves.toBe(true);
    expect(tx.xrplAnchorAttempt.updateManyAndReturn).toHaveBeenCalledWith(
      expect.objectContaining({
        where: unresolved,
        data: expect.objectContaining({
          state: 'validated_failure',
          nextActionAt: null,
          lastError: 'validated_failure',
        }),
      }),
    );
    expect(tx.auditTrail.update).not.toHaveBeenCalled();
  });

  it('ignores a validated outcome when no unresolved attempt can be updated', async () => {
    tx.xrplAnchorAttempt.updateManyAndReturn.mockResolvedValueOnce([]);
    await expect(
      recordAnchorOutcome(
        store,
        {
          status: 'validated-success',
          txHash: prepared.txHash,
          ledgerIndex: prepared.lastLedgerSequence,
          closeTime: checkedAt.toISOString(),
        },
        nextCheckAt,
      ),
    ).resolves.toBe(false);
    expect(tx.auditTrail.update).not.toHaveBeenCalled();
  });
});
