-- CreateEnum
CREATE TYPE "AnchorStatus" AS ENUM ('pending', 'anchored');

-- CreateEnum
CREATE TYPE "AnchorEventType" AS ENUM ('GENESIS', 'PROJECT_REGISTERED', 'DOCUMENT_UPLOADED', 'KYC_DECISION', 'INVESTMENT_CREATED', 'ESCROW_STATE_CHANGED', 'OWNERSHIP_TRANSFER', 'PROGRESS_REPORT', 'CERTIFICATE', 'SCAM_FLAG');

-- CreateTable
CREATE TABLE "audit_record" (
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

    CONSTRAINT "audit_record_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "merkle_batch" (
    "id" TEXT NOT NULL,
    "merkleRoot" TEXT NOT NULL,
    "leafCount" INTEGER NOT NULL,
    "status" "AnchorStatus" NOT NULL DEFAULT 'pending',
    "txHash" TEXT,
    "ledgerIndex" BIGINT,
    "anchoredAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "merkle_batch_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "trust_index" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "score" DECIMAL(5,2) NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "trust_index_pkey" PRIMARY KEY ("id")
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
CREATE UNIQUE INDEX "audit_record_hash_key" ON "audit_record"("hash");

-- CreateIndex
CREATE INDEX "audit_record_refId_idx" ON "audit_record"("refId");

-- CreateIndex
CREATE INDEX "audit_record_status_idx" ON "audit_record"("status");

-- CreateIndex
CREATE UNIQUE INDEX "audit_record_merkleBatchId_leafIndex_key" ON "audit_record"("merkleBatchId", "leafIndex");

-- CreateIndex
CREATE INDEX "merkle_batch_status_idx" ON "merkle_batch"("status");

-- CreateIndex
CREATE UNIQUE INDEX "trust_index_companyId_key" ON "trust_index"("companyId");

-- CreateIndex
CREATE UNIQUE INDEX "trust_index_components_trustIndexId_name_key" ON "trust_index_components"("trustIndexId", "name");

-- AddForeignKey
ALTER TABLE "audit_record" ADD CONSTRAINT "audit_record_merkleBatchId_fkey" FOREIGN KEY ("merkleBatchId") REFERENCES "merkle_batch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trust_index_components" ADD CONSTRAINT "trust_index_components_trustIndexId_fkey" FOREIGN KEY ("trustIndexId") REFERENCES "trust_index"("id") ON DELETE CASCADE ON UPDATE CASCADE;
