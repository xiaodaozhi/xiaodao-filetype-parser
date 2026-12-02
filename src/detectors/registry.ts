import { DEFAULT_TAIL_BYTES, MAX_TEXT_SNIFF_BYTES } from '../constants.js';
import type { Inspection } from '../source/byte-source.js';
import type { DetectOptions } from '../types.js';
import { refineContainer } from './containers.js';
import type { Candidate } from './detector.js';
import { signatureDetector } from './signatures.js';
import { textDetector } from './text.js';

export function* identify(size: number, options: DetectOptions, headBytes = MAX_TEXT_SNIFF_BYTES, tailBytes = DEFAULT_TAIL_BYTES): Inspection<Candidate | null> {
  if (!size) return null;
  const length = Math.min(size, MAX_TEXT_SNIFF_BYTES, headBytes);
  const head = yield { offset: 0, length: Math.min(length, 512), partial: 'prefix' };
  const signature = yield* signatureDetector(head, size, length);
  if (signature) return yield* refineContainer(size, head.length === size ? size : tailBytes, signature);
  const sample = length > head.length ? yield { offset: 0, length, partial: 'prefix' } : head;
  return textDetector(sample, sample.length < size, options);
}
