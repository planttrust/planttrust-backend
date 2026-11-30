-- CreateEnum
CREATE TYPE "AnchorStatus" AS ENUM ('pending', 'anchored');

-- CreateEnum
CREATE TYPE "AnchorEventType" AS ENUM ('GENESIS', 'PROJECT_REGISTERED', 'DOCUMENT_UPLOADED', 'KYC_DECISION', 'INVESTMENT_CREATED', 'ESCROW_STATE_CHANGED', 'OWNERSHIP_TRANSFER', 'PROGRESS_REPORT', 'CERTIFICATE', 'SCAM_FLAG');

-- CreateTable
CREATE TABLE "audit_trails" (
    "id" TEXT NOT NULL,
    "type" "AnchorEventType" NOT NULL,
    "refId" TEXT NOT NULL,
    "hash" TEXT NOT NULL,
    "status" "AnchorStatus" NOT NULL DEFAULT 'pending',
    "txHash" TEXT,
    "ledgerIndex" BIGINT,
    "anchoredAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "merkleBatchId" TEXT,
    "leafIndex" INTEGER,

    CONSTRAINT "audit_trails_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "merkle_batches" (
    "id" TEXT NOT NULL,
    "merkleRoot" TEXT NOT NULL,
    "leafCount" INTEGER NOT NULL,
    "status" "AnchorStatus" NOT NULL DEFAULT 'pending',
    "txHash" TEXT,
    "ledgerIndex" BIGINT,
    "anchoredAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "merkle_batches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "trust_indexes" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "score" DECIMAL(5,2) NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "trust_indexes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "trust_index_components" (
    "id" TEXT NOT NULL,
    "trustIndexId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "score" DECIMAL(5,2) NOT NULL,
    "weight" DECIMAL(5,4) NOT NULL,

    CONSTRAINT "trust_index_components_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "audit_trails_hash_key" ON "audit_trails"("hash");

-- CreateIndex
CREATE INDEX "audit_trails_refId_idx" ON "audit_trails"("refId");

-- CreateIndex
CREATE INDEX "audit_trails_status_idx" ON "audit_trails"("status");

-- CreateIndex
CREATE UNIQUE INDEX "audit_trails_merkleBatchId_leafIndex_key" ON "audit_trails"("merkleBatchId", "leafIndex");

-- CreateIndex
CREATE INDEX "merkle_batches_status_idx" ON "merkle_batches"("status");

-- CreateIndex
CREATE UNIQUE INDEX "trust_indexes_companyId_key" ON "trust_indexes"("companyId");

-- CreateIndex
CREATE UNIQUE INDEX "trust_index_components_trustIndexId_name_key" ON "trust_index_components"("trustIndexId", "name");

-- AddForeignKey
ALTER TABLE "audit_trails" ADD CONSTRAINT "audit_trails_merkleBatchId_fkey" FOREIGN KEY ("merkleBatchId") REFERENCES "merkle_batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trust_index_components" ADD CONSTRAINT "trust_index_components_trustIndexId_fkey" FOREIGN KEY ("trustIndexId") REFERENCES "trust_indexes"("id") ON DELETE CASCADE ON UPDATE CASCADE;
