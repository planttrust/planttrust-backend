// Test helper: builds a tiny JPEG whose EXIF block holds some of: a GPS position, the time the
// photo was taken, and the camera make and model. With no options it is a JPEG with no EXIF.

export interface JpegFixture {
  lat?: number;
  lng?: number; // lat and lng go together
  takenAt?: string; // EXIF format: "2026:12:10 09:30:00"
  offset?: string; // OffsetTimeOriginal, e.g. "+05:30"
  make?: string;
  model?: string;
  littleEndian?: boolean;
}

interface Entry {
  tag: number;
  type: number; // 2 ASCII, 4 LONG, 5 RATIONAL
  count: number;
  data: Buffer;
}

const ASCII = 2;
const LONG = 4;
const RATIONAL = 5;

function toDms(value: number): [number, number, number] {
  const abs = Math.abs(value);
  const deg = Math.floor(abs);
  const minFloat = (abs - deg) * 60;
  const min = Math.floor(minFloat);
  // Seconds stored as a rational with a denominator of 10000.
  const sec = Math.round((minFloat - min) * 60 * 10000);
  return [deg, min, sec];
}

export function buildJpeg(opts: JpegFixture = {}): Buffer {
  const soi = Buffer.from([0xff, 0xd8]);
  const eoi = Buffer.from([0xff, 0xd9]);
  const hasGps = opts.lat !== undefined && opts.lng !== undefined;
  const hasTime = opts.takenAt !== undefined;
  const hasDevice = opts.make !== undefined || opts.model !== undefined;
  if (!hasGps && !hasTime && !hasDevice) return Buffer.concat([soi, eoi]);

  const le = opts.littleEndian ?? false;
  const u16 = (n: number) => {
    const b = Buffer.alloc(2);
    if (le) b.writeUInt16LE(n);
    else b.writeUInt16BE(n);
    return b;
  };
  const u32 = (n: number) => {
    const b = Buffer.alloc(4);
    if (le) b.writeUInt32LE(n);
    else b.writeUInt32BE(n);
    return b;
  };
  const ascii = (tag: number, text: string): Entry => {
    const data = Buffer.concat([Buffer.from(text, 'latin1'), Buffer.alloc(1)]); // NUL-terminated
    return { tag, type: ASCII, count: data.length, data };
  };
  const rationals = (tag: number, dms: [number, number, number]): Entry => ({
    tag,
    type: RATIONAL,
    count: 3,
    data: Buffer.concat([u32(dms[0]), u32(1), u32(dms[1]), u32(1), u32(dms[2]), u32(10000)]),
  });
  const pointer = (tag: number): Entry => ({ tag, type: LONG, count: 1, data: Buffer.alloc(4) });

  // The three IFDs, entries in tag order.
  const ifd0: Entry[] = [];
  if (opts.make !== undefined) ifd0.push(ascii(0x010f, opts.make));
  if (opts.model !== undefined) ifd0.push(ascii(0x0110, opts.model));
  if (hasTime) ifd0.push(pointer(0x8769));
  if (hasGps) ifd0.push(pointer(0x8825));

  const exifIfd: Entry[] = [];
  if (hasTime) {
    exifIfd.push(ascii(0x9003, opts.takenAt!));
    if (opts.offset !== undefined) exifIfd.push(ascii(0x9011, opts.offset));
  }

  const gpsIfd: Entry[] = [];
  if (hasGps) {
    gpsIfd.push(ascii(1, opts.lat! < 0 ? 'S' : 'N'));
    gpsIfd.push(rationals(2, toDms(opts.lat!)));
    gpsIfd.push(ascii(3, opts.lng! < 0 ? 'W' : 'E'));
    gpsIfd.push(rationals(4, toDms(opts.lng!)));
  }

  // Layout: header (8) · IFD0 · Exif IFD · GPS IFD · values that do not fit in an entry.
  const ifdSize = (entries: Entry[]) => (entries.length === 0 ? 0 : 2 + entries.length * 12 + 4);
  const ifd0Offset = 8;
  const exifOffset = ifd0Offset + ifdSize(ifd0);
  const gpsOffset = exifOffset + ifdSize(exifIfd);
  let dataOffset = gpsOffset + ifdSize(gpsIfd);
  const external: Buffer[] = [];

  const encode = (entries: Entry[]): Buffer => {
    if (entries.length === 0) return Buffer.alloc(0);
    const parts: Buffer[] = [u16(entries.length)];
    for (const e of entries) {
      let value: Buffer;
      if (e.tag === 0x8769) value = u32(exifOffset);
      else if (e.tag === 0x8825) value = u32(gpsOffset);
      else if (e.data.length <= 4) value = Buffer.concat([e.data, Buffer.alloc(4 - e.data.length)]);
      else {
        value = u32(dataOffset);
        external.push(e.data);
        dataOffset += e.data.length;
      }
      parts.push(u16(e.tag), u16(e.type), u32(e.count), value);
    }
    parts.push(u32(0)); // no next IFD
    return Buffer.concat(parts);
  };

  const header = Buffer.concat([Buffer.from(le ? 'II' : 'MM', 'latin1'), u16(42), u32(ifd0Offset)]);
  const tiff = Buffer.concat([header, encode(ifd0), encode(exifIfd), encode(gpsIfd), ...external]);

  const payload = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
  const length = Buffer.alloc(2);
  length.writeUInt16BE(payload.length + 2);
  const app1 = Buffer.concat([Buffer.from([0xff, 0xe1]), length, payload]);
  return Buffer.concat([soi, app1, eoi]);
}
