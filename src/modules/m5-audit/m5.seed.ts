import type { Prisma } from '@prisma/client';
import { hashEvent } from './m5.hashing';

const type = 'GENESIS';
const refId = 'planttrust-genesis';
const data = { version: 1 } as const;

export async function seedM5(prisma: Prisma.TransactionClient) {
  const hash = hashEvent(type, refId, data);

  await prisma.auditTrail.createMany({
    data: { type, refId, hash },
    skipDuplicates: true,
  });
}
