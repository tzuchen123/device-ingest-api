import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import Type from "typebox";
import type postgres from "postgres";
import type { Sql } from "../db.ts";

const DeviceParams = Type.Object({
  deviceId: Type.String({ pattern: "^[A-Za-z0-9_-]{1,64}$" }),
});

const EventBody = Type.Object(
  {
    type: Type.String({ minLength: 1, maxLength: 64 }),
    ts: Type.String({ format: "date-time" }),
    payload: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  },
  { additionalProperties: false },
);

const Event = Type.Object({
  id: Type.String(), // bigint as string: JSON numbers lose precision past 2^53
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
});

const MAX_PAYLOAD_BYTES = 8 * 1024;

interface Row {
  id: string;
  device_id: string;
  type: string;
  ts: Date;
  payload: Record<string, unknown>;
  received_at: Date;
}

const toEvent = (r: Row) => ({
  id: String(r.id),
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
        response: { 201: Event, 413: ErrorBody },
      },
    },
    async (req, reply) => {
      const payload = req.body.payload ?? {};
      if (Buffer.byteLength(JSON.stringify(payload)) > MAX_PAYLOAD_BYTES) {
        return reply.code(413).send({ error: "payload too large", maxBytes: MAX_PAYLOAD_BYTES });
      }
      const [row] = await sql<Row[]>`
        INSERT INTO events (device_id, type, ts, payload)
        VALUES (${req.params.deviceId}, ${req.body.type}, ${req.body.ts}, ${sql.json(payload as postgres.JSONValue)})
        RETURNING id, device_id, type, ts, payload, received_at`;
      return reply.code(201).send(toEvent(row!));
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
        SELECT id, device_id, type, ts, payload, received_at FROM events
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

