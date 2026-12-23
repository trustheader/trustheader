// Tests take a migrated database from test/support instead of replaying the
// migrations, so that a new migration does not slow every test file down.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

import { describe, expect, it } from "vitest";

const testDirectory = join(import.meta.dirname, "..");

// The migrations directory as a path, or the Workers pool's migration helpers.
const replays =
  /["'`](?:\.{1,2}\/)*migrations(?:\/|["'`])|\b(?:applyD1Migrations|readD1Migrations|TEST_MIGRATIONS)\b/u;

// A file named after a migration tests that migration.
const migrationTest = /(?:^|[/-])migrations?(?:\.applied)?\.test\.[cm]?[jt]sx?$/u;

const helpers = [
  "support/migrated-database.test.ts",
  "support/migrated-database.ts",
  "support/migration-replay-guard.test.ts",
  "support/migrations.ts",
];

const exceptions: Record<string, string> = {
  // Tests migrations or the schema they build.
  "alerting/schema.test.mjs": "tests migration 0008",
  "data/schema.test.mjs": "tests the schema of the first migrations",
  "storage/diagnostics-counters.test.ts": "tests the backfill in migration 0085",
  // Needs the schema part way through, then applies the rest.
  "coordination/inbound-original-deduplication.test.ts": "upgrades stored rows at 0096",
  "coordination/monitored-domain-cascades.test.ts": "upgrades a populated database at 0095",
  "data/bounded-selector-history-reads.test.mjs": "seeds history between migrations",
  "data/bounded-selector-history-semantics.test.mjs": "applies 0089 to seeded history",
  "features/inbound/channel.test.ts": "moves stored channels through 0080 and 0083",
  "features/reports/repository-filtering.test.js": "reads a report stored before 0011",
  "ingest/inbound/discard-counter.test.ts": "keeps rows stored before 0077 and 0082",
  "scripts/demo-mode.test.mjs": "upgrades an existing demo",
  "storage/report-r2-key-index.applied.test.mjs": "measures the index build of 0098",
  // Tests the tools that handle migrations.
  "ci/empty-target-deploy-rehearsal.test.mjs": "rehearses the deployment's migration command",
  "policy/check.test.mjs": "checks the policy that reads migrations",
  // Passes the migrations to the two upgrade tests above.
  "coordination/env.d.ts": "types the Workers pool bindings",
};

function replaying(): string[] {
  return readdirSync(testDirectory, { recursive: true, encoding: "utf8" })
    .filter((path) => /\.[cm]?[jt]sx?$/u.test(path))
    .map((path) => relative(testDirectory, join(testDirectory, path)).replaceAll("\\", "/"))
    .filter((path) => !helpers.includes(path) && !migrationTest.test(path))
    .filter((path) => replays.test(readFileSync(join(testDirectory, path), "utf8")))
    .sort();
}

describe("migration replay guard", () => {
  it("finds every way a test replays migrations", () => {
    for (const source of [
      'join(root, "migrations")',
      'readFileSync("migrations/0001_initial.sql")',
      'new URL("../../migrations/0001_initial.sql", import.meta.url)',
      "await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)",
    ]) {
      expect(source).toMatch(replays);
    }
    expect('import { loadMigrations } from "../support/migrated-database";').not.toMatch(replays);
  });

  it("allows replays only in migration tests and the named exceptions", () => {
    // A new file here should use test/support/migrated-database.ts, or
    // copyMigratedDatabase from test/support/migrated-d1.ts in the Workers pool.
    expect(replaying()).toEqual(Object.keys(exceptions).sort());
  });
});
