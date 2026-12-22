interface Migration {
  readonly name: string;
  readonly sql: string;
}

interface MigrationEnvironment {
  readonly DB: D1Database;
  readonly MIGRATIONS: readonly Migration[];
}

/** Applies each pending migration and its ledger row in one transaction. */
export async function applyMigrations(env: MigrationEnvironment): Promise<number> {
  // The same ledger table wrangler keeps.
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS d1_migrations (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       name TEXT UNIQUE,
       applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
     )`,
  ).run();
  const { results } = await env.DB.prepare("SELECT name FROM d1_migrations").all<{
    name: string;
  }>();
  const applied = new Set(results.map((row) => row.name));
  const pending = env.MIGRATIONS.filter((migration) => !applied.has(migration.name));
  for (const migration of pending) {
    await env.DB.batch([
      env.DB.prepare(migration.sql),
      env.DB.prepare("INSERT INTO d1_migrations (name) VALUES (?)").bind(migration.name),
    ]);
  }
  return pending.length;
}

export default {
  async test(_controller: unknown, env: MigrationEnvironment): Promise<void> {
    const count = await applyMigrations(env);
    console.log(`applied ${String(count)} migration(s)`);
  },
};
