export interface ZipFileEntry {
  path: string;
  content: string;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let j = 0; j < 8; j += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function normalizeZipPath(rawPath: string): string {
  return rawPath
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/^\/+/, '');
}

function getDosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.max(1980, date.getFullYear());
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);
  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

export function buildZipBytes(files: ZipFileEntry[]): Uint8Array {
  const encoder = new TextEncoder();
  const { dosTime, dosDate } = getDosDateTime(new Date());

  const encoded = files.map((file) => {
    const nameBytes = encoder.encode(normalizeZipPath(file.path));
    const dataBytes = encoder.encode(file.content);
    const checksum = crc32(dataBytes);
    return {
      nameBytes,
      dataBytes,
      checksum,
      offset: 0,
    };
  });

  let localSize = 0;
  let centralSize = 0;
  for (const entry of encoded) {
    entry.offset = localSize;
    localSize += 30 + entry.nameBytes.length + entry.dataBytes.length;
    centralSize += 46 + entry.nameBytes.length;
  }

  const totalSize = localSize + centralSize + 22;
  const out = new Uint8Array(totalSize);
  const view = new DataView(out.buffer);
  let pos = 0;

  for (const entry of encoded) {
    view.setUint32(pos, 0x04034b50, true);
    pos += 4;
    view.setUint16(pos, 20, true);
    pos += 2;
    view.setUint16(pos, 0x0800, true);
    pos += 2;
    view.setUint16(pos, 0, true);
    pos += 2;
    view.setUint16(pos, dosTime, true);
    pos += 2;
    view.setUint16(pos, dosDate, true);
    pos += 2;
    view.setUint32(pos, entry.checksum, true);
    pos += 4;
    view.setUint32(pos, entry.dataBytes.length, true);
    pos += 4;
    view.setUint32(pos, entry.dataBytes.length, true);
    pos += 4;
    view.setUint16(pos, entry.nameBytes.length, true);
    pos += 2;
    view.setUint16(pos, 0, true);
    pos += 2;
    out.set(entry.nameBytes, pos);
    pos += entry.nameBytes.length;
    out.set(entry.dataBytes, pos);
    pos += entry.dataBytes.length;
  }

  const centralOffset = pos;

  for (const entry of encoded) {
    view.setUint32(pos, 0x02014b50, true);
    pos += 4;
    view.setUint16(pos, 20, true);
    pos += 2;
    view.setUint16(pos, 20, true);
    pos += 2;
    view.setUint16(pos, 0x0800, true);
    pos += 2;
    view.setUint16(pos, 0, true);
    pos += 2;
    view.setUint16(pos, dosTime, true);
    pos += 2;
    view.setUint16(pos, dosDate, true);
    pos += 2;
    view.setUint32(pos, entry.checksum, true);
    pos += 4;
    view.setUint32(pos, entry.dataBytes.length, true);
    pos += 4;
    view.setUint32(pos, entry.dataBytes.length, true);
    pos += 4;
    view.setUint16(pos, entry.nameBytes.length, true);
    pos += 2;
    view.setUint16(pos, 0, true);
    pos += 2;
    view.setUint16(pos, 0, true);
    pos += 2;
    view.setUint16(pos, 0, true);
    pos += 2;
    view.setUint16(pos, 0, true);
    pos += 2;
    view.setUint32(pos, 0, true);
    pos += 4;
    view.setUint32(pos, entry.offset, true);
    pos += 4;
    out.set(entry.nameBytes, pos);
    pos += entry.nameBytes.length;
  }

  view.setUint32(pos, 0x06054b50, true);
  pos += 4;
  view.setUint16(pos, 0, true);
  pos += 2;
  view.setUint16(pos, 0, true);
  pos += 2;
  view.setUint16(pos, encoded.length, true);
  pos += 2;
  view.setUint16(pos, encoded.length, true);
  pos += 2;
  view.setUint32(pos, centralSize, true);
  pos += 4;
  view.setUint32(pos, centralOffset, true);
  pos += 4;
  view.setUint16(pos, 0, true);

  return out;
}

export function buildZipBlob(files: ZipFileEntry[]): Blob {
  const bytes = buildZipBytes(files);
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Blob([copy.buffer], { type: 'application/zip' });
}
