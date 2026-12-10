import type { Prisma } from '@prisma/client';
import { afterAll, describe, expect, it } from 'vitest';
import { prisma } from '../../shared/prisma';
import { seedM5 } from './m5.seed';

const genesis = { type: 'GENESIS', refId: 'planttrust-genesis' } as const;
const genesisHash = '5e3e93f82723ce798af13bd437ddaddd2558888dcaf80d4d8336cddeb096fd68';

// Roll back every fixture change, even if the test database already has a genesis row.
async function withGenesisFixture(run: (tx: Prisma.TransactionClient) => Promise<void>) {
  const rollback = new Error('Roll back genesis fixture');

  try {
    await prisma.$transaction(async (tx) => {
      await tx.auditTrail.deleteMany({ where: { ...genesis, hash: genesisHash } });
      await run(tx);
      throw rollback;
    });
  } catch (error) {
    if (error !== rollback) throw error;
  }
}

describe('seedM5', () => {
  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('inserts the expected canonical hash as an unanchored genesis record', async () => {
    await withGenesisFixture(async (tx) => {
      await seedM5(tx);

      const row = await tx.auditTrail.findUniqueOrThrow({ where: { hash: genesisHash } });
      expect(row).toMatchObject({
        ...genesis,
        hash: genesisHash,
        status: 'pending',
        txHash: null,
        ledgerIndex: null,
        anchoredAt: null,
        merkleBatchId: null,
        leafIndex: null,
      });
    });
  });

  it('preserves the same row when run repeatedly', async () => {
    await withGenesisFixture(async (tx) => {
      await seedM5(tx);
      const first = await tx.auditTrail.findUniqueOrThrow({ where: { hash: genesisHash } });

      await seedM5(tx);

      expect(await tx.auditTrail.findMany({ where: genesis })).toEqual([first]);
    });
  });

  it('preserves existing anchoring metadata on rerun', async () => {
    await withGenesisFixture(async (tx) => {
      await seedM5(tx);
      const anchored = await tx.auditTrail.update({
        where: { hash: genesisHash },
        data: {
          status: 'anchored',
          txHash: 'A'.repeat(64),
          ledgerIndex: 12345n,
          anchoredAt: new Date('2026-11-30T04:30:00.000Z'),
        },
      });

      await seedM5(tx);

      expect(await tx.auditTrail.findMany({ where: genesis })).toEqual([anchored]);
    });
  });
});
