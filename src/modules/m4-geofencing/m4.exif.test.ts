import { describe, expect, it } from 'vitest';
import { readGpsFromJpeg } from './m4.exif';
import { buildJpeg } from './m4.exif.fixture';

describe('readGpsFromJpeg', () => {
  it('reads a position in the north-east (big-endian EXIF)', () => {
    const gps = readGpsFromJpeg(buildJpeg({ lat: 7.295, lng: 80.635 }));
    expect(gps?.lat).toBeCloseTo(7.295, 5);
    expect(gps?.lng).toBeCloseTo(80.635, 5);
  });

  it('reads little-endian EXIF', () => {
    const gps = readGpsFromJpeg(buildJpeg({ lat: 7.295, lng: 80.635, littleEndian: true }));
    expect(gps?.lat).toBeCloseTo(7.295, 5);
    expect(gps?.lng).toBeCloseTo(80.635, 5);
  });

  it('applies the S and W references as negative values', () => {
    const gps = readGpsFromJpeg(buildJpeg({ lat: -33.8688, lng: -70.6693 }));
    expect(gps?.lat).toBeCloseTo(-33.8688, 4);
    expect(gps?.lng).toBeCloseTo(-70.6693, 4);
  });

  it('returns null for a JPEG with no EXIF', () => {
    expect(readGpsFromJpeg(buildJpeg())).toBeNull();
  });

  it('returns null for data that is not a JPEG', () => {
    expect(readGpsFromJpeg(Buffer.from('%PDF-1.7 not an image'))).toBeNull();
    expect(readGpsFromJpeg(Buffer.alloc(0))).toBeNull();
  });

  it('returns null, without throwing, for truncated EXIF', () => {
    const full = buildJpeg({ lat: 7.295, lng: 80.635 });
    for (const cut of [6, 14, 24, 40, full.length - 20]) {
      expect(readGpsFromJpeg(full.subarray(0, cut))).toBeNull();
    }
  });
});
