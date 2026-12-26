-- CreateEnum
CREATE TYPE "CompanyDocumentType" AS ENUM ('BUSINESS_REGISTRATION', 'LAND_DEED', 'OTHER');

-- CreateEnum
CREATE TYPE "DocumentStatus" AS ENUM ('processing', 'read', 'needs_review', 'failed');

-- CreateTable
CREATE TABLE "company_documents" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "documentType" "CompanyDocumentType" NOT NULL,
    "originalName" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "storagePath" TEXT NOT NULL,
    "fileHash" TEXT NOT NULL,
    "status" "DocumentStatus" NOT NULL DEFAULT 'processing',
    "ocrText" TEXT,
    "ocrConfidence" DOUBLE PRECISION,
    "anchorId" TEXT,
    "uploadedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processedAt" TIMESTAMP(3),

    CONSTRAINT "company_documents_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "company_documents_userId_fileHash_key" ON "company_documents"("userId", "fileHash");

-- AddForeignKey
ALTER TABLE "company_documents" ADD CONSTRAINT "company_documents_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
