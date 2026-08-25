/* global URL */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));
const migrationsDirectory = join(repositoryRoot, "migrations");
const seed = readFileSync(join(repositoryRoot, "test", "fixtures", "dx", "seed.sql"), "utf8");

function counts(database) {
  return Object.fromEntries(
    [
      "tenant",
      "monitored_domain",
      "ingest_address",
      "report",
      "dmarc_row",
      "dmarc_auth_dkim",
      "dmarc_auth_spf",
      "source",
      "source_label",
      "assessment_run",
      "assessment_finding",
      "mta_sts_policy",
      "tlsrpt_policy",
      "tlsrpt_failure",
      "alert_rule",
      "alert_event",
    ].map((table) => [
      table,
      database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count,
    ]),
  );
}

describe("local seed fixture", () => {
  it("is repeatable and contains only synthetic reserved-domain data", () => {
    const database = new DatabaseSync(":memory:");

    try {
      for (const migration of readdirSync(migrationsDirectory)
        .filter((name) => name.endsWith(".sql"))
        .sort()) {
        database.exec(readFileSync(join(migrationsDirectory, migration), "utf8"));
      }
      database.exec(seed);
      const firstCounts = counts(database);
      database.exec(seed);

      expect(counts(database)).toEqual(firstCounts);
      expect(
        database
          .prepare(
            "SELECT domain FROM monitored_domain WHERE tenant_id = 'default' AND domain = 'example.invalid'",
          )
          .get().domain,
      ).toBe("example.invalid");
      expect(
        database
          .prepare(
            `SELECT ingest_mode, address_kind, state
             FROM ingest_address
             WHERE tenant_id = 'default' AND policy_domain = 'example.invalid'`,
          )
          .get(),
      ).toEqual({
        ingest_mode: "central",
        address_kind: "central-token",
        state: "active",
      });
      expect(
        database
          .prepare(
            `SELECT outcome FROM assessment_run
             WHERE tenant_id = 'default' AND id = 9201`,
          )
          .get(),
      ).toEqual({ outcome: "complete" });
      expect(seed).not.toMatch(/tenant_id\s*=\s*['"]demo['"]/i);
      expect(seed).not.toMatch(/@(?:gmail|outlook|yahoo)\./i);
      expect(seed).not.toMatch(/\b(?:account|zone|tenant)-[0-9a-f]{8,}\b/i);
    } finally {
      database.close();
    }
  });
});
