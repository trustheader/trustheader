// Gives a Workers-pool D1 database a copy of the migrated database, which the
// Vitest config builds once, instead of applying every migration in each file.
import { env } from "cloudflare:test";

export async function copyMigratedDatabase(database: D1Database): Promise<void> {
  const migrated = await database
    .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'tenant'")
    .first();
  // Callers may set up more than once, as they could when applying migrations.
  if (migrated) return;
  await database.batch(env.TEST_SCHEMA.map((statement) => database.prepare(statement)));
}
