import postgres from "postgres";
import { readdir } from "node:fs/promises";
import { join } from "node:path";

export type Sql = postgres.Sql;

export function connect(url: string, max = 10): Sql {
  return postgres(url, {
    max,
    idle_timeout: 30,
    connect_timeout: 5,
    onnotice: () => {},
  });
}

const MIGRATIONS_DIR = join(import.meta.dir, "..", "migrations");

/**
 * Minimal forward-only migrator: applies migrations/*.sql in name order, once each,
 * inside one transaction per file. An advisory lock keeps two replicas starting at the
 * same time from racing.
 */
export async function migrate(sql: Sql, dir = MIGRATIONS_DIR): Promise<string[]> {
  const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  const applied: string[] = [];
  await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(7243001)`;
    await tx`CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`;
    const done = new Set((await tx`SELECT name FROM schema_migrations`).map((r) => r.name as string));
    for (const f of files) {
      if (done.has(f)) continue;
      await tx.unsafe(await Bun.file(join(dir, f)).text());
      await tx`INSERT INTO schema_migrations (name) VALUES (${f})`;
      applied.push(f);
    }
  });
  return applied;
}
