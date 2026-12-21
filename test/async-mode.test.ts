import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { buildApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { connect, migrate, type Sql } from "../src/db.ts";
import { BatchWriter, pgInsertBatch } from "../src/writer.ts";

// M3 integration tests: async write mode against the real Postgres.
const url = process.env.TEST_DATABASE_URL ?? loadConfig().databaseUrl;
const admin = connect(url, 2);

beforeAll(async () => {
  await migrate(admin);
});
beforeEach(async () => {
  await admin`TRUNCATE events RESTART IDENTITY`;
});
afterAll(async () => {
  await admin.end();
});

const body = (i: number) => ({ eventId: `evt-${i}`, type: "door.opened", ts: "2026-01-15T12:00:05Z", payload: { i } });
const count = async () => Number((await admin`SELECT count(*)::int AS n FROM events`)[0]!.n);

/** Simulate a slow / throttled datastore: every INSERT statement takes `seconds` longer. */
async function slowInserts(seconds: number) {
  await admin.unsafe(`
    CREATE OR REPLACE FUNCTION test_slow_insert() RETURNS trigger AS $$
    BEGIN PERFORM pg_sleep(${seconds}); RETURN NULL; END $$ LANGUAGE plpgsql;
    DROP TRIGGER IF EXISTS test_slow_insert ON events;
    CREATE TRIGGER test_slow_insert BEFORE INSERT ON events FOR EACH STATEMENT EXECUTE FUNCTION test_slow_insert();`);
}
async function normalInserts() {
  await admin.unsafe(`DROP TRIGGER IF EXISTS test_slow_insert ON events`);
}

function makeApp(mode: "sync" | "async", opts: { poolSize?: number; maxQueue?: number } = {}) {
  const sql: Sql = connect(url, opts.poolSize ?? 10);
  const writerSql = mode === "async" ? connect(url, 1) : null;
  const writer = writerSql
    ? new BatchWriter({ insertBatch: pgInsertBatch(writerSql), maxQueue: opts.maxQueue, flushIntervalMs: 10 })
    : undefined;
  const app = buildApp({ sql, writer });
  return {
    app,
    writer,
    post: (deviceId: string, b: object) => app.inject({ method: "POST", url: `/v1/devices/${deviceId}/events`, payload: b }),
    close: async () => {
      await app.close(); // drains the writer via the onClose hook
      await Promise.all([sql.end(), writerSql?.end()]);
    },
  };
}

describe("async write mode", () => {
  test("accepts with 202, the event is stored after the flush", async () => {
    const t = makeApp("async");
    const res = await t.post("door-1", body(1));
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ status: "accepted", eventId: "evt-1" });
    await t.writer!.drain();
    expect(await count()).toBe(1);
    await t.close();
  });

  test("keeps the M2 guarantee: retries (even in the same batch) are stored once", async () => {
    const t = makeApp("async");
    await Promise.all(Array.from({ length: 20 }, () => t.post("door-1", body(7))));
    await t.writer!.drain();
    expect(await count()).toBe(1);
    await t.close();
  });

  test("graceful shutdown flushes every accepted event", async () => {
    const t = makeApp("async");
    const results = await Promise.all(Array.from({ length: 500 }, (_, i) => t.post(`door-${i % 7}`, body(i))));
    expect(results.every((r) => r.statusCode === 202)).toBe(true);
    await t.close();
    expect(await count()).toBe(500);
  });

  test("full queue answers 429 with Retry-After and readiness turns 503", async () => {
    await slowInserts(0.5);
    const t = makeApp("async", { maxQueue: 5 });
    try {
      const codes = [];
      for (let i = 0; i < 12; i++) codes.push((await t.post("door-1", body(i))).statusCode);
      const rejected = await t.post("door-1", body(99));

      expect(codes.filter((c) => c === 202).length).toBeGreaterThanOrEqual(5);
      expect(codes).toContain(429);
      expect(rejected.statusCode).toBe(429);
      expect(rejected.headers["retry-after"]).toBe("1");
      expect((await t.app.inject("/health/ready")).statusCode).toBe(503);
    } finally {
      await normalInserts();
      await t.close();
    }
  });
});

describe("the M3 headline: a slow datastore must not take reads down", () => {
  // 20 writers hit a DB whose INSERTs take 300 ms each, while a client reads.
  // Sync mode: writes hold every pooled connection, the read waits in line behind them.
  // Async mode: writes return immediately, one flusher uses its own connection, the read is unaffected.
  async function readLatencyDuringWriteStorm(mode: "sync" | "async") {
    const t = makeApp(mode, { poolSize: 5 });
    await t.app.ready();
    await slowInserts(0.3);
    try {
      const writes = Array.from({ length: 20 }, (_, i) => t.post("door-1", body(i)));
      await Bun.sleep(20); // let the writes grab the pool first
      const start = performance.now();
      const read = await t.app.inject({ method: "GET", url: "/v1/devices/door-1/events" });
      const readMs = performance.now() - start;
      const writeCodes = (await Promise.all(writes)).map((r) => r.statusCode);
      expect(read.statusCode).toBe(200);
      return { readMs, writeCodes };
    } finally {
      await normalInserts();
      await t.close();
    }
  }

  test("read latency: sync waits behind writes, async does not", async () => {
    const sync = await readLatencyDuringWriteStorm("sync");
    await admin`TRUNCATE events RESTART IDENTITY`;
    const async_ = await readLatencyDuringWriteStorm("async");

    console.log(`read during write storm — sync: ${sync.readMs.toFixed(0)} ms, async: ${async_.readMs.toFixed(0)} ms`);
    expect(sync.writeCodes.every((c) => c === 201)).toBe(true);
    expect(async_.writeCodes.every((c) => c === 202)).toBe(true);
    expect(sync.readMs).toBeGreaterThan(600); // queued behind several 300 ms writes
    expect(async_.readMs).toBeLessThan(200);
    expect(await count()).toBe(20); // async still stored everything, after the drain on close
  });
});
