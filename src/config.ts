export interface Config {
  port: number;
  host: string;
  databaseUrl: string;
  logLevel: string;
  writeMode: "sync" | "async";
  maxQueue: number;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  return {
    port: Number(env.PORT ?? 3000),
    host: env.HOST ?? "0.0.0.0",
    databaseUrl: env.DATABASE_URL ?? "postgres://ingest:ingest@localhost:5432/ingest",
    logLevel: env.LOG_LEVEL ?? "info",
    writeMode: env.WRITE_MODE === "sync" ? "sync" : "async",
    maxQueue: Number(env.MAX_QUEUE ?? 10_000),
  };
}
