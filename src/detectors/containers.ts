import {
  MAX_ZIP_DIRECTORY_BYTES,
  ZIP_CENTRAL_FILE_SIGNATURE,
  ZIP_END_SIGNATURE,
} from '../constants.js';
import type { Inspection } from '../source/byte-source.js';
import type { ContainerInfo } from '../types.js';
import { makeCandidate, type Candidate } from './detector.js';
import { readRootStreamNames } from './ole.js';

interface ZipDirectory {
  count: number;
  offset: number;
  size: number;
}

interface ZipEntry {
  name: string;
  compressionMethod: number;
  encrypted: boolean;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

function findEndOfCentralDirectory(tail: Buffer, fileSize: number): ZipDirectory | null {
  if (tail.length < 22) return null;

  const searchStart = Math.max(0, tail.length - (22 + 0xffff));
  for (let index = tail.length - 22; index >= searchStart; index--) {
    if (tail.readUInt32LE(index) !== ZIP_END_SIGNATURE) continue;
    const disk = tail.readUInt16LE(index + 4);
    const directoryDisk = tail.readUInt16LE(index + 6);
    const entriesOnDisk = tail.readUInt16LE(index + 8);
    const entries = tail.readUInt16LE(index + 10);
    const size = tail.readUInt32LE(index + 12);
    const offset = tail.readUInt32LE(index + 16);
    if (index + 22 + tail.readUInt16LE(index + 20) !== tail.length) continue;
    if (disk !== 0 || directoryDisk !== 0 || entriesOnDisk !== entries) continue;
    if (size > MAX_ZIP_DIRECTORY_BYTES || offset + size !== fileSize - tail.length + index) continue;
    return { offset, size, count: entries };
  }
  return null;
}

function readZipEntries(directory: Buffer, expected: number): ZipEntry[] | null {
  const entries: ZipEntry[] = [];
  let offset = 0;
  while (entries.length < expected && offset + 46 <= directory.length) {
    if (directory.readUInt32LE(offset) !== ZIP_CENTRAL_FILE_SIGNATURE) break;
    const compressionMethod = directory.readUInt16LE(offset + 10);
    const compressedSize = directory.readUInt32LE(offset + 20);
    const uncompressedSize = directory.readUInt32LE(offset + 24);
    const nameLength = directory.readUInt16LE(offset + 28);
    const extraLength = directory.readUInt16LE(offset + 30);
    const commentLength = directory.readUInt16LE(offset + 32);
    const end = offset + 46 + nameLength + extraLength + commentLength;
    if (end > directory.length) return null;
    const nameBytes = directory.subarray(offset + 46, offset + 46 + nameLength);
    entries.push({
      name: nameBytes.toString('utf8'),
      compressionMethod,
      encrypted: (directory.readUInt16LE(offset + 8) & 1) !== 0,
      compressedSize,
      uncompressedSize,
      localHeaderOffset: directory.readUInt32LE(offset + 42),
    });
    offset = end;
  }
  if (entries.length !== expected) return null;
  if (offset === directory.length) return entries;
  // An optional central-directory digital signature follows the last entry.
  if (directory.length - offset >= 6 && directory.readUInt32LE(offset) === 0x05054b50 &&
      offset + 6 + directory.readUInt16LE(offset + 4) === directory.length) return entries;
  return null;
}

function* readStoredMimetype(entry: ZipEntry, directoryOffset: number): Inspection<string | null> {
  if (entry.encrypted || entry.compressionMethod !== 0 || entry.compressedSize !== entry.uncompressedSize || entry.uncompressedSize > 4096) return null;
  const localHeader = (yield { offset: entry.localHeaderOffset, length: 30 });
  if (localHeader.length < 30 || localHeader.readUInt32LE(0) !== 0x04034b50) return null;
  const nameLength = localHeader.readUInt16LE(26);
  const extraLength = localHeader.readUInt16LE(28);
  const dataOffset = entry.localHeaderOffset + 30 + nameLength + extraLength;
  if (nameLength !== 8 || localHeader.readUInt16LE(8) !== 0 || (localHeader.readUInt16LE(6) & 1) ||
      dataOffset + entry.compressedSize > directoryOffset) return null;
  const name = yield { offset: entry.localHeaderOffset + 30, length: nameLength };
  if (name.toString() !== 'mimetype') return null;
  const data = yield { offset: dataOffset, length: entry.compressedSize };
  return data.length === entry.compressedSize ? data.toString('utf8') : null;
}

function zipRefinement(entries: readonly ZipEntry[], mimetype: string | null): { type: Candidate['type']; ruleId: string; detail: string } | null {
  const normalized = entries.map(entry => entry.name.replaceAll('\\', '/'));
  const set = new Set(normalized);
  if (set.has('AndroidManifest.xml') && (set.has('classes.dex') || set.has('resources.arsc'))) {
    return { type: 'apk', ruleId: 'zip-apk-entries', detail: 'Android manifest with compiled application resources or DEX code' };
  }
  if (set.has('[Content_Types].xml') && normalized.some(name => name === 'word/document.xml' || name.startsWith('word/'))) {
    return { type: 'docx', ruleId: 'zip-docx-entries', detail: 'ZIP entries identify an Office Open XML Word document' };
  }
  if (set.has('[Content_Types].xml') && normalized.some(name => name === 'xl/workbook.xml' || name.startsWith('xl/'))) {
    return { type: 'xlsx', ruleId: 'zip-xlsx-entries', detail: 'ZIP entries identify an Office Open XML spreadsheet' };
  }
  if (set.has('[Content_Types].xml') && normalized.some(name => name === 'ppt/presentation.xml' || name.startsWith('ppt/'))) {
    return { type: 'pptx', ruleId: 'zip-pptx-entries', detail: 'ZIP entries identify an Office Open XML presentation' };
  }
  if (mimetype === 'application/epub+zip' && set.has('META-INF/container.xml')) {
    return { type: 'epub', ruleId: 'zip-epub-entries', detail: 'ZIP entries identify an EPUB book' };
  }
  if (set.has('META-INF/MANIFEST.MF') && normalized.some(name => name.endsWith('.class'))) {
    return { type: 'jar', ruleId: 'zip-jar-entries', detail: 'ZIP entries identify a Java archive' };
  }
  if (mimetype === 'application/vnd.oasis.opendocument.text') {
    return { type: 'odt', ruleId: 'zip-odt-mimetype', detail: 'The stored mimetype entry identifies an OpenDocument text file' };
  }
  if (mimetype === 'application/vnd.oasis.opendocument.spreadsheet') {
    return { type: 'ods', ruleId: 'zip-ods-mimetype', detail: 'The stored mimetype entry identifies an OpenDocument spreadsheet' };
  }
  if (mimetype === 'application/vnd.oasis.opendocument.presentation') {
    return { type: 'odp', ruleId: 'zip-odp-mimetype', detail: 'The stored mimetype entry identifies an OpenDocument presentation' };
  }
  if (normalized.some(name => name.startsWith('Payload/')) && normalized.some(name => name.endsWith('.app/Info.plist'))) {
    return { type: 'ipa', ruleId: 'zip-ipa-entries', detail: 'ZIP entries identify an iOS application package' };
  }
  if (set.has('extension.vsixmanifest') || normalized.some(name => name.endsWith('/extension.vsixmanifest'))) {
    return { type: 'vsix', ruleId: 'zip-vsix-entries', detail: 'ZIP entries identify a Visual Studio extension package' };
  }
  return null;
}

function incomplete(base: Candidate, kind: ContainerInfo['kind'], message: string, entryCount: number | null = null): Candidate {
  return {
    ...base,
    container: { kind, complete: false, refinedType: null, entryCount },
    diagnostics: [{ code: 'container-refinement-skipped', message }],
  };
}

function* zipContainer(size: number, tailBytes: number, base: Candidate): Inspection<Candidate> {
  const length = Math.min(size, tailBytes, 22 + 0xffff);
  const endLength = Math.min(length, 22);
  const end = yield { offset: size - endLength, length: endLength };
  let directory = findEndOfCentralDirectory(end, size);
  if (!directory && length > endLength) {
    const tail = yield { offset: size - length, length, partial: 'suffix' };
    directory = findEndOfCentralDirectory(tail, size);
  }
  if (!directory) return incomplete(base, 'zip', 'ZIP end record is unavailable or unsupported.');

  const bytes = yield { offset: directory.offset, length: directory.size };
  const entries = bytes.length === directory.size ? readZipEntries(bytes, directory.count) : null;
  if (!entries) return incomplete(base, 'zip', 'ZIP central directory is unavailable, truncated or inconsistent.');

  const mimeEntry = entries.find(entry => entry.name === 'mimetype');
  const mimetype = mimeEntry ? yield* readStoredMimetype(mimeEntry, directory.offset) : null;
  const refined = zipRefinement(entries, mimetype);
  if (!refined && mimeEntry && mimetype === null) {
    return incomplete(base, 'zip', 'The package mimetype entry could not be inspected.', entries.length);
  }
  if (!refined) {
    return {
      ...base,
      container: { kind: 'zip', refinedType: null, complete: true, entryCount: entries.length },
    };
  }
  const refinedCandidate = makeCandidate(
    refined.type,
    0.99,
    true,
    'container',
    refined.ruleId,
    refined.detail,
    null,
    { container: { kind: 'zip', refinedType: refined.type, complete: true, entryCount: entries.length } },
  );
  return { ...refinedCandidate, signals: [base.signal, refinedCandidate.signal] };
}

function* oleRefinement(size: number, base: Candidate): Inspection<Candidate> {
  const names = yield* readRootStreamNames(size);
  if (!names) return incomplete(base, 'ole', 'The compound file directory is incomplete, unavailable or outside inspection limits.');

  let refined: Candidate['type'] | null = null;
  let ruleId = '';
  let detail = '';
  if (names.has('__properties_version1.0')) {
    refined = 'msg';
    ruleId = 'ole-msg-properties';
    detail = 'OLE streams identify an Outlook MSG property store';
  } else if (names.has('worddocument')) {
    refined = 'doc';
    ruleId = 'ole-word-document';
    detail = 'OLE streams identify a Word document';
  } else if (names.has('workbook') || names.has('book')) {
    refined = 'xls';
    ruleId = 'ole-excel-workbook';
    detail = 'OLE streams identify an Excel workbook';
  } else if (names.has('powerpoint document')) {
    refined = 'ppt';
    ruleId = 'ole-powerpoint-document';
    detail = 'OLE streams identify a PowerPoint presentation';
  }

  if (!refined) {
    return {
      ...base,
      container: { kind: 'ole', refinedType: null, complete: true, entryCount: null },
    };
  }
  const refinedCandidate = makeCandidate(refined, 0.98, true, 'container', ruleId, detail, null, {
    container: { kind: 'ole', refinedType: refined, complete: true, entryCount: null },
  });
  return { ...refinedCandidate, signals: [base.signal, refinedCandidate.signal] };
}

export function* refineContainer(size: number, tailBytes: number, base: Candidate): Inspection<Candidate> {
  if (base.type === 'zip') return yield* zipContainer(size, tailBytes, base);
  if (base.type === 'ole') return yield* oleRefinement(size, base);
  if (base.type === 'riff') {
    return {
      ...base,
      container: { kind: 'riff', refinedType: null, complete: true, entryCount: null },
    };
  }
  return base;
}
