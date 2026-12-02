import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { detect, detectFile } from '../index.js';

function makeZip(names: readonly string[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let localLength = 0;
  for (const name of names) {
    const nameBuffer = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(nameBuffer.length, 26);
    localParts.push(local, nameBuffer);

    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(20, 6);
    header.writeUInt16LE(nameBuffer.length, 28);
    header.writeUInt32LE(localLength, 42);
    centralParts.push(header, nameBuffer);
    localLength += local.length + nameBuffer.length;
  }
  const central = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(names.length, 8);
  end.writeUInt16LE(names.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(localLength, 16);
  return Buffer.concat([...localParts, central, end]);
}

describe('container refinement', () => {
  it('refines ZIP containers using central-directory entries', () => {
    const result = detect(makeZip(['[Content_Types].xml', 'word/document.xml']));
    assert.equal(result.type, 'docx');
    assert.deepEqual(result.container, {
      kind: 'zip',
      refinedType: 'docx',
      complete: true,
      entryCount: 2,
    });
    assert.ok(result.signals.some(signal => signal.source === 'container'));
  });

  it('keeps incomplete ZIP data as ZIP with a diagnostic', () => {
    const result = detect(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    assert.equal(result.type, 'zip');
    assert.equal(result.container?.complete, false);
    assert.ok(result.diagnostics.some(item => item.code === 'container-refinement-skipped'));
  });

  it('keeps an incomplete OLE header with incidental text as generic OLE', () => {
    const cfb = Buffer.concat([
      Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
      Buffer.alloc(64),
      Buffer.from('WordDocument', 'ascii'),
    ]);
    const result = detect(cfb);
    assert.equal(result.type, 'ole');
    assert.equal(result.container?.complete, false);
    assert.equal(result.container?.kind, 'ole');
  });

  it('distinguishes empty, unavailable and complete ZIP directories in both entry points', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'filetype-directory-'));
    try {
      const file = path.join(dir, 'data.zip');
      const many = makeZip(Array.from({ length: 3500 }, (_, i) => 'project/docs/section-' + i + '.txt'));
      await writeFile(file, many);
      assert.equal(detect(many).container?.entryCount, 3500);
      assert.equal((await detectFile(file, { tailBytes: 4096 })).container?.entryCount, 3500);
      const limited = await detectFile(file, { maxReadBytes: 192 * 1024 });
      assert.deepEqual(limited.container, { kind: 'zip', complete: false, refinedType: null, entryCount: null });
      assert.ok(limited.diagnostics.some(d => d.code === 'container-refinement-skipped'));
      assert.ok(limited.diagnostics.some(d => d.code === 'read-budget-exceeded'));
      assert.deepEqual(detect(makeZip([])).container, { kind: 'zip', complete: true, refinedType: null, entryCount: 0 });

      const overlapping = makeZip(Array.from({ length: 820 }, (_, i) => 'path/metadata-' + i));
      assert.ok(overlapping.length > 65536 && overlapping.length < 131072);
      await writeFile(file, overlapping);
      const whole = await detectFile(file, { maxReadBytes: overlapping.length });
      assert.equal(whole.container?.entryCount, 820);
      assert.ok(whole.bytesExamined <= overlapping.length);
      assert.deepEqual(whole.diagnostics, []);

      // A comment can contain bytes that resemble an end record.
      const comment = Buffer.alloc(30);
      comment.writeUInt32LE(0x06054b50);
      overlapping.writeUInt16LE(comment.length, overlapping.length - 2);
      assert.equal(detect(Buffer.concat([overlapping, comment])).container?.entryCount, 820);
      const longComment = Buffer.alloc(32000, 65);
      const directorySize = overlapping.readUInt32LE(overlapping.length - 10);
      overlapping.writeUInt16LE(longComment.length, overlapping.length - 2);
      await writeFile(file, Buffer.concat([overlapping, longComment]));
      // The tail search already covers part of the directory. This budget
      // fits all distinct bytes but cannot pay for the overlap twice.
      const budget = 512 + 22 + directorySize + longComment.length;
      const reused = await detectFile(file, { maxReadBytes: budget });
      assert.equal(reused.container?.entryCount, 820);
      assert.equal(reused.bytesExamined, budget);
      assert.deepEqual(reused.diagnostics, []);

      many.writeUInt16LE(1, many.length - 14);
      many.writeUInt16LE(1, many.length - 12);
      assert.equal(detect(many).container?.complete, false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('distinguishes Android libraries and application packages', () => {
    assert.equal(detect(makeZip(['AndroidManifest.xml', 'classes.jar'])).type, 'zip');
    assert.equal(detect(makeZip(['AndroidManifest.xml', 'classes.dex'])).type, 'apk');
  });

  it('reads only root directory streams when identifying compound files', async () => {
    const sample = await readFile('test/fixtures/real/sample.cfb');
    const generic = detect(sample);
    assert.equal(generic.type, 'ole');
    assert.equal(generic.container?.complete, true);
    const offset = sample.indexOf(Buffer.from('Notes\0', 'utf16le'));
    assert.ok(offset >= 0);
    for (const [stream, type] of [
      ['Book', 'xls'], ['Workbook', 'xls'], ['WordDocument', 'doc'],
      ['PowerPoint Document', 'ppt'], ['__properties_version1.0', 'msg'],
    ]) {
      const variant = Buffer.from(sample);
      variant.fill(0, offset, offset + 64);
      const length = variant.write(stream + '\0', offset, 'utf16le');
      variant.writeUInt16LE(length, offset + 64);
      assert.equal(detect(variant).type, type, stream);
    }
    const partial = await detectFile('test/fixtures/real/sample.cfb', { maxReadBytes: 512 });
    assert.equal(partial.type, 'ole');
    assert.equal(partial.container?.complete, false);
  });
});
