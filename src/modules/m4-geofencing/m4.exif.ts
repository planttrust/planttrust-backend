import type { LatLng } from './m4.geometry';

export interface PhotoMetadata {
  gps: LatLng | null;
  takenAt: string | null; // ISO date-time (UTC) of DateTimeOriginal
  device: string | null; // camera make and model, e.g. "Google Pixel 8"
}

const EMPTY: PhotoMetadata = { gps: null, takenAt: null, device: null };

/** Used when the photo has no time-zone tag (OffsetTimeOriginal): the app is for Sri Lanka. */
const DEFAULT_OFFSET = '+05:30';

/**
 * Minimal EXIF reader for JPEGs: GPS position, time taken and device. No dependency; it follows
 * APP1 → TIFF → IFD0 (→ Exif IFD, GPS IFD). Anything malformed or missing gives `null` for that
 * part, never a throw.
 */
export function readPhotoMetadata(buf: Buffer): PhotoMetadata {
  try {
    return parse(buf);
  } catch {
    return EMPTY; // truncated or corrupt data (DataView RangeError)
  }
}

/** Just the GPS position, or null. */
export function readGpsFromJpeg(buf: Buffer): LatLng | null {
  return readPhotoMetadata(buf).gps;
}

const TAG_MAKE = 0x010f;
const TAG_MODEL = 0x0110;
const TAG_EXIF_IFD = 0x8769;
const TAG_GPS_IFD = 0x8825;
const TAG_DATE_TIME_ORIGINAL = 0x9003;
const TAG_OFFSET_TIME_ORIGINAL = 0x9011;
const TAG_LAT_REF = 1;
const TAG_LAT = 2;
const TAG_LNG_REF = 3;
const TAG_LNG = 4;
const TYPE_ASCII = 2;
const TYPE_RATIONAL = 5;
const MAX_ENTRIES = 512;
const MAX_STRING = 100;

interface Entry {
  type: number;
  count: number;
  valueOffset: number; // offset (within the TIFF block) of the value bytes
}

function parse(buf: Buffer): PhotoMetadata {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return EMPTY; // not a JPEG

  // Walk the marker segments until the Exif APP1.
  let pos = 2;
  let tiffStart = -1;
  while (pos + 4 <= buf.length) {
    if (buf[pos] !== 0xff) return EMPTY;
    const marker = buf[pos + 1]!;
    if (marker === 0xff) {
      pos += 1; // fill byte
      continue;
    }
    if (marker === 0xda || marker === 0xd9) return EMPTY; // image data / end: no EXIF found
    const length = buf.readUInt16BE(pos + 2);
    if (length < 2) return EMPTY;
    if (marker === 0xe1 && buf.toString('latin1', pos + 4, pos + 10) === 'Exif\0\0') {
      tiffStart = pos + 10;
      break;
    }
    pos += 2 + length;
  }
  if (tiffStart < 0) return EMPTY;

  const tiff = buf.subarray(tiffStart);
  const order = tiff.toString('latin1', 0, 2);
  if (order !== 'II' && order !== 'MM') return EMPTY;
  const little = order === 'II';
  const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
  if (view.getUint16(2, little) !== 42) return EMPTY;

  const ifd0 = readIfd(view, view.getUint32(4, little), little);
  // Each part is read on its own, so a broken GPS block does not hide the time or the device.
  return {
    gps: attempt(() => readGps(view, ifd0, little)),
    takenAt: attempt(() => readTakenAt(view, ifd0, little)),
    device: attempt(() => readDevice(view, ifd0)),
  };
}

function attempt<T>(read: () => T | null): T | null {
  try {
    return read();
  } catch {
    return null;
  }
}

function readGps(view: DataView, ifd0: Map<number, Entry>, little: boolean): LatLng | null {
  const pointer = ifd0.get(TAG_GPS_IFD);
  if (!pointer) return null;
  const gps = readIfd(view, view.getUint32(pointer.valueOffset, little), little);

  const latRef = readString(view, gps.get(TAG_LAT_REF));
  const lngRef = readString(view, gps.get(TAG_LNG_REF));
  const lat = readDms(view, gps.get(TAG_LAT), little);
  const lng = readDms(view, gps.get(TAG_LNG), little);
  if (lat === null || lng === null) return null;
  if (latRef !== 'N' && latRef !== 'S') return null;
  if (lngRef !== 'E' && lngRef !== 'W') return null;

  const point = {
    lat: latRef === 'S' ? -lat : lat,
    lng: lngRef === 'W' ? -lng : lng,
  };
  if (Math.abs(point.lat) > 90 || Math.abs(point.lng) > 180) return null;
  return point;
}

/** DateTimeOriginal ("YYYY:MM:DD HH:MM:SS") as an ISO UTC string. */
function readTakenAt(view: DataView, ifd0: Map<number, Entry>, little: boolean): string | null {
  const pointer = ifd0.get(TAG_EXIF_IFD);
  if (!pointer) return null;
  const exif = readIfd(view, view.getUint32(pointer.valueOffset, little), little);

  const raw = readString(view, exif.get(TAG_DATE_TIME_ORIGINAL));
  const match = raw?.match(/^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})$/);
  if (!match) return null;
  const offsetTag = readString(view, exif.get(TAG_OFFSET_TIME_ORIGINAL));
  const offset = offsetTag && /^[+-]\d{2}:\d{2}$/.test(offsetTag) ? offsetTag : DEFAULT_OFFSET;

  const [, y, mo, d, h, mi, s] = match;
  const date = new Date(`${y}-${mo}-${d}T${h}:${mi}:${s}${offset}`);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function readDevice(view: DataView, ifd0: Map<number, Entry>): string | null {
  const make = readString(view, ifd0.get(TAG_MAKE));
  const model = readString(view, ifd0.get(TAG_MODEL));
  if (!make && !model) return null;
  // Many models repeat the make ("samsung SM-S911B" is fine, "Apple Apple iPhone" is not).
  if (make && model && model.toLowerCase().startsWith(make.toLowerCase())) return model;
  return [make, model].filter(Boolean).join(' ');
}

function readIfd(view: DataView, offset: number, little: boolean): Map<number, Entry> {
  const entries = new Map<number, Entry>();
  const n = Math.min(view.getUint16(offset, little), MAX_ENTRIES);
  for (let i = 0; i < n; i++) {
    const at = offset + 2 + i * 12;
    const tag = view.getUint16(at, little);
    const type = view.getUint16(at + 2, little);
    const count = view.getUint32(at + 4, little);
    const size = (type === TYPE_RATIONAL ? 8 : 1) * count;
    // Values of 4 bytes or fewer sit in the entry itself; larger ones are behind an offset.
    const valueOffset = size <= 4 ? at + 8 : view.getUint32(at + 8, little);
    entries.set(tag, { type, count, valueOffset });
  }
  return entries;
}

/** An ASCII value up to its NUL byte, trimmed; null if empty or not ASCII. */
function readString(view: DataView, entry: Entry | undefined): string | null {
  if (!entry || entry.type !== TYPE_ASCII || entry.count < 1) return null;
  let out = '';
  const end = Math.min(entry.count, MAX_STRING);
  for (let i = 0; i < end; i++) {
    const c = view.getUint8(entry.valueOffset + i);
    if (c === 0) break;
    out += String.fromCharCode(c);
  }
  out = out.trim();
  return out === '' ? null : out;
}

/** Degrees, minutes, seconds (three rationals) to decimal degrees. */
function readDms(view: DataView, entry: Entry | undefined, little: boolean): number | null {
  if (!entry || entry.type !== TYPE_RATIONAL || entry.count !== 3) return null;
  const parts: number[] = [];
  for (let i = 0; i < 3; i++) {
    const num = view.getUint32(entry.valueOffset + i * 8, little);
    const den = view.getUint32(entry.valueOffset + i * 8 + 4, little);
    if (den === 0) return null;
    parts.push(num / den);
  }
  const [deg, min, sec] = parts as [number, number, number];
  return deg + min / 60 + sec / 3600;
}
