-- AlterTable
ALTER TABLE "progress_reports" ADD COLUMN     "photoDevice" TEXT,
ADD COLUMN     "photoHash" TEXT,
ADD COLUMN     "photoTakenAt" TIMESTAMP(3);
