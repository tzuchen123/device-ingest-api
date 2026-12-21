import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import Type from "typebox";
import type postgres from "postgres";
import type { Sql } from "../db.ts";

const DeviceParams = Type.Object({
  deviceId: Type.String({ pattern: "^[A-Za-z0-9_-]{1,64}$" }),
});

const EventBody = Type.Object(
  {
    eventId: Type.Optional(
      Type.String({ pattern: "^[A-Za-z0-9_.:-]{1,64}$", description: "client-generated id; retries with the same id are stored once" }),
    ),
    type: Type.String({ minLength: 1, maxLength: 64 }),
    ts: Type.String({ format: "date-time" }),
    payload: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  },
  { additionalProperties: false },
);

const Event = Type.Object({
  id: Type.String(), // bigint as string: JSON numbers lose precision past 2^53
  eventId: Type.Union([Type.String(), Type.Null()]),
  deviceId: Type.String(),
  type: Type.String(),
  ts: Type.String(),
  payload: Type.Record(Type.String(), Type.Unknown()),
  receivedAt: Type.String(),
});

const ListQuery = Type.Object({
  limit: Type.Integer({ minimum: 1, maximum: 200, default: 50 }),
  before: Type.Optional(Type.String({ description: "cursor from a previous page's nextCursor" })),
});

const ErrorBody = Type.Object({
  error: Type.String(),
  maxBytes: Type.Optional(Type.Integer()),
  eventId: Type.Optional(Type.String()),
});

const MAX_PAYLOAD_BYTES = 8 * 1024;
const COLUMNS = "id, event_id, device_id, type, ts, payload, received_at";

/** Same event = same type, same instant, same payload (jsonb ignores key order; so does Bun.deepEquals). */
function sameEvent(r: Row, body: { type: string; ts: string; payload: Record<string, unknown> }): boolean {
  return r.type === body.type && r.ts.getTime() === Date.parse(body.ts) && Bun.deepEquals(r.payload, body.payload);
}

interface Row {
  id: string;
  event_id: string | null;
  device_id: string;
  type: string;
  ts: Date;
  payload: Record<string, unknown>;
  received_at: Date;
}

const toEvent = (r: Row) => ({
  id: String(r.id),
  eventId: r.event_id,
  deviceId: r.device_id,
  type: r.type,
  ts: r.ts.toISOString(),
  payload: r.payload,
  receivedAt: r.received_at.toISOString(),
});

// Cursor = "<ts ISO>|<id>": stable keyset pagination, no OFFSET scans.
const encodeCursor = (r: Row) => Buffer.from(`${r.ts.toISOString()}|${r.id}`).toString("base64url");
function decodeCursor(c: string): { ts: Date; id: string } | null {
  const [ts, id] = Buffer.from(c, "base64url").toString().split("|");
  if (!ts || !id || !/^\d+$/.test(id) || Number.isNaN(Date.parse(ts))) return null;
  return { ts: new Date(ts), id };
}

export const eventRoutes = (sql: Sql): FastifyPluginAsyncTypebox => async (app) => {
  app.post(
    "/v1/devices/:deviceId/events",
    {
      schema: {
        params: DeviceParams,
        body: EventBody,
        response: { 200: Event, 201: Event, 409: ErrorBody, 413: ErrorBody },
      },
    },
    async (req, reply) => {
      const { deviceId } = req.params;
      const { eventId = null, type, ts } = req.body;
      const payload = req.body.payload ?? {};
      if (Buffer.byteLength(JSON.stringify(payload)) > MAX_PAYLOAD_BYTES) {
        return reply.code(413).send({ error: "payload too large", maxBytes: MAX_PAYLOAD_BYTES });
      }

      // The unique index decides, not a SELECT-then-INSERT: two identical retries arriving at the
      // same moment both try to insert, exactly one wins, the other falls through to the replay path.
      const [inserted] = await sql<Row[]>`
        INSERT INTO events (event_id, device_id, type, ts, payload)
        VALUES (${eventId}, ${deviceId}, ${type}, ${ts}, ${sql.json(payload as postgres.JSONValue)})
        ON CONFLICT (device_id, event_id) WHERE event_id IS NOT NULL DO NOTHING
        RETURNING ${sql.unsafe(COLUMNS)}`;
      if (inserted) return reply.code(201).send(toEvent(inserted));

      // Conflict: this (device, eventId) was stored before.
      const [existing] = await sql<Row[]>`
        SELECT ${sql.unsafe(COLUMNS)} FROM events WHERE device_id = ${deviceId} AND event_id = ${eventId}`;
      if (!existing) throw new Error("conflict on insert but no existing row");
      if (!sameEvent(existing, { type, ts, payload })) {
        // Same id, different content: a client bug or id reuse. Refuse rather than guess which is right.
        return reply.code(409).send({ error: "eventId already used with different content", eventId: eventId! });
      }
      return reply.code(200).header("idempotent-replayed", "true").send(toEvent(existing));
    },
  );

  app.get(
    "/v1/devices/:deviceId/events",
    {
      schema: {
        params: DeviceParams,
        querystring: ListQuery,
        response: {
          200: Type.Object({ items: Type.Array(Event), nextCursor: Type.Union([Type.String(), Type.Null()]) }),
          400: ErrorBody,
        },
      },
    },
    async (req, reply) => {
      const { limit, before } = req.query;
      const cursor = before ? decodeCursor(before) : null;
      if (before && !cursor) return reply.code(400).send({ error: "invalid cursor" });

      const rows = await sql<Row[]>`
        SELECT ${sql.unsafe(COLUMNS)} FROM events
        WHERE device_id = ${req.params.deviceId}
        ${cursor ? sql`AND (ts, id) < (${cursor.ts}, ${cursor.id})` : sql``}
        ORDER BY ts DESC, id DESC
        LIMIT ${limit + 1}`;
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      return { items: page.map(toEvent), nextCursor: rows.length > limit && last ? encodeCursor(last) : null };
    },
  );
};

