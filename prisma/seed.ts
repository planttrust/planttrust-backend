import { prisma } from '../src/shared/prisma';
import { seedM1 } from '../src/modules/m1-users/m1.seed';
import { seedM4 } from '../src/modules/m4-geofencing/m4.seed';
import { seedM3 } from '../src/modules/m3-mcp-ai/m3.seed';
import { seedM5 } from '../src/modules/m5-audit/m5.seed';

async function main() {
  // Each module adds its seed step here in Sprint 1, in this order
  // (later modules depend on earlier data):
  //   M1 users → M4 projects → M2 investments → M3 scam typologies → M5 genesis anchor
  await seedM1(prisma);
  await seedM4(prisma);
  await seedM3(prisma);
  await seedM5(prisma);
  console.info('Seed finished.');
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
