import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { buildApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { connect, migrate } from "../src/db.ts";

// M2: devices on flaky networks resend after a timeout. A retry must not create a second row.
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

const post = (deviceId: string, body: object) =>
  app.inject({ method: "POST", url: `/v1/devices/${deviceId}/events`, payload: body });
const count = async (deviceId: string) =>
  Number((await sql`SELECT count(*)::int AS n FROM events WHERE device_id = ${deviceId}`)[0]!.n);

const event = { eventId: "evt-0001", type: "door.opened", ts: "2026-01-15T12:00:05Z", payload: { voltage: 12.1, door: "A" } };

describe("idempotent writes (eventId)", () => {
  test("a retry returns the original event with 200 and stores nothing new", async () => {
    const first = await post("door-1", event);
    const retry = await post("door-1", event);

    expect(first.statusCode).toBe(201);
    expect(first.headers["idempotent-replayed"]).toBeUndefined();
    expect(retry.statusCode).toBe(200);
    expect(retry.headers["idempotent-replayed"]).toBe("true");
    expect(retry.json()).toEqual(first.json()); // same id, same receivedAt: it's the stored row
    expect(await count("door-1")).toBe(1);
  });

  test("10 identical requests at the same moment store exactly one row", async () => {
    const results = await Promise.all(Array.from({ length: 10 }, () => post("door-1", event)));
    const codes = results.map((r) => r.statusCode).sort();

    expect(codes).toEqual([200, 200, 200, 200, 200, 200, 200, 200, 200, 201]);
    expect(new Set(results.map((r) => r.json().id)).size).toBe(1);
    expect(await count("door-1")).toBe(1);
  });

  test("payload key order does not matter", async () => {
    await post("door-1", event);
    const reordered = await post("door-1", { ...event, payload: { door: "A", voltage: 12.1 } });
    expect(reordered.statusCode).toBe(200);
  });

  test("timestamp in another notation for the same instant counts as the same event", async () => {
    await post("door-1", event);
    expect((await post("door-1", { ...event, ts: "2026-01-15T20:00:05+08:00" })).statusCode).toBe(200);
  });

  test.each([
    ["different payload", { payload: { voltage: 11.9, door: "A" } }],
    ["different type", { type: "door.closed" }],
    ["different timestamp", { ts: "2026-01-15T12:00:06Z" }],
  ])("same eventId with %s is rejected with 409", async (_name, change) => {
    await post("door-1", event);
    const res = await post("door-1", { ...event, ...change });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ eventId: "evt-0001" });
    expect(await count("door-1")).toBe(1);
  });

  test("eventId is scoped per device", async () => {
    expect((await post("door-1", event)).statusCode).toBe(201);
    expect((await post("door-2", event)).statusCode).toBe(201);
  });

  test("without eventId there is no deduplication (M1 behaviour kept)", async () => {
    const { eventId: _omit, ...noId } = event;
    await post("door-1", noId);
    await post("door-1", noId);
    expect(await count("door-1")).toBe(2);
  });

  test("rejects a malformed eventId", async () => {
    expect((await post("door-1", { ...event, eventId: "has spaces" })).statusCode).toBe(400);
    expect((await post("door-1", { ...event, eventId: "x".repeat(65) })).statusCode).toBe(400);
  });

  test("the stored event exposes its eventId", async () => {
    await post("door-1", event);
    const list = await app.inject({ method: "GET", url: "/v1/devices/door-1/events" });
    expect(list.json().items[0].eventId).toBe("evt-0001");
  });
});
