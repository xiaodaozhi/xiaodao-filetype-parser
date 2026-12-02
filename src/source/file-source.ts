import fs, { type FileHandle } from 'node:fs/promises';
import { FileTypeError } from '../errors.js';
import type { Inspection, ReadRequest, SourceStats } from './byte-source.js';

interface CachedRange {
  start: number;
  end: number;
  data: Buffer;
}

const EMPTY = Buffer.alloc(0);

class RangeSource implements SourceStats {
  public bytesExamined = 0;
  public readBudgetExceeded = false;
  private readonly ranges: CachedRange[] = [];

  public constructor(public readonly size: number, private readonly handle: FileHandle, private readonly budget: number) {}

  private firstRange(offset: number): number {
    let low = 0;
    let high = this.ranges.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (this.ranges[mid].end <= offset) low = mid + 1;
      else high = mid;
    }
    return low;
  }

  private async read({ offset, length, partial }: ReadRequest): Promise<Buffer> {
    let end = offset + length;
    if (!length || offset < 0 || end > this.size) return EMPTY;
    const first = this.firstRange(offset);
    const gaps: { start: number; end: number }[] = [];
    let cursor = offset;
    for (let i = first; i < this.ranges.length && this.ranges[i].start < end; i++) {
      const range = this.ranges[i];
      if (range.start > cursor) gaps.push({ start: cursor, end: range.start });
      cursor = range.end;
    }
    if (cursor < end) gaps.push({ start: cursor, end });
    let remaining = this.budget - this.bytesExamined;
    const needed = gaps.reduce((sum, gap) => sum + gap.end - gap.start, 0);
    if (needed > remaining) {
      this.readBudgetExceeded = true;
      if (!partial) return EMPTY;
      if (partial === 'suffix') gaps.reverse();
    }
    for (const gap of gaps) {
      const count = Math.min(gap.end - gap.start, remaining);
      const start = partial === 'suffix' ? gap.end - count : gap.start;
      if (count) {
        const data = Buffer.allocUnsafe(count);
        let filled = 0;
        while (filled < count) {
          const read = await this.handle.read(data, filled, count - filled, start + filled);
          if (!read.bytesRead) throw new FileTypeError('read-failed', 'File ended before the requested range could be read.');
          filled += read.bytesRead;
        }
        this.ranges.splice(this.firstRange(start), 0, { start, end: start + count, data });
        this.bytesExamined += count;
        remaining -= count;
      }
      if (count < gap.end - gap.start) {
        if (partial === 'suffix') offset = start;
        else end = start + count;
        break;
      }
    }
    if (offset === end) return EMPTY;
    const chunks: Buffer[] = [];
    for (let i = this.firstRange(offset); i < this.ranges.length && this.ranges[i].start < end; i++) {
      const range = this.ranges[i];
      chunks.push(range.data.subarray(Math.max(offset - range.start, 0), end - range.start));
    }
    return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
  }

  public async inspect<T>(inspection: Inspection<T>): Promise<T> {
    let step = inspection.next();
    while (!step.done) step = inspection.next(await this.read(step.value));
    return step.value;
  }
}

export async function inspectFile<T>(filePath: string, budget: number, inspect: (source: RangeSource) => Promise<T>): Promise<T> {
  if (typeof filePath !== 'string' || !filePath.length) {
    throw new FileTypeError('invalid-input', 'filePath must be a non-empty string.');
  }
  try {
    const handle = await fs.open(filePath, 'r');
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || !Number.isSafeInteger(stat.size)) {
        throw new FileTypeError('read-failed', `Path must be a regular file of supported size: ${filePath}`);
      }
      return await inspect(new RangeSource(stat.size, handle, budget));
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error instanceof FileTypeError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    throw new FileTypeError(code === 'EPERM' || code === 'EACCES' ? 'permission-denied' : 'read-failed',
      `Could not read file: ${filePath}`, { cause: error });
  }
}
