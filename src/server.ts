import { buildApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { connect, migrate } from "./db.ts";

const config = loadConfig();
const sql = connect(config.databaseUrl);
const app = buildApp({ sql, logger: { level: config.logLevel } });

const applied = await migrate(sql);
if (applied.length) app.log.info({ applied }, "migrations applied");

await app.listen({ port: config.port, host: config.host });

// Graceful shutdown: stop accepting, finish in-flight requests, then close the pool.
// Orchestrators send SIGTERM before killing a container; exiting on it abruptly drops requests.
let closing = false;
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, async () => {
    if (closing) return;
    closing = true;
    app.log.info({ signal }, "shutting down");
    await app.close();
    await sql.end({ timeout: 5 });
    process.exit(0);
  });
}
