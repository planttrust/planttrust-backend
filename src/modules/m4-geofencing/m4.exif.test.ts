import { describe, expect, it } from 'vitest';
import { readGpsFromJpeg, readPhotoMetadata } from './m4.exif';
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

describe('readPhotoMetadata', () => {
  const all = {
    lat: 7.295,
    lng: 80.635,
    takenAt: '2026:12:10 09:30:00',
    offset: '+05:30',
    make: 'Google',
    model: 'Pixel 8',
  };

  it('reads GPS, time taken and device together', () => {
    const meta = readPhotoMetadata(buildJpeg(all));
    expect(meta.gps?.lat).toBeCloseTo(7.295, 5);
    expect(meta.gps?.lng).toBeCloseTo(80.635, 5);
    expect(meta.takenAt).toBe('2026-12-10T04:00:00.000Z'); // 09:30 at +05:30
    expect(meta.device).toBe('Google Pixel 8');
  });

  it('reads little-endian EXIF', () => {
    const meta = readPhotoMetadata(buildJpeg({ ...all, littleEndian: true }));
    expect(meta.takenAt).toBe('2026-12-10T04:00:00.000Z');
    expect(meta.device).toBe('Google Pixel 8');
    expect(meta.gps).not.toBeNull();
  });

  it('uses the photo time-zone offset when there is one', () => {
    const meta = readPhotoMetadata(buildJpeg({ ...all, offset: '-08:00' }));
    expect(meta.takenAt).toBe('2026-12-10T17:30:00.000Z');
  });

  it('assumes Sri Lanka time (+05:30) when the photo has no offset', () => {
    const meta = readPhotoMetadata(buildJpeg({ ...all, offset: undefined }));
    expect(meta.takenAt).toBe('2026-12-10T04:00:00.000Z');
  });

  it('does not repeat the make when the model already starts with it', () => {
    const meta = readPhotoMetadata(buildJpeg({ make: 'samsung', model: 'samsung SM-S911B' }));
    expect(meta.device).toBe('samsung SM-S911B');
  });

  it('reads a device with only a make or only a model', () => {
    expect(readPhotoMetadata(buildJpeg({ make: 'Apple' })).device).toBe('Apple');
    expect(readPhotoMetadata(buildJpeg({ model: 'iPhone 15' })).device).toBe('iPhone 15');
  });

  it('still reads time and device when the photo has no GPS', () => {
    const meta = readPhotoMetadata(buildJpeg({ takenAt: '2026:12:10 09:30:00', make: 'Google' }));
    expect(meta.gps).toBeNull();
    expect(meta.takenAt).toBe('2026-12-10T04:00:00.000Z');
    expect(meta.device).toBe('Google');
  });

  it('gives nulls for a JPEG with no EXIF and for non-JPEG data', () => {
    const none = { gps: null, takenAt: null, device: null };
    expect(readPhotoMetadata(buildJpeg())).toEqual(none);
    expect(readPhotoMetadata(Buffer.from('not an image'))).toEqual(none);
  });

  it('ignores a time that is not in EXIF format', () => {
    expect(readPhotoMetadata(buildJpeg({ takenAt: 'yesterday' })).takenAt).toBeNull();
    expect(readPhotoMetadata(buildJpeg({ takenAt: '2026:13:45 99:99:99' })).takenAt).toBeNull();
  });

  it('does not throw on truncated EXIF', () => {
    const full = buildJpeg(all);
    for (let cut = 0; cut < full.length; cut += 7) {
      expect(() => readPhotoMetadata(full.subarray(0, cut))).not.toThrow();
    }
  });
});
