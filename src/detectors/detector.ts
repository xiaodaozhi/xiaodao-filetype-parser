import type {
  ContainerInfo,
  DetectionDiagnostic,
  DetectionSignal,
  DetectionSourceKind,
  FileTypeId,
} from '../types.js';

export interface Candidate {
  type: FileTypeId;
  confidence: number;
  authoritative: boolean;
  signal: DetectionSignal;
  signals?: readonly DetectionSignal[];
  encoding?: string;
  container?: ContainerInfo;
  diagnostics?: readonly DetectionDiagnostic[];
}

export function makeCandidate(
  type: FileTypeId,
  confidence: number,
  authoritative: boolean,
  source: DetectionSourceKind,
  ruleId: string,
  detail: string,
  offset: number | null = null,
  extra: Pick<Candidate, 'container' | 'diagnostics' | 'encoding' | 'signals'> = {},
): Candidate {
  return {
    type,
    confidence,
    authoritative,
    signal: { source, ruleId, offset, detail },
    ...extra,
  };
}

export function hasBytes(data: Buffer, offset: number, expected: readonly number[]): boolean {
  if (offset < 0 || offset + expected.length > data.length) return false;
  return expected.every((value, index) => data[offset + index] === value);
}

export function hasAscii(data: Buffer, offset: number, text: string): boolean {
  if (offset < 0 || offset + text.length > data.length) return false;
  for (let index = 0; index < text.length; index++) {
    if (data[offset + index] !== text.charCodeAt(index)) return false;
  }
  return true;
}
