import process from 'node:process';
import { Wallet } from 'xrpl';
import { createApp } from './app';
import { env } from './config/env';
import { createAnchorWorker } from './modules/m5-audit/m5.xrpl-worker';
import { createServerLifecycle } from './server-lifecycle';
import { prisma } from './shared/prisma';

const server = createApp().listen(env.PORT);
const lifecycle = createServerLifecycle({
  server,
  createWorker() {
    if (!env.XRPL_WORKER_ENABLED || env.NODE_ENV === 'test') return;
    const seed = env.XRPL_WALLET_SEED;
    if (!seed) {
      console.warn('PlantTrust XRPL worker is enabled but the wallet seed is missing');
      return;
    }
    try {
      // Validate locally. The client still verifies Testnet identity before any XRPL operation.
      Wallet.fromSeed(seed);
    } catch {
      console.warn('PlantTrust XRPL worker is enabled but the wallet seed is invalid');
      return;
    }
    return createAnchorWorker(prisma, {
      onWarning: (warning) => console.warn(JSON.stringify(warning)),
    });
  },
  disconnectDatabase: () => prisma.$disconnect(),
  forceExit: () => process.exit(1),
});

function shutdown() {
  void lifecycle.shutdown().then((success) => {
    if (!success) process.exitCode = 1;
  });
}

server.once('listening', () => {
  console.info(`PlantTrust API listening on http://localhost:${env.PORT}`);
  lifecycle.startWorker();
});
server.once('error', () => {
  console.error('PlantTrust HTTP server error');
  process.exitCode = 1;
  shutdown();
});
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
