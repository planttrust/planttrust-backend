-- CreateEnum
CREATE TYPE "EscrowState" AS ENUM ('PENDING', 'COMMITTED', 'LOCKED', 'RELEASED', 'CANCELLED');

-- CreateTable
CREATE TABLE "investments" (
    "id" TEXT NOT NULL,
    "investorId" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "amount" DECIMAL(18,2) NOT NULL,
    "trustIndexSnapshot" DOUBLE PRECISION,
    "riskRankScore" DOUBLE PRECISION,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "investments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "escrow_ledger" (
    "id" TEXT NOT NULL,
    "investmentId" TEXT NOT NULL,
    "state" "EscrowState" NOT NULL DEFAULT 'PENDING',
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "escrow_ledger_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "escrow_state_transitions" (
    "id" TEXT NOT NULL,
    "escrowId" TEXT NOT NULL,
    "fromState" "EscrowState",
    "toState" "EscrowState" NOT NULL,
    "actorId" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "reportId" TEXT,
    "previousHash" TEXT NOT NULL,
    "transitionHash" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "escrow_state_transitions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "p2p_transfers" (
    "id" TEXT NOT NULL,
    "investmentId" TEXT NOT NULL,
    "fromInvestorId" TEXT NOT NULL,
    "toInvestorId" TEXT NOT NULL,
    "amount" DECIMAL(18,2) NOT NULL,
    "status" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "p2p_transfers_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "investments_investorId_idx" ON "investments"("investorId");

-- CreateIndex
CREATE INDEX "investments_projectId_idx" ON "investments"("projectId");

-- CreateIndex
CREATE UNIQUE INDEX "escrow_ledger_investmentId_key" ON "escrow_ledger"("investmentId");

-- CreateIndex
CREATE UNIQUE INDEX "escrow_state_transitions_transitionHash_key" ON "escrow_state_transitions"("transitionHash");

-- CreateIndex
CREATE INDEX "escrow_state_transitions_escrowId_createdAt_idx" ON "escrow_state_transitions"("escrowId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "escrow_state_transitions_escrowId_reportId_key" ON "escrow_state_transitions"("escrowId", "reportId");

-- CreateIndex
CREATE INDEX "p2p_transfers_investmentId_idx" ON "p2p_transfers"("investmentId");

-- CreateIndex
CREATE INDEX "p2p_transfers_fromInvestorId_idx" ON "p2p_transfers"("fromInvestorId");

-- CreateIndex
CREATE INDEX "p2p_transfers_toInvestorId_idx" ON "p2p_transfers"("toInvestorId");

-- AddForeignKey
ALTER TABLE "escrow_ledger" ADD CONSTRAINT "escrow_ledger_investmentId_fkey" FOREIGN KEY ("investmentId") REFERENCES "investments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "escrow_state_transitions" ADD CONSTRAINT "escrow_state_transitions_escrowId_fkey" FOREIGN KEY ("escrowId") REFERENCES "escrow_ledger"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- M2: Make escrow transition history append-only.
CREATE OR REPLACE FUNCTION prevent_escrow_transition_modification()
RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION
        'Escrow state transitions are append-only. UPDATE and DELETE are not allowed.';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER escrow_state_transitions_append_only
BEFORE UPDATE OR DELETE
ON "escrow_state_transitions"
FOR EACH ROW
EXECUTE FUNCTION prevent_escrow_transition_modification();
