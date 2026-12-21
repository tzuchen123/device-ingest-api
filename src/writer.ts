import type { Sql } from "./db.ts";

export interface PendingEvent {
  eventId: string | null;
  deviceId: string;
  type: string;
  ts: string;
  payload: Record<string, unknown>;
}

export interface WriterStats {
  queued: number;
  written: number;
  rejected: number; // refused at enqueue because the queue was full (→ 429)
  dropped: number; // gave up after retries
  batches: number;
  draining: boolean;
}

export interface WriterOptions {
  insertBatch: (events: PendingEvent[]) => Promise<void>;
  maxQueue?: number;
  maxBatch?: number;
  flushIntervalMs?: number;
  retryDelaysMs?: number[];
  onError?: (err: unknown, info: { batchSize: number; attempt: number; giveUp: boolean }) => void;
}

/**
 * Bounded in-memory write queue with a single batching flusher.
 *
 * Why: when the datastore slows down, synchronous writes hold a connection each and pile up until
 * every API sharing the pool times out. Here a request only appends to memory; one flusher writes
 * batches over its own connection, so DB slowness costs throughput, not availability. When the queue
 * is full we say so (enqueue → false → 429) instead of growing memory without limit.
 *
 * Trade-off: an accepted event lives only in memory until flushed. A crash (not a graceful stop)
 * loses up to `maxQueue` events; idempotent retries from devices cover that.
 */
export class BatchWriter {
  private queue: PendingEvent[] = [];
  private flushing: Promise<void> | null = null;
  private timer: ReturnType<typeof setInterval>;
  private s = { written: 0, rejected: 0, dropped: 0, batches: 0 };
  private draining = false;
  private readonly maxQueue: number;
  private readonly maxBatch: number;
  private readonly retryDelaysMs: number[];

  constructor(private readonly opts: WriterOptions) {
    this.maxQueue = opts.maxQueue ?? 10_000;
    this.maxBatch = opts.maxBatch ?? 500;
    this.retryDelaysMs = opts.retryDelaysMs ?? [100, 400, 1600];
    this.timer = setInterval(() => void this.kick(), opts.flushIntervalMs ?? 50);
  }

  /** false = queue full or shutting down: caller should answer 429 / 503. */
  enqueue(ev: PendingEvent): boolean {
    if (this.draining || this.queue.length >= this.maxQueue) {
      this.s.rejected++;
      return false;
    }
    this.queue.push(ev);
    if (this.queue.length >= this.maxBatch) void this.kick();
    return true;
  }

  stats(): WriterStats {
    return { queued: this.queue.length, ...this.s, draining: this.draining };
  }

  get full(): boolean {
    return this.queue.length >= this.maxQueue;
  }

  /** Stop accepting and flush everything that was accepted (graceful shutdown). */
  async drain(timeoutMs = 10_000): Promise<{ flushed: boolean; remaining: number }> {
    this.draining = true;
    clearInterval(this.timer);
    const deadline = Date.now() + timeoutMs;
    while ((this.queue.length || this.flushing) && Date.now() < deadline) {
      await this.kick();
      if (this.flushing) await this.flushing;
    }
    return { flushed: this.queue.length === 0, remaining: this.queue.length };
  }

  /** Start a flush unless one is running; one in-flight batch at a time keeps DB usage bounded. */
  private kick(): Promise<void> {
    if (this.flushing || this.queue.length === 0) return this.flushing ?? Promise.resolve();
    this.flushing = this.flushLoop().finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  private async flushLoop(): Promise<void> {
    while (this.queue.length) {
      const batch = this.queue.splice(0, this.maxBatch);
      await this.writeWithRetry(batch);
    }
  }

  private async writeWithRetry(batch: PendingEvent[]): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        await this.opts.insertBatch(batch);
        this.s.written += batch.length;
        this.s.batches++;
        return;
      } catch (err) {
        const giveUp = attempt >= this.retryDelaysMs.length;
        this.opts.onError?.(err, { batchSize: batch.length, attempt, giveUp });
        if (giveUp) {
          this.s.dropped += batch.length;
          return;
        }
        await Bun.sleep(this.retryDelaysMs[attempt]!);
      }
    }
  }
}

/**
 * One round trip per batch. unnest() turns column arrays into rows; ON CONFLICT keeps the M2 guarantee
 * (a retried eventId is stored once), including duplicates inside the same batch.
 */
export function pgInsertBatch(sql: Sql) {
  return async (events: PendingEvent[]) => {
    await sql`
      INSERT INTO events (event_id, device_id, type, ts, payload)
      SELECT * FROM unnest(
        ${events.map((e) => e.eventId)}::text[],
        ${events.map((e) => e.deviceId)}::text[],
        ${events.map((e) => e.type)}::text[],
        ${events.map((e) => e.ts)}::timestamptz[],
        ${events.map((e) => JSON.stringify(e.payload))}::jsonb[])
      ON CONFLICT (device_id, event_id) WHERE event_id IS NOT NULL DO NOTHING`;
  };
}
