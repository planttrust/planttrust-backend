-- CreateEnum
CREATE TYPE "XrplAnchorAttemptState" AS ENUM ('prepared', 'submitted', 'unknown', 'validated_success', 'validated_failure', 'expired_not_applied');

-- CreateEnum
CREATE TYPE "XrplAnchorAttemptError" AS ENUM ('submission_uncertain', 'lookup_uncertain', 'validated_failure');

-- CreateTable
CREATE TABLE "xrpl_anchor_attempts" (
    "id" TEXT NOT NULL,
    "auditTrailId" TEXT NOT NULL,
    "txHash" TEXT NOT NULL,
    "txBlob" TEXT NOT NULL,
    "account" TEXT NOT NULL,
    "sequence" BIGINT NOT NULL,
    "searchFromLedger" BIGINT NOT NULL,
    "lastLedgerSequence" BIGINT NOT NULL,
    "state" "XrplAnchorAttemptState" NOT NULL DEFAULT 'prepared',
    "nextActionAt" TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP,
    "lastSubmissionAt" TIMESTAMP(3),
    "lastCheckedAt" TIMESTAMP(3),
    "resolvedAt" TIMESTAMP(3),
    "validatedLedger" BIGINT,
    "lastError" "XrplAnchorAttemptError",
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "xrpl_anchor_attempts_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "xrpl_anchor_attempts_payload_check" CHECK (
        "txHash" ~ '^[0-9A-F]{64}$'
        AND "txBlob" ~ '^([0-9A-Fa-f]{2})+$'
        AND "account" <> ''
        AND "sequence" BETWEEN 1 AND 4294967295
        AND "searchFromLedger" >= 1
        AND "lastLedgerSequence" > "searchFromLedger"
        AND "lastLedgerSequence" <= 4294967295
    ),
    CONSTRAINT "xrpl_anchor_attempts_resolution_check" CHECK (
        (
            "state" IN ('prepared', 'submitted', 'unknown')
            AND "nextActionAt" IS NOT NULL AND "resolvedAt" IS NULL
        ) OR (
            "state" IN ('validated_success', 'validated_failure', 'expired_not_applied')
            AND "nextActionAt" IS NULL AND "resolvedAt" IS NOT NULL
        )
    ),
    CONSTRAINT "xrpl_anchor_attempts_validated_ledger_check" CHECK (
        (
            "state" IN ('validated_success', 'validated_failure')
            AND "validatedLedger" IS NOT NULL
            AND "validatedLedger" BETWEEN "searchFromLedger" AND "lastLedgerSequence"
        ) OR (
            "state" NOT IN ('validated_success', 'validated_failure')
            AND "validatedLedger" IS NULL
        )
    )
);

-- CreateIndex
CREATE UNIQUE INDEX "xrpl_anchor_attempts_txHash_key" ON "xrpl_anchor_attempts"("txHash");
CREATE INDEX "xrpl_anchor_attempts_auditTrailId_createdAt_idx" ON "xrpl_anchor_attempts"("auditTrailId", "createdAt");
CREATE INDEX "xrpl_anchor_attempts_state_nextActionAt_id_idx" ON "xrpl_anchor_attempts"("state", "nextActionAt", "id");

-- Retain the winning audit reservation after success. Only a verified failure or expiry frees it.
CREATE UNIQUE INDEX "xrpl_anchor_attempts_audit_reservation_key"
    ON "xrpl_anchor_attempts"("auditTrailId")
    WHERE "state" IN ('prepared', 'submitted', 'unknown', 'validated_success');

-- Serialize outstanding sequences across all audit events using the same Testnet wallet.
CREATE UNIQUE INDEX "xrpl_anchor_attempts_account_reservation_key"
    ON "xrpl_anchor_attempts"("account")
    WHERE "state" IN ('prepared', 'submitted', 'unknown');

-- Support stable, oldest-first scans of pending audit records.
CREATE INDEX "audit_trails_pending_createdAt_id_idx"
    ON "audit_trails"("createdAt", "id") WHERE "status" = 'pending';

-- AddForeignKey
ALTER TABLE "xrpl_anchor_attempts" ADD CONSTRAINT "xrpl_anchor_attempts_auditTrailId_fkey" FOREIGN KEY ("auditTrailId") REFERENCES "audit_trails"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
