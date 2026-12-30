import type { Prisma, PrismaClient } from '@prisma/client';
import { env } from '../../config/env';
import {
  closeXrplConnection,
  xrplClient,
  type AnchorOutcome,
  type ReconciliationSource,
  type XrplClient,
} from '../../shared/xrpl';
import {
  persistPreparedAnchorInTransaction,
  recordAnchorOutcomeInTransaction,
  recordAnchorSubmission,
  restorePreparedAnchor,
  unresolvedStates,
} from './m5.xrpl-attempts';

const POLL_MS = 2_000;
const RETRY_MIN_MS = 5_000;
const RETRY_MAX_MS = 120_000;
const TERMINAL_RETRY_MS = 30_000;
const UNRESOLVED_WARNING_AGE_MS = 300_000;
const UNRESOLVED_WARNING_INTERVAL_MS = 300_000;
const FAILURE_WARNING_INTERVAL_MS = 300_000;
const anchorsHoldingAudit = [...unresolvedStates, 'validated_success'] as const;

type WorkerXrpl = Pick<XrplClient, 'prepareAnchorTx' | 'submitPrepared' | 'resolveOutcome'>;

export type AnchorCycleResult =
  | 'disabled'
  | 'busy'
  | 'idle'
  | 'prepared'
  | 'deferred'
  | 'resolved'
  | 'prepare_unavailable'
  | 'database_unavailable';

type UnresolvedAttempt = {
  attemptId: string;
  state: 'submitted' | 'unknown';
  createdAt: Date;
  lastError: 'submission_uncertain' | 'lookup_uncertain' | null;
  reconciliationSource: ReconciliationSource;
  nextActionAt: Date;
};

export interface UnresolvedAnchorWarning {
  event: 'xrpl_anchor_unresolved';
  attemptId: string;
  state: UnresolvedAttempt['state'];
  ageMs: number;
  lastError: UnresolvedAttempt['lastError'];
  reconciliationSource: ReconciliationSource;
  nextActionAt: string;
  retryInMs: number;
}

type WorkerFailure = Extract<AnchorCycleResult, 'database_unavailable' | 'prepare_unavailable'>;

type AnchorWorkerWarning =
  | UnresolvedAnchorWarning
  | { event: 'xrpl_anchor_worker_unavailable'; category: WorkerFailure; retryInMs: number };

interface CycleOptions {
  db: Pick<PrismaClient, '$transaction'>;
  xrpl: WorkerXrpl;
  configured: boolean;
  now?: () => Date;
  onUnresolved?: (attempt: UnresolvedAttempt) => void;
}

function retryDelay(previousDelay: number): number {
  return Math.min(RETRY_MAX_MS, Math.max(RETRY_MIN_MS, previousDelay * 2));
}

function nextCheck(
  attempt: { nextActionAt: Date | null; lastCheckedAt: Date | null; lastSubmissionAt: Date | null },
  now: Date,
): Date {
  const lastAction = Math.max(
    attempt.lastCheckedAt?.getTime() ?? 0,
    attempt.lastSubmissionAt?.getTime() ?? 0,
  );
  const previousDelay = lastAction ? (attempt.nextActionAt?.getTime() ?? 0) - lastAction : 0;
  return new Date(now.getTime() + retryDelay(previousDelay));
}

async function processOwnedCycle(
  tx: Prisma.TransactionClient,
  xrpl: WorkerXrpl,
  now: () => Date,
  observe: (attempt: UnresolvedAttempt) => void,
): Promise<AnchorCycleResult> {
  const [lock] = await tx.$queryRaw<{ held: boolean }[]>`
    SELECT pg_try_advisory_xact_lock(1295337552, 1) AS held
  `;
  if (!lock?.held) return 'busy';

  const attempt = await tx.xrplAnchorAttempt.findFirst({
    where: { state: { in: [...unresolvedStates] } },
    orderBy: [{ nextActionAt: 'asc' }, { id: 'asc' }],
    include: { auditTrail: { select: { hash: true } } },
  });
  if (attempt) {
    if (attempt.nextActionAt && attempt.nextActionAt > now()) return 'idle';

    const prepared = restorePreparedAnchor(attempt);
    let outcome: AnchorOutcome;
    let reconciliationSource: ReconciliationSource = 'primary';
    try {
      outcome = await xrpl.resolveOutcome(prepared, (source) => {
        reconciliationSource = source;
      });
    } catch {
      outcome = { status: 'unknown', txHash: prepared.txHash, reason: 'Lookup unavailable' };
    }
    if (outcome.txHash !== attempt.txHash) {
      outcome = { status: 'unknown', txHash: prepared.txHash, reason: 'Lookup identity mismatch' };
    }
    const checkedAt = now();
    const retryAt = nextCheck(attempt, checkedAt);
    if (outcome.status !== 'unknown') {
      await recordAnchorOutcomeInTransaction(tx, outcome, retryAt, checkedAt);
      return 'resolved';
    }

    if (attempt.state === 'prepared' || attempt.lastError === 'submission_uncertain') {
      let status: 'submitted' | 'unknown' = 'unknown';
      try {
        const result = await xrpl.submitPrepared(prepared, async () => {
          // This query must run on the transaction that acquired the lock. An expired or
          // disconnected transaction fails here instead of allowing a new send.
          await tx.$queryRaw`SELECT 1`;
        });
        if (result.txHash === attempt.txHash) status = result.status;
      } catch {
        // Includes network failures before send. A lost DB transaction also rejects the write below.
      }
      const sentAt = now();
      const nextActionAt = nextCheck(attempt, sentAt);
      const { count } = await recordAnchorSubmission(
        tx,
        attempt.txHash,
        status,
        nextActionAt,
        sentAt,
      );
      if (count === 1) {
        observe({
          attemptId: attempt.id,
          state: status,
          createdAt: attempt.createdAt,
          lastError: status === 'unknown' ? 'submission_uncertain' : null,
          reconciliationSource,
          nextActionAt,
        });
      }
      return 'deferred';
    }

    const updated = await recordAnchorOutcomeInTransaction(tx, outcome, retryAt, checkedAt);
    if (updated) {
      observe({
        attemptId: attempt.id,
        state: 'unknown',
        createdAt: attempt.createdAt,
        lastError: 'lookup_uncertain',
        reconciliationSource,
        nextActionAt: retryAt,
      });
    }
    return 'deferred';
  }

  const audit = await tx.auditTrail.findFirst({
    where: {
      status: 'pending',
      xrplAttempts: {
        none: {
          OR: [
            { state: { in: [...anchorsHoldingAudit] } },
            { resolvedAt: { gt: new Date(now().getTime() - TERMINAL_RETRY_MS) } },
          ],
        },
      },
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true, hash: true },
  });
  if (!audit) return 'idle';

  let prepared;
  try {
    prepared = await xrpl.prepareAnchorTx(audit.hash);
  } catch {
    return 'prepare_unavailable';
  }
  await persistPreparedAnchorInTransaction(tx, audit.id, prepared, now());
  // Exit and commit before a later cycle is allowed to dispatch.
  return 'prepared';
}

export async function runAnchorCycle({
  db,
  xrpl,
  configured,
  now = () => new Date(),
  onUnresolved,
}: CycleOptions): Promise<AnchorCycleResult> {
  if (!configured) return 'disabled';
  let observation: UnresolvedAttempt | undefined;
  let result: AnchorCycleResult;
  try {
    result = await db.$transaction(
      (tx) =>
        processOwnedCycle(tx, xrpl, now, (attempt) => {
          observation = attempt;
        }),
      { timeout: 35_000 },
    );
  } catch {
    return 'database_unavailable';
  }
  try {
    if (observation) onUnresolved?.(observation);
  } catch {
    // Observability cannot interfere with committed worker work.
  }
  return result;
}

export function createUnresolvedWarningReporter(
  warn: (warning: UnresolvedAnchorWarning) => void,
  now = Date.now,
) {
  let lastWarningAt = -Infinity;
  return (attempt: UnresolvedAttempt) => {
    const current = now();
    const ageMs = current - attempt.createdAt.getTime();
    if (
      ageMs < UNRESOLVED_WARNING_AGE_MS ||
      current - lastWarningAt < UNRESOLVED_WARNING_INTERVAL_MS
    ) {
      return;
    }
    lastWarningAt = current;
    warn({
      event: 'xrpl_anchor_unresolved',
      attemptId: attempt.attemptId,
      state: attempt.state,
      ageMs,
      lastError: attempt.lastError,
      reconciliationSource: attempt.reconciliationSource,
      nextActionAt: attempt.nextActionAt.toISOString(),
      retryInMs: Math.max(0, attempt.nextActionAt.getTime() - current),
    });
  };
}

export function createAnchorWorker(
  db: CycleOptions['db'],
  options: {
    xrpl?: WorkerXrpl;
    configured?: boolean;
    close?: () => Promise<void>;
    onCycle?: (result: AnchorCycleResult) => void;
    onWarning?: (warning: AnchorWorkerWarning) => void;
  } = {},
) {
  const {
    xrpl = xrplClient,
    configured = Boolean(env.XRPL_WALLET_SEED),
    onCycle,
    onWarning,
  } = options;
  const onUnresolved = onWarning && createUnresolvedWarningReporter(onWarning);
  const lastFailureWarning = new Map<WorkerFailure, number>();
  const close = options.close ?? (options.xrpl ? undefined : closeXrplConnection);
  let running = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;
  let failureDelay = 0;

  function tick() {
    if (!running) return;
    active = runAnchorCycle({ db, xrpl, configured, onUnresolved }).then((result) => {
      try {
        onCycle?.(result);
      } catch {
        // Observers cannot interrupt worker scheduling.
      }
      if (!running || result === 'disabled') {
        running = false;
        return;
      }
      const unavailable = result === 'prepare_unavailable' || result === 'database_unavailable';
      failureDelay = unavailable ? retryDelay(failureDelay) : 0;
      timer = setTimeout(tick, result === 'prepared' ? 0 : failureDelay || POLL_MS);
      if (unavailable && onWarning) {
        const now = Date.now();
        if (now - (lastFailureWarning.get(result) ?? -Infinity) >= FAILURE_WARNING_INTERVAL_MS) {
          lastFailureWarning.set(result, now);
          try {
            onWarning({
              event: 'xrpl_anchor_worker_unavailable',
              category: result,
              retryInMs: failureDelay,
            });
          } catch {
            // Observers cannot interrupt worker scheduling.
          }
        }
      }
    });
  }

  return {
    start() {
      if (running || stopping) return;
      running = true;
      failureDelay = 0;
      tick();
    },
    stop() {
      if (stopping) return stopping;
      running = false;
      clearTimeout(timer);
      stopping = (async () => {
        await active;
        await close?.();
      })().finally(() => {
        stopping = undefined;
      });
      return stopping;
    },
  };
}
