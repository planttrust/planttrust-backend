import multer from 'multer';
import { badRequest } from './errors';

const MAX_FILE_SIZE_MB = 10;
export const ALLOWED_TYPES = ['image/jpeg', 'image/png', 'application/pdf'] as const;
export type AllowedType = (typeof ALLOWED_TYPES)[number];

export function isAllowedType(mimeType: string): mimeType is AllowedType {
  return (ALLOWED_TYPES as readonly string[]).includes(mimeType);
}

export const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_SIZE_MB * 1024 * 1024, files: 10 },
  fileFilter: (_req, file, cb) => {
    if (isAllowedType(file.mimetype)) {
      cb(null, true);
    } else {
      cb(badRequest(`File type ${file.mimetype} is not allowed. Use JPEG, PNG or PDF.`));
    }
  },
});

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * True when the file's first bytes match its type. The type the browser sends can be faked
 * (a program renamed to .png), but these "magic bytes" can't.
 */
export function looksLike(buffer: Buffer, mimeType: AllowedType): boolean {
  switch (mimeType) {
    case 'application/pdf':
      return buffer.subarray(0, 5).toString('latin1') === '%PDF-';
    case 'image/png':
      return buffer.subarray(0, 8).equals(PNG_SIGNATURE);
    case 'image/jpeg':
      return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
}
