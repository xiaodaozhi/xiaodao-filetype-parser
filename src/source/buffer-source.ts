import type { Inspection, SourceStats } from './byte-source.js';

export class BufferSource implements SourceStats {
  public readonly readBudgetExceeded = false;
  public constructor(private readonly buffer: Buffer) {}

  public get size(): number { return this.buffer.length; }
  public get bytesExamined(): number { return this.size; }

  public inspect<T>(inspection: Inspection<T>): T {
    let step = inspection.next();
    while (!step.done) {
      const { offset, length } = step.value;
      const end = offset + length;
      const bytes = offset >= 0 && end <= this.size
        ? this.buffer.subarray(offset, end)
        : Buffer.alloc(0);
      step = inspection.next(bytes);
    }
    return step.value;
  }
}
