// M1 only: company document upload and reading, used by m1.routes.ts.
// Other modules must not import this file.
import { createHash } from 'node:crypto';
import { Prisma, type CompanyDocument, type CompanyDocumentType } from '@prisma/client';
import { badRequest, conflict, notFoundError } from '../../shared/errors';
import { prisma } from '../../shared/prisma';
import { removeFile, saveFile } from '../../shared/storage';
import { isAllowedType, looksLike } from '../../shared/upload';
import { auditService } from '../m5-audit/m5.service';
import { readDocument } from './m1.ocr';

/** Fewer characters than this means nothing useful was read, so a person must look. */
export const MIN_TEXT_LENGTH = 20;

/** What the API returns for a document. Never the storage path. */
export interface DocumentView {
  id: string;
  documentType: CompanyDocumentType;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  fileHash: string;
  status: CompanyDocument['status'];
  anchorId: string | null;
  uploadedAt: string;
  processedAt: string | null;
}

export interface DocumentDetail extends DocumentView {
  ocrText: string | null;
  ocrConfidence: number | null;
}

function toView(d: CompanyDocument): DocumentView {
  return {
    id: d.id,
    documentType: d.documentType,
    originalName: d.originalName,
    mimeType: d.mimeType,
    sizeBytes: d.sizeBytes,
    fileHash: d.fileHash,
    status: d.status,
    anchorId: d.anchorId,
    uploadedAt: d.uploadedAt.toISOString(),
    processedAt: d.processedAt?.toISOString() ?? null,
  };
}

function toDetail(d: CompanyDocument): DocumentDetail {
  return { ...toView(d), ocrText: d.ocrText, ocrConfidence: d.ocrConfidence };
}

// Reading runs after the response is sent. Keeping the jobs lets tests wait for them.
const jobs = new Set<Promise<void>>();

function track(job: Promise<void>) {
  jobs.add(job);
  void job.finally(() => jobs.delete(job));
}

/** Waits until every document being read has finished (for tests). */
export async function settleDocumentJobs(): Promise<void> {
  await Promise.all([...jobs]);
}

/**
 * Saves a company's document, anchors its hash with M5 and starts reading it.
 * Returns straight away with status "processing".
 */
export async function uploadDocument(
  userId: string,
  documentType: CompanyDocumentType,
  file: Express.Multer.File,
): Promise<DocumentView> {
  const mimeType = file.mimetype;
  if (!isAllowedType(mimeType) || !looksLike(file.buffer, mimeType)) {
    throw badRequest('The file content does not match its type. Use a real JPEG, PNG or PDF.');
  }
  const fileHash = createHash('sha256').update(file.buffer).digest('hex');
  const storagePath = await saveFile(file.buffer, mimeType);

  let doc: CompanyDocument;
  try {
    doc = await prisma.companyDocument.create({
      data: {
        userId,
        documentType,
        originalName: file.originalname.slice(0, 200),
        mimeType,
        sizeBytes: file.size,
        storagePath,
        fileHash,
      },
    });
  } catch (err) {
    await removeFile(storagePath); // never keep a file with no row
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      throw conflict('You have already uploaded this file.');
    }
    throw err;
  }

  // Anchor the hash only, never the file. A failed anchor never undoes the upload;
  // a missing anchorId shows the document still needs anchoring.
  try {
    const receipt = await auditService.anchor('DOCUMENT_UPLOADED', doc.id, {
      userId,
      documentType,
      fileHash,
      uploadedAt: doc.uploadedAt.toISOString(),
    });
    doc = await prisma.companyDocument.update({
      where: { id: doc.id },
      data: { anchorId: receipt.anchorId },
    });
  } catch (err) {
    console.error(`M1: anchoring DOCUMENT_UPLOADED for ${doc.id} failed`, err);
  }

  track(processDocument(doc.id, file.buffer, mimeType));
  return toView(doc);
}

/** Reads the document and saves the text and the new status. Never throws. */
async function processDocument(
  id: string,
  buffer: Buffer,
  mimeType: Parameters<typeof readDocument>[1],
): Promise<void> {
  try {
    const { text, confidence } = await readDocument(buffer, mimeType);
    await prisma.companyDocument.update({
      where: { id },
      data: {
        status: text.length >= MIN_TEXT_LENGTH ? 'read' : 'needs_review',
        ocrText: text || null,
        ocrConfidence: confidence,
        processedAt: new Date(),
      },
    });
  } catch (err) {
    console.error(`M1: reading document ${id} failed`, err);
    await prisma.companyDocument
      .update({ where: { id }, data: { status: 'failed', processedAt: new Date() } })
      .catch((updateErr: unknown) => {
        console.error(`M1: marking document ${id} as failed also failed`, updateErr);
      });
  }
}

/** The company's own documents, newest first, without the read text. */
export async function listDocuments(userId: string): Promise<DocumentView[]> {
  const docs = await prisma.companyDocument.findMany({
    where: { userId },
    orderBy: { uploadedAt: 'desc' },
  });
  return docs.map(toView);
}

/** One of the company's own documents with its read text. Another company's id gives 404. */
export async function getDocument(userId: string, id: string): Promise<DocumentDetail> {
  const doc = await prisma.companyDocument.findFirst({ where: { id, userId } });
  if (!doc) throw notFoundError('Document not found');
  return toDetail(doc);
}
