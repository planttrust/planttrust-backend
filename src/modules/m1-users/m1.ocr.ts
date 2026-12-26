// M1 only: reads the text in an uploaded document. Tests replace this file with a stand-in.
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createWorker, type Worker } from 'tesseract.js';
import type { AllowedType } from '../../shared/upload';

export interface OcrResult {
  text: string;
  /** 0-100 for images (how sure the reader is); null for text taken straight from a PDF. */
  confidence: number | null;
}

// One English reader, started on first use and reused: starting it takes a few seconds.
// On first start it downloads the English language data once and caches it.
let worker: Promise<Worker> | null = null;

export async function readDocument(buffer: Buffer, mimeType: AllowedType): Promise<OcrResult> {
  if (mimeType === 'application/pdf') {
    // unpdf is an ES module, so it is loaded with import() from this CommonJS code.
    const { extractText, getDocumentProxy } = await import('unpdf');
    const pdf = await getDocumentProxy(new Uint8Array(buffer));
    const { text } = await extractText(pdf, { mergePages: true });
    return { text: text.trim(), confidence: null };
  }

  // Language data is cached in the temp folder, not the current one (keeps it out of the repo,
  // and the Docker app folder is read-only for the node user).
  worker ??= createWorker('eng', undefined, {
    cachePath: path.join(tmpdir(), 'planttrust-tesseract'),
  });
  try {
    const { data } = await (await worker).recognize(buffer);
    return { text: data.text.trim(), confidence: data.confidence };
  } catch (err) {
    worker = null; // start a fresh reader next time
    throw err;
  }
}
