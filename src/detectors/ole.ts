import type { Inspection } from '../source/byte-source.js';

const END_OF_CHAIN = 0xfffffffe;
const NO_STREAM = 0xffffffff;
const MAX_DIRECTORY_BYTES = 2 * 1024 * 1024;

// MS-CFB sections 2.2–2.6. Only the root's sibling tree describes the
// enclosing file. Child storages can contain unrelated embedded documents.
export function* readRootStreamNames(size: number): Inspection<Set<string> | null> {
  const header = yield { offset: 0, length: 512 };
  if (header.length !== 512 || header.readUInt16LE(28) !== 0xfffe) return null;
  const version = header.readUInt16LE(26);
  const shift = header.readUInt16LE(30);
  if (!((version === 3 && shift === 9) || (version === 4 && shift === 12))) return null;
  const sectorSize = 2 ** shift;
  const sectorCount = Math.floor(size / sectorSize) - 1;
  const fatCount = header.readUInt32LE(44);
  if (!fatCount || fatCount > sectorCount) return null;
  const sector = (id: number) => ({ offset: (id + 1) * sectorSize, length: sectorSize });

  const fatIds: number[] = [];
  for (let i = 0; i < Math.min(fatCount, 109); i++) fatIds.push(header.readUInt32LE(76 + i * 4));
  let difatId = header.readUInt32LE(68);
  const difatCount = header.readUInt32LE(72);
  const seenDifat = new Set<number>();
  const fatPages = new Map<number, Buffer>();
  const directory: Buffer[] = [];
  const seenDirectory = new Set<number>();
  let id = header.readUInt32LE(48);
  while (id !== END_OF_CHAIN) {
    if (id >= sectorCount || seenDirectory.has(id) || directory.length * sectorSize >= MAX_DIRECTORY_BYTES) return null;
    seenDirectory.add(id);
    const page = yield sector(id);
    if (page.length !== sectorSize) return null;
    directory.push(page);

    const fatIndex = Math.floor(id / (sectorSize / 4));
    if (fatIndex >= fatCount) return null;
    while (fatIds.length <= fatIndex) {
      if (difatId >= sectorCount || seenDifat.has(difatId) || seenDifat.size >= difatCount ||
          seenDifat.size * sectorSize >= MAX_DIRECTORY_BYTES) return null;
      seenDifat.add(difatId);
      const difat = yield sector(difatId);
      if (difat.length !== sectorSize) return null;
      for (let pos = 0; pos < sectorSize - 4 && fatIds.length < fatCount; pos += 4) fatIds.push(difat.readUInt32LE(pos));
      difatId = difat.readUInt32LE(sectorSize - 4);
    }
    const fatId = fatIds[fatIndex];
    if (fatId >= sectorCount) return null;
    let fat = fatPages.get(fatId);
    if (!fat) {
      fat = yield sector(fatId);
      if (fat.length !== sectorSize) return null;
      fatPages.set(fatId, fat);
    }
    id = fat.readUInt32LE((id % (sectorSize / 4)) * 4);
  }
  if (!directory.length || directory[0][66] !== 5 || directory[0].readUInt16LE(64) !== 22 ||
      directory[0].toString('utf16le', 0, 22) !== 'Root Entry\0' ||
      (version === 4 && directory.length !== header.readUInt32LE(40))) return null;

  const names = new Set<string>();
  const pending = [directory[0].readUInt32LE(76)];
  const seen = new Set<number>();
  while (pending.length) {
    const entry = pending.pop()!;
    if (entry === NO_STREAM) continue;
    if (!entry || seen.has(entry) || entry >= directory.length * (sectorSize / 128)) return null;
    seen.add(entry);
    const page = directory[Math.floor(entry * 128 / sectorSize)];
    const pos = entry * 128 % sectorSize;
    const type = page[pos + 66];
    const length = page.readUInt16LE(pos + 64);
    if ((type !== 1 && type !== 2) || length < 4 || length > 64 || length % 2 ||
        page.readUInt16LE(pos + length - 2) !== 0) return null;
    if (type === 2) names.add(page.toString('utf16le', pos, pos + length - 2).toLowerCase());
    pending.push(page.readUInt32LE(pos + 68), page.readUInt32LE(pos + 72));
  }
  return names;
}
