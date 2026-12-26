import type { Server } from 'node:http';

const SHUTDOWN_TIMEOUT_MS = 45_000;

interface ServerWorker {
  start(): void;
  stop(): Promise<void>;
}

function closeHttp(server: Pick<Server, 'close'>): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error?: NodeJS.ErrnoException) => {
      if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') reject(error);
      else resolve();
    });
  });
}

export function createServerLifecycle({
  server,
  createWorker,
  disconnectDatabase,
  forceExit,
}: {
  server: Pick<Server, 'close'>;
  createWorker: () => ServerWorker | undefined;
  disconnectDatabase: () => Promise<void>;
  forceExit: () => void;
}) {
  let worker: ServerWorker | undefined;
  let started = false;
  let shutdownPromise: Promise<boolean> | undefined;

  function startWorker() {
    if (started || shutdownPromise) return;
    started = true;
    try {
      worker = createWorker();
      worker?.start();
    } catch {
      console.error('PlantTrust XRPL worker could not start');
    }
  }

  async function drain(): Promise<boolean> {
    // stop() synchronously cancels worker polling, then waits for the active cycle
    // and closes XRPL. Let in-flight HTTP requests finish before releasing Prisma too.
    const stopWorker = async () => worker?.stop();
    const [workerResult, httpResult] = await Promise.allSettled([stopWorker(), closeHttp(server)]);
    if (workerResult.status === 'rejected') console.error('PlantTrust XRPL worker shutdown failed');
    if (httpResult.status === 'rejected') console.error('PlantTrust HTTP shutdown failed');

    try {
      await disconnectDatabase();
    } catch {
      console.error('PlantTrust database disconnect failed');
      return false;
    }
    return workerResult.status === 'fulfilled' && httpResult.status === 'fulfilled';
  }

  function shutdown(): Promise<boolean> {
    if (!shutdownPromise) {
      let timer: ReturnType<typeof setTimeout>;
      const deadline = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => {
          console.error('PlantTrust shutdown exceeded the 45-second deadline');
          resolve(false);
          forceExit();
        }, SHUTDOWN_TIMEOUT_MS);
      });
      shutdownPromise = Promise.race([Promise.resolve().then(drain), deadline]).finally(() => {
        clearTimeout(timer);
      });
    }
    return shutdownPromise;
  }

  return { startWorker, shutdown };
}
