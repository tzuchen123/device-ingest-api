# device-ingest-api

![ci](https://github.com/tzuchen123/device-ingest-api/actions/workflows/ci.yml/badge.svg)

A small IoT telemetry ingest service: devices `POST` events, apps `GET` a device's recent events.

The feature set is deliberately tiny. The point is everything around it — the failure modes I have
seen in production on a fleet of ~40k connected devices, each handled and **proven with a test or a
load-test number**.

> 中文：簡化版的 IoT 裝置資料接收服務。功能刻意很少，重點是把正式環境真的遇過的狀況(重送、DB 卡住、查詢太慢、部署中斷)
> 逐一做好防護，並用測試或壓測數字證明。

## Roadmap

| | Milestone | Real-world failure it addresses | Status |
|---|---|---|---|
| M1 | Ingest + query API, validation, Postgres, health checks, graceful shutdown, CI | — | ✅ |
| M2 | Idempotent writes: a retried event is stored once | devices on flaky networks resend after reconnecting | ✅ |
| M3 | Async write path: queue + batch insert, 429 on backpressure, drain on shutdown | a throttled datastore held DB connections and took unrelated APIs down | ✅ |
| M4 | Read cache with request coalescing | an unfiltered query blocking a single-threaded event loop | ⏳ |
| M5 | k6 load test: sync vs async writes, cache on/off (p95) | — | ⏳ |
| M6 | Kubernetes (kind): probes, PDB, HPA, rolling update with zero 5xx under load | zero-downtime migrations | ⏳ |

## Run it

```bash
docker compose up --build
```

```bash
curl -X POST localhost:3000/v1/devices/door-0042/events \
  -H 'content-type: application/json' \
  -d '{"eventId":"evt-0001","type":"door.opened","ts":"2026-01-15T12:00:05Z","payload":{"voltage":12.1}}'
```

Default `WRITE_MODE=async` answers `202 Accepted` and writes in batches. With `WRITE_MODE=sync` it answers
`201` with the stored row, and a resend gets `200` with header `idempotent-replayed: true` (no new row).

```bash
curl 'localhost:3000/v1/devices/door-0042/events?limit=20'
```

## API

| Method | Path | |
|---|---|---|
| `POST` | `/v1/devices/:deviceId/events` | body `{ eventId?, type, ts (ISO 8601), payload? (object ≤ 8 KB) }`. async: `202` accepted · `429` queue full (`Retry-After`) · `503` shutting down. sync: `201` created · `200` replayed retry · `409` eventId reused with different content |
| `GET` | `/v1/devices/:deviceId/events?limit=&before=` | newest first; `nextCursor` → pass as `before` for the next page |
| `GET` | `/health/live` | process is up |
| `GET` | `/health/ready` | process and DB are up and the write queue can accept (`503` otherwise); includes queue stats |

Errors: `400` invalid input (unknown fields are rejected, not silently dropped), `413` payload too large,
`500` with a `requestId` that matches the logs.

## Design notes (M1)

- **Keyset pagination** on `(ts, id)` instead of `OFFSET`: constant cost per page, no skipped or duplicated
  rows when events share a timestamp (there's a test for exactly that).
- **Event IDs are strings** in JSON: `BIGSERIAL` overflows JavaScript's safe integer range.
- **Liveness ≠ readiness.** A live process with a dead DB should stop receiving traffic, not be restarted.
- **Graceful shutdown on SIGTERM**: stop accepting, finish in-flight requests, close the pool. The Docker
  image runs `bun` as PID 1 in exec form so the signal actually arrives.
- **Migrations** are plain SQL files applied once each, under a Postgres advisory lock so two replicas
  starting together don't race.
- **Unknown fields → 400.** Fastify strips them by default; a firmware sending a renamed field would then
  lose data silently.

## Design notes (M2: idempotency)

Devices resend when a response is lost (timeout, reconnect). Without protection every retry is a duplicate
row — duplicated "door opened" events, double-counted metrics.

- **The client names the event** (`eventId`, unique per device). The server can't tell a retry from a
  genuinely repeated event on its own; only the sender knows.
- **The unique index decides, not a check-then-insert.** `INSERT … ON CONFLICT DO NOTHING` on
  `(device_id, event_id)`: two identical retries arriving in the same millisecond both try, exactly one wins.
  A test fires 10 concurrent identical requests and asserts one row, one `201`, nine `200`.
- **A retry gets the original response** (`200` + `idempotent-replayed: true`, same `id` and `receivedAt`),
  so the client can treat "created" and "already created" the same way.
- **Same id, different content → `409`**, not a silent overwrite or a second row. That's a client bug
  (id reuse, clock reset) and should be loud. "Same" ignores JSON key order and timestamp notation.
- **Optional and scoped per device**: M1 clients keep working; two devices may use the same counter-style ids.

## Design notes (M3: async writes)

The incident behind this: a datastore with fixed write capacity started throttling at peak. Every request
wrote synchronously, so each one held a DB connection while it waited; the per-user connection limit ran out
and **unrelated APIs that only needed to read started returning 500**. ~19k errors in one evening.

```
sync:   request ──► INSERT (holds a pooled connection for the whole wait) ──► 201
async:  request ──► append to bounded queue ──► 202          (microseconds)
                     flusher ──► one INSERT per ≤500 events over its own single connection
```

Measured by a test that makes every `INSERT` 300 ms slower (a Postgres trigger) and sends 20 writes, then one read:

| mode | read latency during the write storm |
|---|---|
| sync (pool of 5) | **~1,220 ms**: the read queues behind the writes |
| async | **~11 ms**: writes never touch the read pool |

- **Bounded queue + `429 Retry-After`.** Without a bound, slowness turns into unbounded memory and minutes of
  hidden latency. A full queue is stated honestly and the device backs off.
- **Readiness reflects the queue.** Full or draining → `/health/ready` is `503`, so the load balancer
  (Kubernetes in M6) shifts traffic to replicas that can still accept.
- **One flush in flight, its own connection.** DB usage for writes is capped at one connection no matter the load.
- **Retries with backoff, then drop and count.** A dead DB can't block the queue forever; dropped events are
  logged and counted (and recoverable by device retries, since writes are idempotent).
- **Graceful shutdown drains.** SIGTERM → stop accepting → finish in-flight requests → flush the queue → exit.
  Verified in Docker: 2,000 accepted events, SIGTERM immediately after, 2,000 rows, 0 dropped.
- **What async gives up**: the per-request `201` / `200 replay` / `409 conflict` answers (duplicates are still
  stored once via `ON CONFLICT`), and events accepted but not yet flushed are lost on a hard crash.
  `WRITE_MODE=sync` keeps the strict semantics when that matters more.

## Development

```bash
bun install
docker compose up -d db
bun test            # integration tests against the real Postgres
bun run typecheck
bun run dev
```

Stack: TypeScript · Bun · Fastify · TypeBox · PostgreSQL · Docker · GitHub Actions.

## License

MIT
