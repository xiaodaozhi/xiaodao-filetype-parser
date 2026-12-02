import { isUtf8 } from 'node:buffer';
import { extname } from 'node:path';
import { getFormatByExtension } from '../formats.js';
import type { DetectOptions } from '../types.js';
import { makeCandidate, type Candidate } from './detector.js';

const boms = [
  ['utf-32le', 'fffe0000'], ['utf-32be', '0000feff'], ['utf-8', 'efbbbf'],
  ['utf-16le', 'fffe'], ['utf-16be', 'feff'],
].map(([encoding, hex]) => ({ encoding, bytes: Buffer.from(hex, 'hex') }));

function wideEncoding(data: Buffer): string | null {
  if (data.length < 16) return null;
  const phases = [0, 0, 0, 0];
  const examined = data.length - data.length % 4;
  for (let i = 0; i < examined; i++) if (data[i] === 0) phases[i % 4]++;
  const high = examined * 0.75 / 4;
  const low = examined * 0.25 / 4;
  if (phases[1] > high && phases[3] > high && phases[0] < low && phases[2] < low) return 'utf-16le';
  if (phases[0] > high && phases[2] > high && phases[1] < low && phases[3] < low) return 'utf-16be';
  return null;
}

function decodeWide(data: Buffer, encoding: string, partial: boolean): string {
  if (!encoding.startsWith('utf-32')) return new TextDecoder(encoding).decode(data, { stream: partial });
  const little = encoding === 'utf-32le';
  const characters: string[] = [];
  for (let i = 0; i + 4 <= data.length; i += 4) {
    const cp = little ? data.readUInt32LE(i) : data.readUInt32BE(i);
    characters.push(String.fromCodePoint(cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? cp : 0xfffd));
  }
  if (!partial && data.length % 4) characters.push('\ufffd');
  return characters.join('');
}

function decodeText(data: Buffer, partial: boolean) {
  const bom = boms.find(({ bytes }) => data.subarray(0, bytes.length).equals(bytes));
  const hasZeros = data.includes(0);
  const wide = !bom && hasZeros ? wideEncoding(data) : null;
  if (bom || wide) {
    const encoding = bom?.encoding ?? wide!;
    const text = decodeWide(data.subarray(bom?.bytes.length ?? 0), encoding, partial);
    const id = encoding.replace('-', '');
    const evidence = bom
      ? makeCandidate('text', 0.99, true, 'bom', id + '-bom', encoding + ' byte order mark', 0, { encoding })
      : makeCandidate('text', 0.6, false, 'text', id + '-zero-pattern', encoding + ' zero-byte pattern', null, { encoding });
    return { text, encoding, evidence };
  }
  if (hasZeros) return null;
  let encoding = 'utf-8';
  let text: string;
  if (isUtf8(data)) text = data.toString('utf8');
  else if (partial) {
    try {
      // Streaming mode withholds only an unfinished character at a sample boundary.
      text = new TextDecoder('utf-8', { fatal: true }).decode(data, { stream: true });
    } catch {
      encoding = 'latin1';
      text = data.toString('latin1');
    }
  }
  else {
    encoding = 'latin1';
    text = data.toString('latin1');
  }
  const controls = /[\x01-\x08\x0e-\x1f\x7f]/g;
  if (controls.test(text)) {
    controls.lastIndex = 0;
    let count = 0;
    while (controls.exec(text)) if (++count * 100 > data.length) return null;
  }
  return { text, encoding, evidence: null };
}

function isCsv(text: string, partial: boolean): boolean {
  if (!text.includes(',') || !/[\r\n]/.test(text)) return false;
  let rows = 0;
  let expected = 0;
  let fields = 1;
  let quoted = false;
  let afterQuote = false;
  let start = true;
  for (let i = 0; i <= text.length; i++) {
    const ch = text[i];
    if (ch === undefined && partial) break;
    if (quoted) {
      if (ch === undefined) return false;
      if (ch === '"') {
        if (text[i + 1] === '"') i++;
        else { quoted = false; afterQuote = true; }
      }
    } else if (ch === ',') {
      fields++;
      start = true;
      afterQuote = false;
    } else if (ch === '\r' || ch === '\n' || ch === undefined) {
      if (!(fields === 1 && start)) {
        if (fields < 2 || (expected && fields !== expected)) return false;
        expected = fields;
        rows++;
      }
      if (ch === '\r' && text[i + 1] === '\n') i++;
      fields = 1;
      afterQuote = false;
      start = true;
    } else if (ch === '"' && start) {
      quoted = true;
      start = false;
    } else {
      if (afterQuote || ch === '"') return false;
      start = false;
    }
  }
  return rows >= 2;
}

function isEmail(text: string): boolean {
  if (!/^[\w-]+:/.test(text)) return false;
  const known = new Set<string>();
  for (const line of text.split(/\r?\n/, 64)) {
    if (!line) break;
    if (/^[ \t]/.test(line)) continue;
    const header = /^([\w-]+):[ \t]*(\S.*)?$/.exec(line);
    if (!header) return false;
    const name = header[1].toLowerCase();
    if (header[2] && /^(from|to|subject|date|mime-version|content-type|message-id)$/.test(name)) known.add(name);
  }
  return known.size >= 2;
}

function doctypeEnd(text: string, offset: number): number {
  let quote = '';
  let depth = 0;
  for (let i = offset; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '[') depth++;
    else if (ch === ']' && depth) depth--;
    else if (ch === '>' && !depth) return i + 1;
  }
  return -1;
}

function markupRoot(text: string): string | undefined {
  let offset = 0;
  while (text[offset] === '<') {
    if (text.startsWith('<!--', offset) || text.startsWith('<?', offset)) {
      const comment = text.startsWith('<!--', offset);
      const delimiter = comment ? '-->' : '?>';
      const end = text.indexOf(delimiter, offset + (comment ? 4 : 2));
      if (end < 0) return undefined;
      offset = end + delimiter.length;
    } else if (text.slice(offset, offset + 9).toLowerCase() === '<!doctype') {
      offset = doctypeEnd(text, offset + 9);
      if (offset < 0) return undefined;
    } else {
      const root = /<([a-z_][\w.:-]*)(?=[\s/>])/iy;
      root.lastIndex = offset;
      return root.exec(text)?.[1].toLowerCase();
    }
    while (offset < text.length && /\s/.test(text[offset])) offset++;
  }
  return undefined;
}

function classify(input: string, encoding: string, partial: boolean): Candidate | null {
  const candidate = (type: Candidate['type'], confidence: number, authoritative: boolean, rule: string, detail: string, offset: number | null = null) =>
    makeCandidate(type, confidence, authoritative, 'text', rule, detail, offset, { encoding });
  if (input.startsWith('#!')) {
    const lineEnd = input.search(/[\r\n]/);
    const args = input.slice(2, lineEnd < 0 ? undefined : lineEnd).trim().split(/[ \t]+/);
    let command = args.shift()?.split('/').pop();
    if (command === 'env') command = args.find(arg => !arg.startsWith('-') && !arg.includes('='))?.split('/').pop();
    if (/^python(?:\d+(?:\.\d+)*)?$/.test(command ?? '')) return candidate('python', 0.9, true, 'python-shebang', 'Python interpreter on the shebang line', 0);
    if (/^(node(?:js)?|deno|bun)$/.test(command ?? '')) return candidate('javascript', 0.86, true, 'javascript-shebang', 'JavaScript interpreter on the shebang line', 0);
    if (/^(?:ba|da|z|k|tc|c|a)?sh$|^fish$/.test(command ?? '')) return candidate('shell', 0.82, true, 'shell-shebang', 'Shell interpreter on the shebang line', 0);
  }
  const text = input.trim();
  if (text.startsWith('%!PS-Adobe-')) return candidate('postscript', 0.9, true, 'postscript-header', 'PostScript header', 0);
  if (text.startsWith('<')) {
    const root = markupRoot(text);
    if (root === 'svg') return candidate('svg', 0.92, true, 'svg-structure', 'SVG document element');
    if (root === 'html' || root === 'body' || /^<!doctype\s+html(?:\s|>)/i.test(text)) return candidate('html', 0.9, true, 'html-structure', 'HTML document element or doctype');
    if (root) return candidate('xml', 0.86, true, 'xml-structure', 'XML document element');
  }
  if (!partial && ((text.startsWith('{') && text.endsWith('}')) || (text.startsWith('[') && text.endsWith(']')))) {
    try {
      const json = JSON.parse(text);
      if (typeof json?.asset?.version === 'string' && /^(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})$/.test(json.asset.version)) {
        return candidate('gltf', 0.9, true, 'gltf-json', 'JSON with a versioned glTF asset');
      }
      return candidate('json', 0.9, true, 'json-parse', 'Complete input parses as JSON');
    } catch { /* Other text formats can also begin with a bracket. */ }
  }
  if (isEmail(text)) return candidate('eml', 0.84, true, 'rfc5322-header', 'Multiple email headers in the initial header block');
  if (isCsv(text, partial)) return candidate('csv', 0.78, false, 'csv-rows', 'Consistent comma-separated records');
  if (/^\[[^\]\r\n]+\][ \t]*\r?\n/.test(text) && /^[^=\r\n]+\s*=/m.test(text)) return candidate('ini', 0.78, false, 'ini-section', 'INI section with key-value entries');
  if (/^<\?php\b|^(?:wscript\.|createobject\()/i.test(text)) return candidate('text', 0.8, false, 'script-marker', 'Script marker at the start of the input');
  return null;
}

export function textDetector(data: Buffer, partial: boolean, options: DetectOptions): Candidate | null {
  if (!data.length) return null;
  const decoded = decodeText(data, partial);
  if (!decoded) return null;
  const { encoding, evidence } = decoded;
  let result = classify(decoded.text, encoding, partial);
  if (!result && options.useFileNameHint !== false && options.fileName) {
    const extension = extname(options.fileName).slice(1).toLowerCase();
    const format = getFormatByExtension(extension);
    if (format?.definition.isText) result = makeCandidate(format.type, 0.52, false, 'filename', 'filename-' + extension, 'Text format suggested by file name', null, { encoding });
  }
  result ??= evidence ?? makeCandidate('text', 0.5, false, 'text', 'printable-text', 'Predominantly printable text', null, { encoding });
  if (evidence && evidence !== result) result.signals = [evidence.signal, result.signal];
  if (partial && /^\s*(?:\{|\[)/.test(decoded.text) && result.type !== 'ini') {
    result.diagnostics = [{ code: 'insufficient-data', message: 'Only a prefix was sampled. The full JSON structure could not be verified.' }];
  }
  return result;
}
