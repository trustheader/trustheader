import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { parseDemoArguments } from "../../scripts/demo/manage.mjs";

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));
const migrationsDirectory = join(repositoryRoot, "migrations");
const seed = readFileSync(join(repositoryRoot, "scripts", "demo", "seed.sql"), "utf8");
const teardown = readFileSync(join(repositoryRoot, "scripts", "demo", "teardown.sql"), "utf8");

describe("demo dataset", () => {
  it("is repeatable, isolated, fictional, non-alerting, and completely removable", () => {
    const database = migratedDatabase();
    try {
      const preexistingTenants = database
        .prepare("SELECT COUNT(*) AS count FROM tenant WHERE tenant_id != 'demo'")
        .get();
      database.exec(seed);
      const first = demoCounts(database);
      database.exec(seed);

      expect(demoCounts(database)).toEqual(first);
      expect(first).toMatchObject({
        tenant: 1,
        monitored_domain: 1,
        report: 2,
        dmarc_row: 1,
        source: 1,
        assessment_run: 1,
        mta_sts_policy: 1,
        mta_sts_policy_version: 1,
        tlsrpt_policy: 1,
        alert_rule: 1,
        alert_event: 1,
      });
      expect(
        database
          .prepare(
            `SELECT r.report_type, COUNT(p."id") AS policies
             FROM report r LEFT JOIN tlsrpt_policy p
               ON p.tenant_id = r.tenant_id AND p.report_id = r."id"
             WHERE r.tenant_id = 'demo'
             GROUP BY r.report_type ORDER BY r.report_type`,
          )
          .all(),
      ).toEqual([
        { report_type: "dmarc-aggregate", policies: 0 },
        { report_type: "tlsrpt", policies: 1 },
      ]);
      expect(
        database.prepare("SELECT is_enabled FROM alert_rule WHERE tenant_id = 'demo'").get(),
      ).toEqual({ is_enabled: 0 });
      expect(seed).toMatch(/\.invalid\b/iu);
      expect(seed).not.toMatch(/@(?:gmail|outlook|yahoo)\./iu);
      expect(seed).not.toMatch(/\b(?:account|zone)-[0-9a-f]{8,}\b/iu);
      expect(
        tenantTables(database).filter(
          (table) =>
            table !== "inbound_channel_assessability" &&
            !teardown.includes(`DELETE FROM ${table} WHERE tenant_id = 'demo'`),
        ),
      ).toEqual([]);

      // This child table is removed by the existing channel deletion, not a
      // separate teardown statement; verify the cascade rather than exempting it blindly.
      expect(
        database
          .prepare("PRAGMA foreign_key_list(inbound_channel_assessability)")
          .all()
          .filter((key) => key.table === "inbound_channel_v2")
          .map((key) => [key.from, key.to, key.on_delete]),
      ).toEqual([
        ["tenant_id", "tenant_id", "CASCADE"],
        ["channel_id", "channel_id", "CASCADE"],
      ]);
      const insertHint = database.prepare(`INSERT INTO inbound_original_receipt
        (tenant_id, receipt_id, received_at_ms, observation_hmac) VALUES (?, ?, ?, ?)`);
      insertHint.run("demo", "synthetic-receipt", 0, "a".repeat(64));
      insertHint.run("operator", "synthetic-receipt", 0, "b".repeat(64));
      database.exec(teardown);
      expect(Object.values(allDemoCounts(database)).every((count) => count === 0)).toBe(true);
      expect(database.prepare("SELECT tenant_id FROM inbound_original_receipt").all()).toEqual([
        { tenant_id: "operator" },
      ]);
      expect(
        database.prepare("SELECT COUNT(*) AS count FROM tenant WHERE tenant_id != 'demo'").get(),
      ).toEqual(preexistingTenants);
    } finally {
      database.close();
    }
  });

  it("defaults to local state and makes remote targeting explicit", () => {
    expect(parseDemoArguments(["seed"])).toEqual({ action: "seed", remote: false });
    expect(parseDemoArguments(["teardown", "--remote", "--confirm-demo-tenant=demo"])).toEqual({
      action: "teardown",
      remote: true,
    });
    expect(() => parseDemoArguments(["seed", "--remote"])).toThrow("confirm-demo-tenant");
  });
});

function migratedDatabase() {
  const database = new DatabaseSync(":memory:");
  for (const migration of readdirSync(migrationsDirectory)
    .filter((name) => name.endsWith(".sql"))
    .sort()) {
    database.exec(readFileSync(join(migrationsDirectory, migration), "utf8"));
  }
  database.exec(
    "INSERT INTO tenant (tenant_id, name, created_at) VALUES ('operator', 'Operator', CURRENT_TIMESTAMP)",
  );
  return database;
}

function tenantTables(database) {
  return database
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all()
    .map(({ name }) => name)
    .filter((table) =>
      database
        .prepare(`PRAGMA table_info(${JSON.stringify(table)})`)
        .all()
        .some(({ name }) => name === "tenant_id"),
    );
}

function allDemoCounts(database) {
  return Object.fromEntries(
    tenantTables(database).map((table) => [
      table,
      database.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE tenant_id = 'demo'`).get()
        .count,
    ]),
  );
}

function demoCounts(database) {
  return Object.fromEntries(
    [
      "tenant",
      "monitored_domain",
      "report",
      "dmarc_row",
      "dmarc_auth_dkim",
      "dmarc_auth_spf",
      "source",
      "source_label",
      "assessment_run",
      "assessment_finding",
      "mta_sts_policy",
      "mta_sts_policy_version",
      "tlsrpt_policy",
      "tlsrpt_failure",
      "alert_rule",
      "alert_event",
    ].map((table) => [
      table,
      database.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE tenant_id = 'demo'`).get()
        .count,
    ]),
  );
}
