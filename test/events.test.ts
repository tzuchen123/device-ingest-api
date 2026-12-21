import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { buildApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { connect, migrate } from "../src/db.ts";

// Integration tests against a real Postgres (docker compose up -d db, or the CI service).
const sql = connect(process.env.TEST_DATABASE_URL ?? loadConfig().databaseUrl);
const app = buildApp({ sql });

beforeAll(async () => {
  await migrate(sql);
  await app.ready();
});
beforeEach(async () => {
  await sql`TRUNCATE events RESTART IDENTITY`;
});
afterAll(async () => {
  await app.close();
  await sql.end();
});

const post = (deviceId: string, body: unknown) =>
  app.inject({ method: "POST", url: `/v1/devices/${deviceId}/events`, payload: body as object });
const list = (deviceId: string, qs = "") => app.inject({ method: "GET", url: `/v1/devices/${deviceId}/events${qs}` });

describe("health", () => {
  test("live and ready", async () => {
    expect((await app.inject("/health/live")).statusCode).toBe(200);
    const ready = await app.inject("/health/ready");
    expect(ready.statusCode).toBe(200);
    expect(ready.json()).toEqual({ status: "ok", db: "ok" });
  });
});

describe("POST /v1/devices/:deviceId/events", () => {
  test("stores an event and returns it", async () => {
    const res = await post("door-0042", { type: "door.opened", ts: "2026-01-15T12:00:05Z", payload: { voltage: 12.1 } });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body).toMatchObject({ id: "1", deviceId: "door-0042", type: "door.opened", ts: "2026-01-15T12:00:05.000Z", payload: { voltage: 12.1 } });
    expect(Date.parse(body.receivedAt)).not.toBeNaN();
  });

  test("payload is optional", async () => {
    const res = await post("door-0042", { type: "heartbeat", ts: "2026-01-15T12:00:05Z" });
    expect(res.statusCode).toBe(201);
    expect(res.json().payload).toEqual({});
  });

  test.each([
    ["missing type", { ts: "2026-01-15T12:00:05Z" }],
    ["bad timestamp", { type: "x", ts: "yesterday" }],
    ["unknown field", { type: "x", ts: "2026-01-15T12:00:05Z", extra: 1 }],
    ["payload not an object", { type: "x", ts: "2026-01-15T12:00:05Z", payload: [1, 2] }],
  ])("rejects %s with 400", async (_name, body) => {
    expect((await post("door-0042", body)).statusCode).toBe(400);
  });

  test("rejects invalid device id", async () => {
    expect((await post("bad id!", { type: "x", ts: "2026-01-15T12:00:05Z" })).statusCode).toBe(400);
  });

  test("rejects oversized payload with 413", async () => {
    const res = await post("door-0042", { type: "x", ts: "2026-01-15T12:00:05Z", payload: { blob: "a".repeat(9000) } });
    expect(res.statusCode).toBe(413);
  });
});

describe("GET /v1/devices/:deviceId/events", () => {
  test("newest first, only that device", async () => {
    await post("door-1", { type: "a", ts: "2026-01-15T12:00:00Z" });
    await post("door-1", { type: "b", ts: "2026-01-15T12:00:02Z" });
    await post("door-2", { type: "other", ts: "2026-01-15T12:00:01Z" });
    const res = await list("door-1");
    expect(res.statusCode).toBe(200);
    expect(res.json().items.map((e: { type: string }) => e.type)).toEqual(["b", "a"]);
    expect(res.json().nextCursor).toBeNull();
  });

  test("cursor pagination walks every event exactly once, including equal timestamps", async () => {
    for (let i = 0; i < 7; i++) await post("door-1", { type: `e${i}`, ts: `2026-01-15T12:00:0${i % 3}Z` });
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const res = await list("door-1", `?limit=3${cursor ? `&before=${cursor}` : ""}`);
      expect(res.statusCode).toBe(200);
      seen.push(...res.json().items.map((e: { type: string }) => e.type));
      cursor = res.json().nextCursor;
    } while (cursor);
    expect(seen.sort()).toEqual(["e0", "e1", "e2", "e3", "e4", "e5", "e6"]);
  });

  test("rejects a garbage cursor and out-of-range limit", async () => {
    expect((await list("door-1", "?before=notacursor")).statusCode).toBe(400);
    expect((await list("door-1", "?limit=0")).statusCode).toBe(400);
    expect((await list("door-1", "?limit=1000")).statusCode).toBe(400);
  });
});
