import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Wallet } from 'xrpl';
import { sha256 } from './m5.hashing';
import {
  persistPreparedAnchor,
  recordAnchorOutcome,
  recordAnchorSubmission,
  restorePreparedAnchor,
} from './m5.xrpl-attempts';

const isolatedUrl = process.env.M5_ISOLATED_DATABASE_URL;
const isolatedDataDir = process.env.M5_ISOLATED_DATABASE_DIR;
const checkAgainAt = new Date('2026-12-22T09:10:00.000Z');
const checkedAt = new Date('2026-12-22T09:09:00.000Z');
const closeTime = '2026-12-22T09:08:59.000Z';

describe.skipIf(!isolatedUrl)('XRPL attempts in disposable PostgreSQL', () => {
  let db: PrismaClient;

  beforeAll(async () => {
    const url = new URL(isolatedUrl!);
    if (
      url.protocol !== 'postgresql:' ||
      url.hostname !== '127.0.0.1' ||
      url.port !== '55487' ||
      url.username !== 'm5_verify' ||
      url.pathname !== '/m5_phase2_verify' ||
      url.search ||
      url.hash ||
      !isolatedDataDir
    ) {
      throw new Error('Expected the dedicated local M5 verification database and data directory');
    }
    db = new PrismaClient({ datasourceUrl: url.toString() });
    const [identity] = await db.$queryRaw<
      Array<{ database: string; address: string; port: number; dataDir: string }>
    >`SELECT current_database() AS "database", host(inet_server_addr()) AS address,
        inet_server_port() AS port, current_setting('data_directory') AS "dataDir"`;
    expect(identity).toEqual({
      database: 'm5_phase2_verify',
      // Docker may publish the isolated loopback port to a different internal address and port.
      address: process.env.M5_ISOLATED_DATABASE_SERVER_ADDRESS ?? '127.0.0.1',
      port: Number(process.env.M5_ISOLATED_DATABASE_SERVER_PORT ?? '55487'),
      dataDir: isolatedDataDir,
    });
  });

  afterAll(async () => {
    await db?.$disconnect();
  });

  async function audit() {
    const refId = 'm5-pg-' + randomUUID();
    return db.auditTrail.create({
      data: { type: 'PROJECT_REGISTERED', refId, hash: sha256(refId) },
    });
  }

  function prepare(hash: string, account = 'rFixture' + randomUUID()) {
    return {
      hash,
      account,
      txHash: sha256(randomUUID()).toUpperCase(),
      txBlob: 'ABcd00EF',
      sequence: 4_294_967_294,
      searchFromLedger: 4_000_000_000,
      lastLedgerSequence: 4_000_000_004,
    };
  }

  function success(attempt: ReturnType<typeof prepare>) {
    return {
      status: 'validated-success' as const,
      txHash: attempt.txHash,
      ledgerIndex: attempt.lastLedgerSequence,
      closeTime,
    };
  }

  it('retains pending and anchored Sprint 1 rows, including the existing Merkle relation', async () => {
    const rows = await db.auditTrail.findMany({
      where: { refId: 'pre-phase2-baseline' },
      orderBy: { id: 'asc' },
      include: { xrplAttempts: true, merkleBatch: true },
    });
    expect(rows).toMatchObject([
      {
        id: 'pre-phase2-anchored',
        status: 'anchored',
        txHash: 'A'.repeat(64),
        ledgerIndex: 9007199254740993n,
        leafIndex: 0,
        merkleBatch: { id: 'pre-phase2-merkle', leafCount: 1 },
        xrplAttempts: [],
      },
      {
        id: 'pre-phase2-pending',
        status: 'pending',
        txHash: null,
        ledgerIndex: null,
        merkleBatch: null,
        xrplAttempts: [],
      },
    ]);
  });

  it('rejects a missing audit foreign key and restricts deletion of a linked audit', async () => {
    const row = await audit();
    const attempt = prepare(row.hash);
    const persisted = await persistPreparedAnchor(db, row.id, attempt);
    // PostgreSQL 18 can return the more specific restrict-violation SQLSTATE.
    await expect(
      db.$executeRaw`DELETE FROM audit_trails WHERE id = ${row.id}`,
    ).rejects.toMatchObject({
      code: 'P2010',
      meta: {
        code: expect.stringMatching(/^(23001|23503)$/),
        message: expect.stringContaining('xrpl_anchor_attempts_auditTrailId_fkey'),
      },
    });
    expect(await db.auditTrail.findUnique({ where: { id: row.id } })).toEqual(row);
    await expect(
      db.xrplAnchorAttempt.create({
        data: {
          auditTrailId: 'absent-' + randomUUID(),
          txHash: sha256(randomUUID()).toUpperCase(),
          txBlob: persisted.txBlob,
          account: 'rOther' + randomUUID(),
          sequence: persisted.sequence,
          searchFromLedger: persisted.searchFromLedger,
          lastLedgerSequence: persisted.lastLedgerSequence,
        },
      }),
    ).rejects.toMatchObject({ code: 'P2003' });
  });

  it('enforces transaction hash uniqueness across wallets and audits', async () => {
    const first = await audit();
    const second = await audit();
    const attempt = prepare(first.hash);
    await persistPreparedAnchor(db, first.id, attempt);
    await expect(
      persistPreparedAnchor(db, second.id, { ...prepare(second.hash), txHash: attempt.txHash }),
    ).rejects.toMatchObject({ code: 'P2002' });
  });

  it.each(['audit', 'wallet'])('allows only one concurrent reservation per %s', async (kind) => {
    const first = await audit();
    const second = kind === 'audit' ? first : await audit();
    const one = prepare(first.hash);
    const two = prepare(second.hash, kind === 'wallet' ? one.account : undefined);
    const results = await Promise.allSettled([
      persistPreparedAnchor(db, first.id, one),
      persistPreparedAnchor(db, second.id, two),
    ]);

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({
      reason: { code: 'P2002' },
    });
    expect(
      await db.xrplAnchorAttempt.count({ where: { txHash: { in: [one.txHash, two.txHash] } } }),
    ).toBe(1);
  });

  it('restores exact signed fields and leaves the public audit pending after submission', async () => {
    const row = await audit();
    const wallet = Wallet.generate();
    const prepared = prepare(row.hash, wallet.classicAddress);
    const signed = wallet.sign({
      TransactionType: 'AccountSet',
      Account: wallet.classicAddress,
      Fee: '12',
      Sequence: prepared.sequence,
      LastLedgerSequence: prepared.lastLedgerSequence,
      Memos: [
        {
          Memo: {
            MemoType: Buffer.from('planttrust/audit-hash').toString('hex').toUpperCase(),
            MemoData: Buffer.from(row.hash).toString('hex').toUpperCase(),
          },
        },
      ],
    });
    const attempt = { ...prepared, txHash: signed.hash, txBlob: signed.tx_blob };
    await persistPreparedAnchor(db, row.id, attempt);
    expect(
      restorePreparedAnchor(
        await db.xrplAnchorAttempt.findUniqueOrThrow({
          where: { txHash: attempt.txHash },
          include: { auditTrail: { select: { hash: true } } },
        }),
      ),
    ).toEqual(attempt);
    await recordAnchorSubmission(db, attempt.txHash, 'submitted', checkAgainAt, checkedAt);
    expect(await db.auditTrail.findUnique({ where: { id: row.id } })).toEqual(row);
    expect(
      await db.xrplAnchorAttempt.findUniqueOrThrow({ where: { txHash: attempt.txHash } }),
    ).toMatchObject({
      state: 'submitted',
      nextActionAt: checkAgainAt,
      lastSubmissionAt: checkedAt,
    });
  });

  it('anchors with validated metadata and releases only the wallet reservation', async () => {
    const row = await audit();
    const attempt = prepare(row.hash);
    await persistPreparedAnchor(db, row.id, attempt);
    await expect(recordAnchorOutcome(db, success(attempt), checkAgainAt, checkedAt)).resolves.toBe(
      true,
    );
    expect(await db.auditTrail.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({
      status: 'anchored',
      txHash: attempt.txHash,
      ledgerIndex: BigInt(attempt.lastLedgerSequence),
      anchoredAt: new Date(closeTime),
    });
    const persisted = await db.xrplAnchorAttempt.findUniqueOrThrow({
      where: { txHash: attempt.txHash },
    });
    expect(persisted).toMatchObject({ state: 'validated_success', resolvedAt: checkedAt });

    const other = await audit();
    await expect(
      persistPreparedAnchor(db, other.id, prepare(other.hash, attempt.account)),
    ).resolves.toMatchObject({ state: 'prepared' });
    await expect(persistPreparedAnchor(db, row.id, prepare(row.hash))).rejects.toThrow(
      /pending audit/,
    );
  });

  it('rolls back attempt resolution if the audit update fails', async () => {
    const row = await audit();
    const attempt = prepare(row.hash);
    const persisted = await persistPreparedAnchor(db, row.id, attempt);
    const anchored = await db.auditTrail.update({
      where: { id: row.id },
      data: { status: 'anchored', txHash: 'F'.repeat(64) },
    });

    await expect(
      recordAnchorOutcome(db, success(attempt), checkAgainAt, checkedAt),
    ).rejects.toMatchObject({ code: 'P2025' });
    expect(
      await db.xrplAnchorAttempt.findUniqueOrThrow({ where: { txHash: attempt.txHash } }),
    ).toEqual(persisted);
    expect(await db.auditTrail.findUniqueOrThrow({ where: { id: row.id } })).toEqual(anchored);
  });

  it('releases both reservations after validated failure while retaining attempt history', async () => {
    const row = await audit();
    const attempt = prepare(row.hash);
    await persistPreparedAnchor(db, row.id, attempt);
    await expect(
      recordAnchorOutcome(
        db,
        {
          status: 'validated-failure',
          txHash: attempt.txHash,
          ledgerIndex: attempt.lastLedgerSequence,
          result: 'tecNO_PERMISSION',
        },
        checkAgainAt,
        checkedAt,
      ),
    ).resolves.toBe(true);
    expect(await db.auditTrail.findUniqueOrThrow({ where: { id: row.id } })).toEqual(row);
    await expect(
      persistPreparedAnchor(db, row.id, prepare(row.hash, attempt.account)),
    ).resolves.toMatchObject({ state: 'prepared' });
    expect(
      await db.xrplAnchorAttempt.findUniqueOrThrow({ where: { txHash: attempt.txHash } }),
    ).toMatchObject({
      state: 'validated_failure',
      lastError: 'validated_failure',
      nextActionAt: null,
    });
  });

  it('keeps both reservations after an unknown result and rejects unverified expiry', async () => {
    const row = await audit();
    const other = await audit();
    const attempt = prepare(row.hash);
    await persistPreparedAnchor(db, row.id, attempt);
    await expect(
      recordAnchorOutcome(
        db,
        { status: 'unknown', txHash: attempt.txHash, reason: 'raw RPC message' },
        checkAgainAt,
        checkedAt,
      ),
    ).resolves.toBe(true);
    await expect(
      recordAnchorOutcome(
        db,
        {
          status: 'expired-not-applied',
          txHash: attempt.txHash,
          lastLedgerSequence: attempt.lastLedgerSequence,
        },
        checkAgainAt,
        checkedAt,
      ),
    ).rejects.toThrow(/verified ledger history/i);
    await expect(persistPreparedAnchor(db, row.id, prepare(row.hash))).rejects.toMatchObject({
      code: 'P2002',
    });
    await expect(
      persistPreparedAnchor(db, other.id, prepare(other.hash, attempt.account)),
    ).rejects.toMatchObject({ code: 'P2002' });
    expect(
      await db.xrplAnchorAttempt.findUniqueOrThrow({ where: { txHash: attempt.txHash } }),
    ).toMatchObject({
      state: 'unknown',
      lastError: 'lookup_uncertain',
      nextActionAt: checkAgainAt,
      resolvedAt: null,
    });
  });
});
