import { buildApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { connect, migrate } from "./db.ts";
import { BatchWriter, pgInsertBatch } from "./writer.ts";

const config = loadConfig();
const sql = connect(config.databaseUrl);

// The writer gets its own single connection: however slow the DB gets, writes can never take
// connections away from reads and health checks.
const writerSql = config.writeMode === "async" ? connect(config.databaseUrl, 1) : null;
let app: ReturnType<typeof buildApp>;
const writer = writerSql
  ? new BatchWriter({
      insertBatch: pgInsertBatch(writerSql),
      maxQueue: config.maxQueue,
      onError: (err, info) => app.log.error({ err, ...info }, info.giveUp ? "batch dropped" : "batch write failed, retrying"),
    })
  : undefined;
app = buildApp({ sql, writer, logger: { level: config.logLevel } });

const applied = await migrate(sql);
if (applied.length) app.log.info({ applied }, "migrations applied");

await app.listen({ port: config.port, host: config.host });
app.log.info({ writeMode: config.writeMode }, "ready");

// Graceful shutdown: stop accepting, finish in-flight requests, drain the write queue (onClose hook),
// then close the pools. Orchestrators send SIGTERM before killing a container.
let closing = false;
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, async () => {
    if (closing) return;
    closing = true;
    app.log.info({ signal }, "shutting down");
    await app.close();
    await Promise.all([sql.end({ timeout: 5 }), writerSql?.end({ timeout: 5 })]);
    process.exit(0);
  });
}
