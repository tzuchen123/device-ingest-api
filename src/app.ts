import Fastify, { type FastifyError, type FastifyServerOptions } from "fastify";
import type { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import type { Sql } from "./db.ts";
import { eventRoutes } from "./routes/events.ts";

export interface AppDeps {
  sql: Sql;
  logger?: FastifyServerOptions["logger"];
}

export function buildApp({ sql, logger = false }: AppDeps) {
  const app = Fastify({
    logger,
    bodyLimit: 64 * 1024,
    // Fastify silently strips unknown fields by default; reject them instead so a
    // misbehaving client (e.g. a firmware sending a renamed field) shows up as 400s, not data loss.
    ajv: { customOptions: { removeAdditional: false } },
    // request ids show up in every log line, so one request can be traced end to end
    genReqId: (req) => (req.headers["x-request-id"] as string | undefined) ?? crypto.randomUUID(),
  }).withTypeProvider<TypeBoxTypeProvider>();

  // Liveness and readiness are different questions: the process can be alive while the DB is not.
  app.get("/health/live", async () => ({ status: "ok" }));
  app.get("/health/ready", async (_req, reply) => {
    try {
      await sql`SELECT 1`;
      return { status: "ok", db: "ok" };
    } catch (err) {
      app.log.warn({ err }, "readiness check failed");
      return reply.code(503).send({ status: "unavailable", db: "down" });
    }
  });

  app.register(eventRoutes(sql));

  app.setErrorHandler((err: FastifyError, req, reply) => {
    if (err.validation) {
      return reply.code(400).send({ error: "invalid request", details: err.message });
    }
    req.log.error({ err }, "unhandled error");
    return reply.code(500).send({ error: "internal error", requestId: req.id });
  });

  return app;
}
