import path from 'node:path';
import { isUint8Array } from 'node:util/types';
import type { Candidate } from './detectors/detector.js';
import { DEFAULT_HEAD_BYTES, DEFAULT_MAX_READ_BYTES, DEFAULT_TAIL_BYTES } from './constants.js';
import { FileTypeError } from './errors.js';
import { FORMAT_DEFINITIONS } from './formats.js';
import { identify } from './detectors/registry.js';
import { BufferSource } from './source/buffer-source.js';
import { inspectFile } from './source/file-source.js';
import type { SourceStats } from './source/byte-source.js';
import type {
  DetectFileOptions,
  DetectionDiagnostic,
  DetectionResult,
  DetectOptions,
  FileTypeParserOptions,
} from './types.js';

function normalizeInput(input: Uint8Array): Buffer {
  if (Buffer.isBuffer(input)) return input;
  if (isUint8Array(input)) {
    try {
      return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
    } catch (cause) {
      throw new FileTypeError('invalid-input', 'Input must have an accessible backing buffer.', { cause });
    }
  }
  throw new FileTypeError('invalid-input', 'Input must be a Buffer or Uint8Array.');
}

function validateOptions(options: DetectFileOptions): void {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new FileTypeError('invalid-options', 'Options must be an object.');
  }
  if (options.fileName !== undefined && typeof options.fileName !== 'string') {
    throw new FileTypeError('invalid-options', 'fileName must be a string.');
  }
  for (const key of ['useFileNameHint', 'includeSignals'] as const) {
    if (options[key] !== undefined && typeof options[key] !== 'boolean') {
      throw new FileTypeError('invalid-options', `${key} must be a boolean.`);
    }
  }
  for (const key of ['headBytes', 'tailBytes', 'maxReadBytes'] as const) {
    const value = options[key];
    if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) {
      throw new FileTypeError('invalid-options', `${key} must be a positive safe integer.`);
    }
  }
}

function mergeOptions(base: FileTypeParserOptions, override: DetectFileOptions) {
  validateOptions(override);
  return {
    fileName: override.fileName ?? base.fileName,
    useFileNameHint: override.useFileNameHint ?? base.useFileNameHint ?? true,
    includeSignals: override.includeSignals ?? base.includeSignals ?? true,
    maxReadBytes: override.maxReadBytes ?? base.maxReadBytes ?? DEFAULT_MAX_READ_BYTES,
    headBytes: override.headBytes ?? base.headBytes ?? DEFAULT_HEAD_BYTES,
    tailBytes: override.tailBytes ?? base.tailBytes ?? DEFAULT_TAIL_BYTES,
  };
}

function buildUnknownResult(sourceSize: number, bytesExamined: number, diagnostics: readonly DetectionDiagnostic[]): DetectionResult {
  return {
    type: 'unknown',
    name: null,
    description: null,
    mimeType: null,
    extensions: [],
    encoding: null,
    category: 'unknown',
    isText: null,
    confidence: 0,
    authoritative: false,
    sizeBytes: sourceSize,
    bytesExamined,
    signals: [],
    diagnostics,
    container: null,
  };
}

export default class FileTypeParser {
  private readonly defaults: FileTypeParserOptions;

  public constructor(options: FileTypeParserOptions = {}) {
    validateOptions(options);
    this.defaults = { ...options };
  }

  public detect(input: Uint8Array, options: DetectOptions = {}): DetectionResult {
    const buffer = normalizeInput(input);
    const merged = mergeOptions(this.defaults, options);
    const source = new BufferSource(buffer);
    const candidate = source.inspect(identify(source.size, merged));
    return this.buildResult(source, merged, candidate);
  }

  public async detectFile(filePath: string, options: DetectFileOptions = {}): Promise<DetectionResult> {
    const merged = mergeOptions(this.defaults, options);
    return inspectFile(filePath, merged.maxReadBytes, async source => {
      merged.fileName ??= path.basename(filePath);
      const candidate = await source.inspect(identify(source.size, merged, merged.headBytes, merged.tailBytes));
      return this.buildResult(source, merged, candidate);
    });
  }

  public static detect(input: Uint8Array, options: DetectOptions = {}): DetectionResult {
    return new FileTypeParser().detect(input, options);
  }

  public static detectFile(filePath: string, options: DetectFileOptions = {}): Promise<DetectionResult> {
    return new FileTypeParser().detectFile(filePath, options);
  }

  private buildResult(source: SourceStats, options: DetectOptions, candidate: Candidate | null): DetectionResult {
    const diagnostics: DetectionDiagnostic[] = [];
    if (source.size === 0) {
      diagnostics.push({ code: 'empty-input', message: 'Input is empty.' });
    }
    if (source.readBudgetExceeded) {
      diagnostics.push({ code: 'read-budget-exceeded', message: 'The configured file read budget prevented some inspection ranges from being loaded.' });
    }

    if (!candidate) {
      if (source.size > 0 && source.bytesExamined < source.size) {
        diagnostics.push({ code: 'insufficient-data', message: 'The available inspection windows were insufficient to identify the file.' });
      }
      return buildUnknownResult(source.size, source.bytesExamined, diagnostics);
    }

    const definition = FORMAT_DEFINITIONS[candidate.type];
    const allDiagnostics = [...diagnostics, ...(candidate.diagnostics ?? [])];
    return {
      type: candidate.type,
      name: definition.name,
      description: definition.description,
      mimeType: definition.mimeType,
      extensions: definition.extensions,
      encoding: candidate.encoding ?? definition.encoding,
      category: definition.category,
      isText: definition.isText,
      confidence: Math.max(0, Math.min(1, candidate.confidence)),
      authoritative: candidate.authoritative,
      sizeBytes: source.size,
      bytesExamined: source.bytesExamined,
      signals: options.includeSignals === false ? [] : candidate.signals ?? [candidate.signal],
      diagnostics: allDiagnostics,
      container: candidate.container ?? null,
    };
  }
}

export function detect(input: Uint8Array, options: DetectOptions = {}): DetectionResult {
  return new FileTypeParser().detect(input, options);
}

export function detectFile(filePath: string, options: DetectFileOptions = {}): Promise<DetectionResult> {
  return new FileTypeParser().detectFile(filePath, options);
}
