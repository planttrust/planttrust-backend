// Test helper: builds a tiny JPEG whose EXIF block holds a GPS position (or none).

export interface GpsFixture {
  lat: number;
  lng: number;
  littleEndian?: boolean;
}

function toDms(value: number): [number, number, number] {
  const abs = Math.abs(value);
  const deg = Math.floor(abs);
  const minFloat = (abs - deg) * 60;
  const min = Math.floor(minFloat);
  // Seconds stored as a rational with a denominator of 10000.
  const sec = Math.round((minFloat - min) * 60 * 10000);
  return [deg, min, sec];
}

export function buildJpeg(gps?: GpsFixture): Buffer {
  const soi = Buffer.from([0xff, 0xd8]);
  const eoi = Buffer.from([0xff, 0xd9]);
  if (!gps) return Buffer.concat([soi, eoi]);

  const le = gps.littleEndian ?? false;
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
  const entry = (tag: number, type: number, count: number, value: Buffer) =>
    Buffer.concat([u16(tag), u16(type), u32(count), value]);

  // Layout of the TIFF block: header (8) · IFD0 (2 + 12 + 4) · GPS IFD (2 + 4×12 + 4) · rationals
  const ifd0Offset = 8;
  const gpsOffset = ifd0Offset + 2 + 12 + 4;
  const dataOffset = gpsOffset + 2 + 4 * 12 + 4;

  const ref = (c: string) => Buffer.concat([Buffer.from(c, 'latin1'), Buffer.alloc(3)]);
  const rationals = (dms: [number, number, number]) =>
    Buffer.concat([u32(dms[0]), u32(1), u32(dms[1]), u32(1), u32(dms[2]), u32(10000)]);

  const header = Buffer.concat([Buffer.from(le ? 'II' : 'MM', 'latin1'), u16(42), u32(ifd0Offset)]);
  const ifd0 = Buffer.concat([u16(1), entry(0x8825, 4, 1, u32(gpsOffset)), u32(0)]);
  const gpsIfd = Buffer.concat([
    u16(4),
    entry(1, 2, 2, ref(gps.lat < 0 ? 'S' : 'N')),
    entry(2, 5, 3, u32(dataOffset)),
    entry(3, 2, 2, ref(gps.lng < 0 ? 'W' : 'E')),
    entry(4, 5, 3, u32(dataOffset + 24)),
    u32(0),
  ]);
  const tiff = Buffer.concat([
    header,
    ifd0,
    gpsIfd,
    rationals(toDms(gps.lat)),
    rationals(toDms(gps.lng)),
  ]);

  const payload = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
  const app1 = Buffer.concat([Buffer.from([0xff, 0xe1]), u16BE(payload.length + 2), payload]);
  return Buffer.concat([soi, app1, eoi]);
}

function u16BE(n: number): Buffer {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n);
  return b;
}
