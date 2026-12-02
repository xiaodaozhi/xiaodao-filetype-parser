import assert from 'node:assert/strict';
import { readFile, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { runInNewContext } from 'node:vm';
import FileTypeParser, { detect, detectFile, FileTypeError, getFormatByExtension } from '../index.js';

it('classifies the outer document and interpreter', () => {
  const samples = [
    ['<!doctype html><html><body><svg width="10"/></body></html>', 'html'],
    ['{"example":"<svg width=\\"10\\">"}', 'json'],
    ['{"asset":"laptop","price":300}', 'json'],
    ['{"asset":{"version":"2.0"}}', 'gltf'],
    ['#!/bin/sh\npython3 report.py\n', 'shell'],
    ['\n#!/bin/sh\nnode index.js', 'text'],
    ['#!/usr/bin/env -S python3 -u\nprint("node")', 'python'],
    ['<root/>', 'xml'],
    ['<?xml version="1.0"?><!-- note --><svg/>', 'svg'],
    ['Date: next Tuesday', 'text'],
    ['BMI report for the clinic', 'text'],
    ['item,price\r\n"tea, hot",12\r\n"two\nlines, with ""quotes""",7\r\n', 'csv'],
  ];
  for (const [input, type] of samples) assert.equal(detect(Buffer.from(input)).type, type, input);
});

it('decodes structured text before classifying it and separates a partial sample from EOF', () => {
  const json = '{"ok":true}';
  const utf32be = Buffer.alloc((json.length + 1) * 4);
  utf32be.writeUInt32BE(0xfeff);
  [...json].forEach((ch, i) => utf32be.writeUInt32BE(ch.charCodeAt(0), (i + 1) * 4));
  for (const data of [Buffer.from('\uFEFF' + json), Buffer.from('\uFEFF' + json, 'utf16le'), utf32be]) {
    const r = detect(data);
    assert.equal(r.type, 'json');
    assert.deepEqual(r.signals.map(s => s.source), ['bom', 'text']);
  }
  assert.equal(detect(Buffer.from(json, 'utf16le')).type, 'json');
  const utf8 = Buffer.from('a'.repeat(65535) + '中');
  assert.equal(detect(utf8).encoding, 'utf-8');
  assert.equal(detect(utf8.subarray(0, 65536)).encoding, 'latin1');
  const sampled = detect(Buffer.from(JSON.stringify({ comment: 'a'.repeat(81920) })));
  assert.equal(sampled.authoritative, false);
  assert.ok(sampled.diagnostics.some(d => d.code === 'insufficient-data'));
});

it('does not share mutable metadata between calls or return inherited extension keys', () => {
  for (const ext of ['constructor', '__proto__']) assert.equal(getFormatByExtension(ext), null);
  const local = getFormatByExtension('png')!;
  local.definition.name = 'local';
  assert.throws(() => (local.definition.extensions as string[]).push('changed'), TypeError);
  const r = detect(Buffer.from('89504e470d0a1a0a', 'hex'));
  assert.equal(r.name, 'PNG image');
  assert.deepEqual(r.extensions, ['png']);
});

it('accepts a cross-realm sliced Uint8Array and reports typed option errors', async () => {
  const foreign = runInNewContext('new Uint8Array([1,37,80,68,70,45,2]).subarray(1,6)');
  assert.equal(detect(foreign).type, 'pdf');
  const invalid = (e: unknown) => e instanceof FileTypeError && e.code === 'invalid-options';
  for (const value of [null, [], { fileName: 1 }, { includeSignals: 0 }, { headBytes: NaN }]) {
    assert.throws(() => detect(new Uint8Array(), value as never), invalid);
    assert.throws(() => new FileTypeParser(value as never), invalid);
    await assert.rejects(detectFile('unused', value as never), invalid);
  }
});

it('uses head bytes within the effective budget and reads only the necessary footer', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'filetype-windows-'));
  try {
    const file = path.join(dir, 'sample');
    const data = Buffer.alloc(1024 * 1024);
    (await readFile('test/fixtures/real/sample.bmp')).copy(data);
    data.writeUInt32LE(data.length, 2);
    await writeFile(file, data);
    const parser = new FileTypeParser({ maxReadBytes: 4096 });
    for (const result of [await parser.detectFile(file, { maxReadBytes: undefined }),
      await detectFile(file, { headBytes: 4096 })]) {
      assert.equal(result.type, 'bmp');
      assert.ok(result.bytesExamined > 0 && result.bytesExamined <= 4096);
    }
    assert.equal((await detectFile(file)).bytesExamined, 512);
    const textFile = path.join(dir, 'notes.txt');
    await writeFile(textFile, 'a'.repeat(100000));
    const capped = await parser.detectFile(textFile, { maxReadBytes: undefined });
    assert.equal(capped.bytesExamined, 4096);
    assert.ok(capped.diagnostics.some(item => item.code === 'read-budget-exceeded'));
    assert.ok((await detectFile(textFile)).bytesExamined > capped.bytesExamined);
    data.fill(0);
    data.write('koly', data.length - 512);
    await writeFile(file, data);
    const dmg = await detectFile(file, { headBytes: 64 });
    assert.equal(dmg.type, 'dmg');
    assert.equal(dmg.bytesExamined, 68);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
