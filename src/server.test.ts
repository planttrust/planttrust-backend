import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({
  env: {
    PORT: 4000,
    NODE_ENV: 'development',
    CORS_ORIGIN: 'http://localhost:3000',
    TRUST_PROXY: 0,
    XRPL_WORKER_ENABLED: true,
    XRPL_WALLET_SEED: 's-fixture' as string | undefined,
  },
  process: { on: vi.fn(), exit: vi.fn(), exitCode: undefined as number | undefined },
  listen: vi.fn(),
  worker: vi.fn(),
  start: vi.fn(),
  stop: vi.fn(),
  fromSeed: vi.fn(),
  disconnect: vi.fn(),
}));

vi.mock('node:process', () => ({ default: mock.process }));
vi.mock('./app', () => ({ createApp: () => ({ listen: mock.listen }) }));
vi.mock('./config/env', () => ({ env: mock.env }));
vi.mock('./shared/prisma', () => ({ prisma: { $disconnect: mock.disconnect } }));
vi.mock('./modules/m5-audit/m5.xrpl-worker', () => ({ createAnchorWorker: mock.worker }));
vi.mock('xrpl', () => ({ Wallet: { fromSeed: mock.fromSeed } }));

const server = Object.assign(new EventEmitter(), { close: vi.fn() });

function signal(name: 'SIGINT' | 'SIGTERM') {
  const listener = mock.process.on.mock.calls.find(([event]) => event === name)?.[1];
  expect(listener).toBeTypeOf('function');
  listener();
}

function pendingWork() {
  let finish!: () => void;
  const promise = new Promise<void>((resolve) => {
    finish = resolve;
  });
  return { promise, finish };
}

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  server.removeAllListeners();
  mock.env.NODE_ENV = 'development';
  mock.env.XRPL_WORKER_ENABLED = true;
  mock.env.XRPL_WALLET_SEED = 's-fixture';
  mock.process.exitCode = undefined;
  mock.listen.mockReturnValue(server);
  mock.worker.mockReturnValue({ start: mock.start, stop: mock.stop });
  mock.stop.mockResolvedValue(undefined);
  mock.disconnect.mockResolvedValue(undefined);
  server.close.mockImplementation((callback: (error?: Error) => void) => callback());
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('backend XRPL worker lifecycle', () => {
  it('starts the configured worker once, after HTTP is listening', async () => {
    await import('./server.js');
    expect(mock.listen).toHaveBeenCalledExactlyOnceWith(4000);
    expect(mock.worker).not.toHaveBeenCalled();
    server.emit('listening');
    server.emit('listening');
    expect(mock.fromSeed).toHaveBeenCalledExactlyOnceWith('s-fixture');
    expect(mock.worker).toHaveBeenCalledTimes(1);
    expect(mock.start).toHaveBeenCalledTimes(1);
    const warning = {
      event: 'xrpl_anchor_unresolved',
      attemptId: 'attempt-1',
      state: 'unknown',
      ageMs: 300000,
      lastError: 'lookup_uncertain',
      reconciliationSource: 'fallback',
      nextActionAt: '2026-01-01T00:05:10.000Z',
      retryInMs: 10000,
    };
    mock.worker.mock.calls[0][1].onWarning(warning);
    expect(console.warn).toHaveBeenCalledExactlyOnceWith(JSON.stringify(warning));
    for (const category of ['database_unavailable', 'prepare_unavailable']) {
      const failure = { event: 'xrpl_anchor_worker_unavailable', category, retryInMs: 5_000 };
      mock.worker.mock.calls[0][1].onWarning(failure);
      expect(console.warn).toHaveBeenLastCalledWith(JSON.stringify(failure));
    }
  });

  it.each([
    { enabled: false, seed: 's-fixture', environment: 'development' },
    { enabled: true, seed: undefined, environment: 'development' },
    { enabled: true, seed: 's-fixture', environment: 'test' },
  ])('serves HTTP without an eligible XRPL worker (%j)', async ({ enabled, seed, environment }) => {
    mock.env.XRPL_WORKER_ENABLED = enabled;
    mock.env.XRPL_WALLET_SEED = seed;
    mock.env.NODE_ENV = environment;
    await import('./server.js');
    server.emit('listening');
    expect(mock.listen).toHaveBeenCalledTimes(1);
    expect(mock.fromSeed).not.toHaveBeenCalled();
    expect(mock.worker).not.toHaveBeenCalled();
    expect(mock.start).not.toHaveBeenCalled();
  });

  it('keeps HTTP running with an invalid wallet seed and logs only a sanitized warning', async () => {
    mock.fromSeed.mockImplementation(() => {
      throw new Error('s-fixture');
    });
    await import('./server.js');
    server.emit('listening');
    expect(console.warn).toHaveBeenCalledExactlyOnceWith(
      'PlantTrust XRPL worker is enabled but the wallet seed is invalid',
    );
    expect(mock.worker).not.toHaveBeenCalled();
    expect(server.close).not.toHaveBeenCalled();
  });

  it('constructs app.ts independently even with XRPL enabled', async () => {
    const { createApp } = await vi.importActual<typeof import('./app')>('./app.js');
    expect(createApp({ rateLimit: false })).toBeTypeOf('function');
    expect(mock.process.on).not.toHaveBeenCalled();
    expect(mock.worker).not.toHaveBeenCalled();
    expect(mock.fromSeed).not.toHaveBeenCalled();
  });

  it('stops new worker work, drains HTTP and XRPL, then disconnects Prisma once', async () => {
    const activeCycle = pendingWork();
    const closeXrpl = vi.fn();
    let finishHttp!: () => void;
    server.close.mockImplementationOnce((callback: () => void) => {
      finishHttp = callback;
    });
    mock.stop.mockImplementationOnce(async () => {
      await activeCycle.promise;
      closeXrpl();
    });
    await import('./server.js');
    server.emit('listening');
    signal('SIGTERM');
    signal('SIGINT');

    await vi.waitFor(() => expect(server.close).toHaveBeenCalledTimes(1));
    expect(mock.stop).toHaveBeenCalledTimes(1);
    expect(mock.stop.mock.invocationCallOrder[0]).toBeLessThan(
      server.close.mock.invocationCallOrder[0],
    );
    activeCycle.finish();
    await vi.waitFor(() => expect(closeXrpl).toHaveBeenCalledTimes(1));
    expect(mock.disconnect).not.toHaveBeenCalled();

    finishHttp();
    await vi.waitFor(() => expect(mock.disconnect).toHaveBeenCalledTimes(1));
    expect(closeXrpl.mock.invocationCallOrder[0]).toBeLessThan(
      mock.disconnect.mock.invocationCallOrder[0],
    );
    signal('SIGTERM');
    await Promise.resolve();
    expect(mock.disconnect).toHaveBeenCalledTimes(1);
    expect(mock.process.exit).not.toHaveBeenCalled();
    expect(mock.process.exitCode).toBeUndefined();
  });

  it('does not start the worker if shutdown begins before HTTP is listening', async () => {
    server.close.mockImplementationOnce((callback: (error?: Error) => void) => {
      callback(Object.assign(new Error('already closed'), { code: 'ERR_SERVER_NOT_RUNNING' }));
    });
    await import('./server.js');
    signal('SIGTERM');
    server.emit('listening');
    await vi.waitFor(() => expect(mock.disconnect).toHaveBeenCalledTimes(1));
    expect(mock.worker).not.toHaveBeenCalled();
    expect(mock.process.exitCode).toBeUndefined();
  });

  it.each([
    {
      code: 'EADDRINUSE',
      safeCode: 'EADDRINUSE',
      message: 'The listening address is already in use',
    },
    { code: undefined, safeCode: 'UNKNOWN', message: 'An unexpected HTTP server error occurred' },
    {
      code: 'private/socket/path',
      safeCode: 'UNKNOWN',
      message: 'An unexpected HTTP server error occurred',
    },
  ])('logs safe HTTP startup diagnostics and cleans up ($safeCode)', async (fixture) => {
    await import('./server.js');
    server.emit(
      'error',
      Object.assign(new Error('listen failed: /private/socket/path or credential'), {
        code: fixture.code,
      }),
    );
    expect(console.error).toHaveBeenCalledExactlyOnceWith('PlantTrust HTTP server error', {
      code: fixture.safeCode,
      message: fixture.message,
    });
    await vi.waitFor(() => expect(mock.disconnect).toHaveBeenCalledTimes(1));
    expect(mock.worker).not.toHaveBeenCalled();
    expect(mock.process.exitCode).toBe(1);
  });

  it('releases Prisma after worker cleanup rejects and sets a failure status', async () => {
    mock.stop.mockRejectedValueOnce(new Error('internal connection details'));
    await import('./server.js');
    server.emit('listening');
    signal('SIGTERM');
    await vi.waitFor(() => expect(mock.process.exitCode).toBe(1));
    expect(mock.disconnect).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledExactlyOnceWith('PlantTrust XRPL worker shutdown failed');
  });

  it('enforces one shutdown deadline across repeated signals without releasing Prisma early', async () => {
    vi.useFakeTimers();
    const activeCycle = pendingWork();
    mock.stop.mockReturnValueOnce(activeCycle.promise);
    await import('./server.js');
    server.emit('listening');

    signal('SIGTERM');
    await vi.advanceTimersByTimeAsync(20_000);
    signal('SIGINT');
    await vi.advanceTimersByTimeAsync(24_999);
    expect(mock.process.exit).not.toHaveBeenCalled();
    expect(mock.disconnect).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(mock.process.exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(mock.process.exitCode).toBe(1);
    expect(mock.stop).toHaveBeenCalledTimes(1);
    expect(mock.disconnect).not.toHaveBeenCalled();
    activeCycle.finish();
    await vi.advanceTimersByTimeAsync(0);
  });
});
