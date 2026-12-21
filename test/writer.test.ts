import { describe, expect, test } from "bun:test";
import { BatchWriter, type PendingEvent } from "../src/writer.ts";

// Unit tests for the queue itself, with a fake datastore.
const ev = (i: number): PendingEvent => ({ eventId: `e${i}`, deviceId: "door-1", type: "t", ts: "2026-01-15T12:00:00Z", payload: {} });

describe("BatchWriter", () => {
  test("writes in batches no larger than maxBatch, one batch in flight at a time", async () => {
    const sizes: number[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const w = new BatchWriter({
      maxBatch: 100,
      insertBatch: async (b) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await Bun.sleep(5);
        sizes.push(b.length);
        inFlight--;
      },
    });
    for (let i = 0; i < 250; i++) expect(w.enqueue(ev(i))).toBe(true);
    await w.drain();

    expect(sizes.reduce((a, b) => a + b, 0)).toBe(250);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(100);
    expect(maxInFlight).toBe(1);
    expect(w.stats()).toMatchObject({ written: 250, queued: 0, dropped: 0 });
  });

  test("a full queue refuses instead of growing (→ 429)", async () => {
    let release!: () => void;
    const blocked = new Promise<void>((r) => (release = r));
    const w = new BatchWriter({ maxQueue: 5, maxBatch: 100, flushIntervalMs: 1, insertBatch: () => blocked });

    w.enqueue(ev(0));
    await Bun.sleep(10); // first batch is now stuck in the "slow DB"
    const accepted = Array.from({ length: 8 }, (_, i) => w.enqueue(ev(i + 1)));

    expect(accepted.filter(Boolean).length).toBe(5);
    expect(w.full).toBe(true);
    expect(w.stats().rejected).toBe(3);
    release();
    await w.drain();
    expect(w.stats().written).toBe(6);
  });

  test("retries a failed batch, then succeeds without losing or duplicating events", async () => {
    let calls = 0;
    const written: PendingEvent[] = [];
    const errors: number[] = [];
    const w = new BatchWriter({
      retryDelaysMs: [1, 1, 1],
      insertBatch: async (b) => {
        if (++calls <= 2) throw new Error("connection reset");
        written.push(...b);
      },
      onError: (_e, info) => errors.push(info.attempt),
    });
    for (let i = 0; i < 10; i++) w.enqueue(ev(i));
    await w.drain();

    expect(errors).toEqual([0, 1]);
    expect(written.length).toBe(10);
    expect(w.stats()).toMatchObject({ written: 10, dropped: 0 });
  });

  test("gives up after the last retry and counts the dropped events", async () => {
    const giveUps: boolean[] = [];
    const w = new BatchWriter({
      retryDelaysMs: [1, 1],
      insertBatch: async () => {
        throw new Error("db down");
      },
      onError: (_e, info) => giveUps.push(info.giveUp),
    });
    for (let i = 0; i < 4; i++) w.enqueue(ev(i));
    await w.drain();

    expect(giveUps).toEqual([false, false, true]);
    expect(w.stats()).toMatchObject({ written: 0, dropped: 4 });
  });

  test("drain flushes everything accepted and then refuses new events", async () => {
    const w = new BatchWriter({ flushIntervalMs: 10_000, insertBatch: async () => Bun.sleep(2) });
    for (let i = 0; i < 1234; i++) w.enqueue(ev(i));

    expect(await w.drain()).toEqual({ flushed: true, remaining: 0 });
    expect(w.stats().written).toBe(1234);
    expect(w.enqueue(ev(9999))).toBe(false);
  });
});
