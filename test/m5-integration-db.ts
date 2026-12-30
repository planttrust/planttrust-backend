import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { PrismaClient } from '@prisma/client';

const prismaCli = resolve('node_modules/prisma/build/index.js');
const migrations = resolve('prisma/migrations');

export async function createM5TestSchema(sprint1Fixture = '') {
  const url = URL.parse(process.env.DATABASE_URL ?? '');
  if (url?.protocol !== 'postgresql:' || url.pathname !== '/planttrust_test' || url.search) {
    throw new Error('M5 integration tests require the dedicated planttrust_test database');
  }

  const schema = 'm5_test_' + randomUUID().replaceAll('-', '');
  const admin = new PrismaClient({ datasourceUrl: url.href });
  const clients: PrismaClient[] = [];
  let created = false;

  async function close() {
    try {
      await Promise.allSettled(clients.map((client) => client.$disconnect()));
      if (created) await admin.$executeRawUnsafe(`DROP SCHEMA "${schema}" CASCADE`);
    } finally {
      await admin.$disconnect();
    }
  }

  try {
    const [identity] = await admin.$queryRaw<
      { database: string }[]
    >`SELECT current_database() AS database`;
    if (identity?.database !== 'planttrust_test') throw new Error('Unexpected M5 test database');

    await admin.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
    created = true;

    const [sprint1, sprint2] = await Promise.all(
      ['20261130100508_m5_audit', '20261222090151_m5_xrpl_anchor_attempts'].map((migration) =>
        readFile(resolve(migrations, migration, 'migration.sql'), 'utf8'),
      ),
    );
    // Use the actual migrations on a private search path. The fixture is inserted before
    // Sprint 2 so the preservation test still exercises the upgrade from Sprint 1.
    await new Promise<void>((resolve, reject) => {
      const child = execFile(
        process.execPath,
        [prismaCli, 'db', 'execute', '--stdin', '--schema', 'prisma/schema'],
        { env: { ...process.env, DATABASE_URL: url.href }, timeout: 15_000 },
        (error, _stdout, stderr) => {
          if (error) reject(new Error('Could not migrate the isolated M5 test schema: ' + stderr));
          else resolve();
        },
      );
      child.stdin!.on('error', reject);
      child.stdin!.end(
        `BEGIN; SET LOCAL search_path TO "${schema}";\n${sprint1}\n${sprint1Fixture}\n${sprint2}\nCOMMIT;`,
      );
    });
  } catch (error) {
    await close();
    throw error;
  }

  return {
    async connect() {
      const clientUrl = new URL(url.href);
      clientUrl.searchParams.set('schema', schema);
      clientUrl.searchParams.set('application_name', schema);
      const db = new PrismaClient({ datasourceUrl: clientUrl.href });
      clients.push(db);
      const [identity] = await db.$queryRaw<
        { database: string; schema: string; application: string }[]
      >`SELECT current_database() AS database, current_schema() AS schema,
               current_setting('application_name') AS application`;
      if (
        identity?.database !== 'planttrust_test' ||
        identity.schema !== schema ||
        identity.application !== schema
      )
        throw new Error('Unexpected M5 test connection identity');
      return db;
    },
    applicationName: schema,
    close,
  };
}
