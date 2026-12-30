import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { env } from '../config/env';
import type { AllowedType } from './upload';

const EXTENSIONS: Record<AllowedType, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'application/pdf': 'pdf',
};

/**
 * Saves an uploaded file under a random name, in one folder per month (e.g. 2026-12/<uuid>.pdf),
 * and returns that path inside UPLOAD_DIR. The user's own file name is never used, so nobody can
 * write outside the folder.
 */
export async function saveFile(buffer: Buffer, mimeType: AllowedType): Promise<string> {
  const month = new Date().toISOString().slice(0, 7);
  const relative = path.posix.join(month, `${randomUUID()}.${EXTENSIONS[mimeType]}`);
  const full = path.join(env.UPLOAD_DIR, relative);
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, buffer);
  return relative;
}

/** Deletes a file saved by saveFile. A file that is already gone is fine. */
export async function removeFile(relative: string): Promise<void> {
  await rm(path.join(env.UPLOAD_DIR, relative), { force: true });
}
