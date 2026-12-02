export interface ReadRequest {
  offset: number;
  length: number;
  /** Exact metadata reads fail as a unit. Sampling windows may be shortened. */
  partial?: 'prefix' | 'suffix';
}

export type Inspection<T> = Generator<ReadRequest, T, Buffer>;

export interface SourceStats {
  readonly size: number;
  readonly bytesExamined: number;
  readonly readBudgetExceeded: boolean;
}
