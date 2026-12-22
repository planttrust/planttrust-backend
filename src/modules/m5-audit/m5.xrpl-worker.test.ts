import type { PrismaClient } from '@prisma/client';
import { afterEach, expect, it, vi } from 'vitest';
import {
  createAnchorWorker,
  createUnresolvedWarningReporter,
  runAnchorCycle,
} from './m5.xrpl-worker';

const xrpl = { prepareAnchorTx: vi.fn(), resolveOutcome: vi.fn(), submitPrepared: vi.fn() };

afterEach(() => vi.useRealTimers());

it('does not overlap cycles, drains the current cycle on stop, and can restart', async () => {
  vi.useFakeTimers();
  let finish!: () => void;
  const tx = vi.fn().mockReturnValueOnce(
    new Promise<void>((resolve) => {
      finish = resolve;
    }),
  );
  tx.mockResolvedValue('idle');
  const db = { $transaction: tx } as unknown as Pick<PrismaClient, '$transaction'>;
  const closed = vi.fn(async () => undefined);
  const onCycle = vi.fn();
  const worker = createAnchorWorker(db, { xrpl, configured: true, close: closed, onCycle });
  worker.start();
  worker.start();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(tx).toHaveBeenCalledTimes(1);

  const stopping = worker.stop();
  expect(worker.stop()).toBe(stopping);
  worker.start();
  expect(closed).not.toHaveBeenCalled();
  finish();
  await stopping;
  expect(closed).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(tx).toHaveBeenCalledTimes(1);
  worker.start();
  await vi.advanceTimersByTimeAsync(2_100);
  expect(tx).toHaveBeenCalledTimes(3);
  await worker.stop();
});

it('does not schedule more cycles when configuration is missing', async () => {
  vi.useFakeTimers();
  const tx = vi.fn();
  const db = { $transaction: tx } as unknown as Pick<PrismaClient, '$transaction'>;
  const onCycle = vi.fn();
  const worker = createAnchorWorker(db, { xrpl, configured: false, onCycle });
  worker.start();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(tx).not.toHaveBeenCalled();
  expect(onCycle).toHaveBeenCalledExactlyOnceWith('disabled');
  await worker.stop();
});

it('backs off repeated database failures up to a two-minute cap', async () => {
  vi.useFakeTimers();
  const tx = vi.fn().mockRejectedValue(new Error('database details'));
  const db = { $transaction: tx } as unknown as Pick<PrismaClient, '$transaction'>;
  const onCycle = vi.fn();
  const worker = createAnchorWorker(db, { xrpl, configured: true, onCycle });
  worker.start();
  for (const delay of [5_000, 10_000, 20_000, 40_000, 80_000, 120_000, 120_000]) {
    const before = tx.mock.calls.length;
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(tx).toHaveBeenCalledTimes(before);
    await vi.advanceTimersByTimeAsync(1);
    expect(tx).toHaveBeenCalledTimes(before + 1);
  }
  expect(onCycle).toHaveBeenLastCalledWith('database_unavailable');
  await worker.stop();
});

it('warns after five minutes, rate-limits repeats, and projects only safe fields', () => {
  const warn = vi.fn();
  let now = 299_999;
  const report = createUnresolvedWarningReporter(warn, () => now);
  const input = {
    attemptId: 'attempt-1',
    state: 'unknown' as const,
    createdAt: new Date(0),
    lastError: 'lookup_uncertain' as const,
    reconciliationSource: 'fallback' as const,
    nextActionAt: new Date(320_000),
    rawReason: 'secret-looking raw SDK detail',
    txBlob: 'discard-me',
  };

  report(input);
  expect(warn).not.toHaveBeenCalled();
  now = 300_000;
  report(input);
  expect(warn).toHaveBeenCalledExactlyOnceWith({
    event: 'xrpl_anchor_unresolved',
    attemptId: 'attempt-1',
    state: 'unknown',
    ageMs: 300_000,
    lastError: 'lookup_uncertain',
    reconciliationSource: 'fallback',
    nextActionAt: new Date(320_000).toISOString(),
    retryInMs: 20_000,
  });
  expect(JSON.stringify(warn.mock.calls)).not.toContain(input.rawReason);
  expect(JSON.stringify(warn.mock.calls)).not.toContain(input.txBlob);
  now = 599_999;
  report({ ...input, attemptId: 'attempt-2' });
  expect(warn).toHaveBeenCalledTimes(1);
  now = 600_000;
  report(input);
  expect(warn).toHaveBeenCalledTimes(2);
});

it('observes unresolved fallback retries only after the transaction has committed', async () => {
  const at = new Date('2026-01-01T00:10:00Z');
  const attempt = {
    id: 'attempt-1',
    state: 'submitted',
    lastError: null,
    txHash: 'A'.repeat(64),
    txBlob: 'fixture-blob',
    account: 'rTest',
    sequence: 1n,
    searchFromLedger: 100n,
    lastLedgerSequence: 104n,
    nextActionAt: null,
    lastCheckedAt: null,
    lastSubmissionAt: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    auditTrail: { hash: 'a'.repeat(64) },
  };
  const tx = {
    $queryRaw: vi.fn().mockResolvedValue([{ held: true }]),
    xrplAnchorAttempt: {
      findFirst: vi.fn().mockResolvedValue(attempt),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
  };
  const onUnresolved = vi.fn();
  const rpc: Parameters<typeof runAnchorCycle>[0]['xrpl'] = {
    prepareAnchorTx: vi.fn(),
    resolveOutcome: async (prepared, source) => {
      source?.('fallback');
      return { status: 'unknown', txHash: prepared.txHash, reason: 'raw SDK text' };
    },
    submitPrepared: vi.fn(),
  };
  const db = {
    $transaction: vi.fn(async (run: (client: typeof tx) => unknown) => {
      const result = await run(tx);
      expect(onUnresolved).not.toHaveBeenCalled();
      return result;
    }),
  } as unknown as Pick<PrismaClient, '$transaction'>;
  await expect(
    runAnchorCycle({ db, xrpl: rpc, configured: true, now: () => at, onUnresolved }),
  ).resolves.toBe('deferred');
  expect(onUnresolved).toHaveBeenCalledExactlyOnceWith({
    attemptId: attempt.id,
    state: 'unknown',
    createdAt: attempt.createdAt,
    lastError: 'lookup_uncertain',
    reconciliationSource: 'fallback',
    nextActionAt: new Date(at.getTime() + 5_000),
  });
  expect(rpc.submitPrepared).not.toHaveBeenCalled();
  expect(rpc.prepareAnchorTx).not.toHaveBeenCalled();
});
