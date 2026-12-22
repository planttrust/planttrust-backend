import type { LatLng } from './m4.geometry';

/**
 * Minimal EXIF reader: finds the GPS position in a JPEG. No dependency; it only follows
 * APP1 → TIFF → IFD0 → GPS IFD. Anything malformed or missing gives `null`, never a throw.
 */
export function readGpsFromJpeg(buf: Buffer): LatLng | null {
  try {
    return parse(buf);
  } catch {
    return null; // truncated or corrupt data (DataView RangeError)
  }
}

const TAG_GPS_IFD = 0x8825;
const TAG_LAT_REF = 1;
const TAG_LAT = 2;
const TAG_LNG_REF = 3;
const TAG_LNG = 4;
const TYPE_ASCII = 2;
const TYPE_RATIONAL = 5;
const MAX_ENTRIES = 512;

interface Entry {
  type: number;
  count: number;
  valueOffset: number; // absolute offset (within the TIFF block) of the value bytes
}

function parse(buf: Buffer): LatLng | null {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null; // not a JPEG

  // Walk the marker segments until the Exif APP1.
  let pos = 2;
  let tiffStart = -1;
  while (pos + 4 <= buf.length) {
    if (buf[pos] !== 0xff) return null;
    const marker = buf[pos + 1]!;
    if (marker === 0xff) {
      pos += 1; // fill byte
      continue;
    }
    if (marker === 0xda || marker === 0xd9) return null; // image data / end: no EXIF found
    const length = buf.readUInt16BE(pos + 2);
    if (length < 2) return null;
    if (marker === 0xe1 && buf.toString('latin1', pos + 4, pos + 10) === 'Exif\0\0') {
      tiffStart = pos + 10;
      break;
    }
    pos += 2 + length;
  }
  if (tiffStart < 0) return null;

  const tiff = buf.subarray(tiffStart);
  const order = tiff.toString('latin1', 0, 2);
  if (order !== 'II' && order !== 'MM') return null;
  const little = order === 'II';
  const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
  if (view.getUint16(2, little) !== 42) return null;

  const ifd0 = readIfd(view, view.getUint32(4, little), little);
  const gpsPointer = ifd0.get(TAG_GPS_IFD);
  if (!gpsPointer) return null;
  const gps = readIfd(view, view.getUint32(gpsPointer.valueOffset, little), little);

  const latRef = readAscii(view, gps.get(TAG_LAT_REF));
  const lngRef = readAscii(view, gps.get(TAG_LNG_REF));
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

function readAscii(view: DataView, entry: Entry | undefined): string | null {
  if (!entry || entry.type !== TYPE_ASCII || entry.count < 1) return null;
  return String.fromCharCode(view.getUint8(entry.valueOffset));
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
