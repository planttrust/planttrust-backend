import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runAnchorCycle } from './m5.xrpl-worker';
import {
  closeXrplConnection,
  resolveOutcome,
  type AnchorOutcome,
  type PreparedAnchorTx,
} from '../../shared/xrpl';
import { recordAnchorOutcome } from './m5.xrpl-attempts';

vi.mock('../../config/env', () => ({
  env: { XRPL_WALLET_SEED: 'sFixture', XRPL_NETWORK_URL: 'wss://s.altnet.rippletest.net:51233' },
}));

vi.mock('xrpl', async (importOriginal) => {
  const { RippledError } = await importOriginal<typeof import('xrpl')>();
  return {
    RippledError,
    Client: class {
      async connect() {}
      async disconnect() {}
      async request(request: { command: string }) {
        if (request.command === 'server_state') {
          return { result: { state: { network_id: 1, validated_ledger: { seq: 105 } } } };
        }
        if (request.command === 'tx') {
          throw new RippledError('txnNotFound', {
            error: 'txnNotFound',
            searched_all: true,
            request,
          });
        }
        throw new Error('Unexpected fixture request');
      }
    },
    Wallet: { fromSeed: () => ({ classicAddress: 'rWorkerFixture' }) },
  };
});

const isolatedUrl = process.env.M5_WORKER_DATABASE_URL;
const clockStart = Date.parse('2026-12-22T10:00:00Z');
const account = 'rWorkerFixture';

function gated() {
  let entered!: () => void;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    pending,
    release,
    async wait() {
      entered();
      await hold;
    },
  };
}

function mockXrpl() {
  let serial = 0;
  return {
    prepareAnchorTx: vi.fn(async (hash: string): Promise<PreparedAnchorTx> => ({
      hash,
      account,
      txHash: (++serial).toString(16).toUpperCase().padStart(64, '0'),
      txBlob: 'ABcd00EF',
      sequence: 5,
      searchFromLedger: 100,
      lastLedgerSequence: 104,
    })),
    resolveOutcome: vi.fn(async (prepared: PreparedAnchorTx): Promise<AnchorOutcome> => ({
      status: 'unknown',
      txHash: prepared.txHash,
      reason: 'raw RPC response',
    })),
    submitPrepared: vi.fn(async (prepared: PreparedAnchorTx, owned?: () => Promise<void>) => {
      await owned?.();
      return { status: 'submitted' as const, txHash: prepared.txHash };
    }),
  };
}

function validated(prepared: PreparedAnchorTx): AnchorOutcome {
  return {
    status: 'validated-success',
    txHash: prepared.txHash,
    ledgerIndex: 103,
    closeTime: new Date(clockStart).toISOString(),
  };
}

describe.skipIf(!isolatedUrl)('M5 worker with PostgreSQL coordination', () => {
  let first: PrismaClient;
  let second: PrismaClient;
  let xrpl: ReturnType<typeof mockXrpl>;
  let clock: number;

  beforeAll(async () => {
    const url = new URL(isolatedUrl!);
    if (
      url.protocol !== 'postgresql:' ||
      url.hostname !== '127.0.0.1' ||
      url.port !== '55487' ||
      url.username !== 'm5_verify' ||
      url.pathname !== '/m5_worker_verify' ||
      url.search ||
      url.hash ||
      !process.env.M5_ISOLATED_DATABASE_DIR
    )
      throw new Error('Expected the disposable worker database');
    first = new PrismaClient({ datasourceUrl: url.toString() });
    const [identity] = await first.$queryRaw<{ name: string; dataDir: string }[]>`
      SELECT current_database() AS name, current_setting('data_directory') AS "dataDir"
    `;
    expect(identity).toEqual({
      name: 'm5_worker_verify',
      dataDir: process.env.M5_ISOLATED_DATABASE_DIR,
    });
    second = new PrismaClient({ datasourceUrl: url.toString() });
  });

  beforeEach(async () => {
    await first.xrplAnchorAttempt.deleteMany();
    await first.auditTrail.deleteMany();
    xrpl = mockXrpl();
    clock = clockStart;
  });

  afterAll(async () => {
    await Promise.all([first?.$disconnect(), second?.$disconnect(), closeXrplConnection()]);
  });

  function cycle(db = first) {
    return runAnchorCycle({ db, xrpl, configured: true, now: () => new Date(clock) });
  }

  async function audit(hashDigit: string, order = 0) {
    return first.auditTrail.create({
      data: {
        type: 'PROJECT_REGISTERED',
        refId: hashDigit,
        hash: hashDigit.repeat(64),
        createdAt: new Date(clockStart + order),
      },
    });
  }

  async function killOwner() {
    const [owner] = await second.$queryRaw<{ stopped: boolean }[]>`
      SELECT pg_terminate_backend(pid, 5000) AS stopped FROM pg_locks
      WHERE locktype = 'advisory' AND granted AND classid = 1295337552::oid AND objid = 1::oid AND objsubid = 2
    `;
    expect(owner?.stopped).toBe(true);
  }

  it('prepares the oldest audit, commits before dispatch, and anchors only after validated reconciliation', async () => {
    const newer = await audit('a', 1);
    const oldest = await audit('b');
    await expect(cycle()).resolves.toBe('prepared');
    expect(xrpl.prepareAnchorTx).toHaveBeenCalledExactlyOnceWith(oldest.hash);
    expect(xrpl.submitPrepared).not.toHaveBeenCalled();
    const stored = await second.xrplAnchorAttempt.findFirstOrThrow();

    xrpl.submitPrepared.mockImplementationOnce(async (prepared, owns) => {
      const committed = await second.xrplAnchorAttempt.findUniqueOrThrow({
        where: { txHash: prepared.txHash },
      });
      expect(prepared.txBlob).toBe(committed.txBlob);
      expect(committed.id).toBe(stored.id);
      await owns?.();
      return { status: 'submitted', txHash: prepared.txHash };
    });
    await expect(cycle(second)).resolves.toBe('deferred');
    expect(xrpl.resolveOutcome.mock.invocationCallOrder[0]).toBeLessThan(
      xrpl.submitPrepared.mock.invocationCallOrder[0],
    );
    expect(await first.auditTrail.findUnique({ where: { id: oldest.id } })).toMatchObject({
      status: 'pending',
    });

    clock += 5_000;
    xrpl.resolveOutcome.mockImplementationOnce(async (prepared) => validated(prepared));
    await expect(cycle()).resolves.toBe('resolved');
    expect(await first.auditTrail.findUnique({ where: { id: oldest.id } })).toMatchObject({
      status: 'anchored',
      txHash: stored.txHash,
      ledgerIndex: 103n,
    });
    expect(await first.auditTrail.findUnique({ where: { id: newer.id } })).toMatchObject({
      status: 'pending',
    });
    expect(xrpl.prepareAnchorTx).toHaveBeenCalledTimes(1);
  });

  it('never submits when inserting the signed transaction fails', async () => {
    await audit('a');
    const prepare = xrpl.prepareAnchorTx.getMockImplementation()!;
    xrpl.prepareAnchorTx.mockImplementationOnce(async (hash) => ({
      ...(await prepare(hash)),
      txBlob: 'invalid',
    }));
    await expect(cycle()).resolves.toBe('database_unavailable');
    expect(await first.xrplAnchorAttempt.count()).toBe(0);
    expect(xrpl.submitPrepared).not.toHaveBeenCalled();
  });

  it('recovers the exact persisted transaction after a restart before submission', async () => {
    await audit('a');
    await expect(cycle()).resolves.toBe('prepared');
    const [signed] = await Promise.all(xrpl.prepareAnchorTx.mock.results.map(({ value }) => value));
    xrpl = mockXrpl();
    await expect(cycle(second)).resolves.toBe('deferred');
    expect(xrpl.resolveOutcome).toHaveBeenCalledExactlyOnceWith(signed, expect.any(Function));
    expect(xrpl.submitPrepared).toHaveBeenCalledExactlyOnceWith(signed, expect.any(Function));
    expect(xrpl.prepareAnchorTx).not.toHaveBeenCalled();
  });

  it('recovers an already-sent transaction when ownership was lost before the submission state committed', async () => {
    const row = await audit('a');
    await cycle();
    const sent = vi.fn();
    xrpl.submitPrepared.mockImplementationOnce(async (prepared, owns) => {
      await owns?.();
      sent(prepared);
      await killOwner();
      return { status: 'submitted', txHash: prepared.txHash };
    });
    await expect(cycle()).resolves.toBe('database_unavailable');
    expect(sent).toHaveBeenCalledTimes(1);
    expect(await second.xrplAnchorAttempt.findFirst()).toMatchObject({ state: 'prepared' });

    xrpl = mockXrpl();
    xrpl.resolveOutcome.mockImplementationOnce(async (prepared) => validated(prepared));
    await expect(cycle(second)).resolves.toBe('resolved');
    expect(xrpl.resolveOutcome).toHaveBeenCalledExactlyOnceWith(
      sent.mock.calls[0][0],
      expect.any(Function),
    );
    expect(xrpl.submitPrepared).not.toHaveBeenCalled();
    expect(xrpl.prepareAnchorTx).not.toHaveBeenCalled();
    expect(await second.auditTrail.findUnique({ where: { id: row.id } })).toMatchObject({
      status: 'anchored',
    });
  });

  it('keeps an unknown attempt reserved and backs off without preparing replacements', async () => {
    const row = await audit('a');
    await audit('b', 1);
    await cycle();
    await cycle();
    clock += 5_000;
    await expect(cycle()).resolves.toBe('deferred');
    expect(await first.xrplAnchorAttempt.findFirst()).toMatchObject({
      auditTrailId: row.id,
      state: 'unknown',
      lastError: 'lookup_uncertain',
      nextActionAt: new Date(clock + 10_000),
    });
    await expect(cycle(second)).resolves.toBe('idle');
    expect(xrpl.prepareAnchorTx).toHaveBeenCalledTimes(1);
    expect(xrpl.submitPrepared).toHaveBeenCalledTimes(1);
  });

  it('records validated failure, observes cooldown, and retries with a distinct attempt', async () => {
    const row = await audit('a');
    await cycle();
    const original = await first.xrplAnchorAttempt.findFirstOrThrow();
    xrpl.resolveOutcome.mockImplementationOnce(async ({ txHash }) => ({
      status: 'validated-failure',
      txHash,
      ledgerIndex: 103,
      result: 'tecNO_PERMISSION',
    }));
    await expect(cycle()).resolves.toBe('resolved');
    expect(await first.auditTrail.findUnique({ where: { id: row.id } })).toMatchObject({
      status: 'pending',
    });
    expect(await first.xrplAnchorAttempt.findFirst()).toMatchObject({
      state: 'validated_failure',
      lastError: 'validated_failure',
    });
    await expect(cycle()).resolves.toBe('idle');
    clock += 30_000;
    await expect(cycle()).resolves.toBe('prepared');
    const attempts = await first.xrplAnchorAttempt.findMany({ where: { auditTrailId: row.id } });
    expect(attempts).toHaveLength(2);
    expect(attempts.find(({ state }) => state === 'prepared')?.txHash).not.toBe(original.txHash);
  });

  it('serializes both phases across separate database clients and stops stale dispatch', async () => {
    await audit('a');
    await audit('b', 1);
    const preparing = gated();
    const prepare = xrpl.prepareAnchorTx.getMockImplementation()!;
    xrpl.prepareAnchorTx.mockImplementationOnce(async (hash) => {
      await preparing.wait();
      return prepare(hash);
    });
    const preparation = cycle();
    await preparing.pending;
    try {
      await expect(cycle(second)).resolves.toBe('busy');
    } finally {
      preparing.release();
    }
    await expect(preparation).resolves.toBe('prepared');

    const dispatching = gated();
    const send = vi.fn();
    xrpl.submitPrepared.mockImplementationOnce(async (prepared, owns) => {
      await dispatching.wait();
      await owns?.();
      send(prepared);
      return { status: 'submitted', txHash: prepared.txHash };
    });
    const stale = cycle();
    await dispatching.pending;
    try {
      await expect(cycle(second)).resolves.toBe('busy');
      await killOwner();
      await expect(cycle(second)).resolves.toBe('deferred');
    } finally {
      dispatching.release();
    }
    await expect(stale).resolves.toBe('database_unavailable');
    expect(send).not.toHaveBeenCalled();
    expect(xrpl.prepareAnchorTx).toHaveBeenCalledTimes(1);
    expect(await second.xrplAnchorAttempt.count()).toBe(1);
  });

  it('only releases an expired attempt when SDK evidence covers both stored ledger bounds', async () => {
    const row = await audit('a');
    await expect(cycle()).resolves.toBe('prepared');
    const prepared = await xrpl.prepareAnchorTx.mock.results[0].value;
    const narrower = await resolveOutcome({ ...prepared, searchFromLedger: 101 });
    expect(narrower.status).toBe('expired-not-applied');
    await expect(
      recordAnchorOutcome(first, narrower, new Date(clock), new Date(clock)),
    ).resolves.toBe(false);
    expect(await first.xrplAnchorAttempt.findFirst()).toMatchObject({ state: 'prepared' });

    xrpl.resolveOutcome.mockImplementationOnce(resolveOutcome);
    await expect(cycle(second)).resolves.toBe('resolved');
    expect(xrpl.submitPrepared).not.toHaveBeenCalled();
    expect(await first.xrplAnchorAttempt.findFirst()).toMatchObject({
      state: 'expired_not_applied',
      nextActionAt: null,
      resolvedAt: new Date(clock),
    });
    expect(await first.auditTrail.findUnique({ where: { id: row.id } })).toMatchObject({
      status: 'pending',
    });
    clock += 30_000;
    await expect(cycle()).resolves.toBe('prepared');
  });

  it('leaves audits alone on missing configuration or preparation failure and retries network uncertainty', async () => {
    await audit('a');
    await expect(runAnchorCycle({ db: first, xrpl, configured: false })).resolves.toBe('disabled');
    expect(xrpl.prepareAnchorTx).not.toHaveBeenCalled();
    xrpl.prepareAnchorTx.mockRejectedValueOnce(new Error('sensitive connection details'));
    await expect(cycle()).resolves.toBe('prepare_unavailable');
    expect(await first.xrplAnchorAttempt.count()).toBe(0);
    await expect(cycle()).resolves.toBe('prepared');
    xrpl.submitPrepared.mockRejectedValueOnce(new Error('sensitive transport details'));
    await expect(cycle()).resolves.toBe('deferred');
    expect(await first.xrplAnchorAttempt.findFirst()).toMatchObject({
      state: 'unknown',
      lastError: 'submission_uncertain',
      nextActionAt: new Date(clock + 5_000),
    });
    clock += 5_000;
    await expect(cycle(second)).resolves.toBe('deferred');
    const [firstSend, retry] = xrpl.submitPrepared.mock.calls;
    expect(retry[0]).toEqual(firstSend[0]);
  });
});
