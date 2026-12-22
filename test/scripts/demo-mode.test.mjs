import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { parseDemoArguments } from "../../scripts/demo/manage.mjs";
import { loadMigrations } from "../support/migrated-database";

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

  it("backfills only disabled alerts when the demo already exists before migration 0103", () => {
    const migration = "0103_assessment_alerts.sql";
    const database = migratedDatabase(migration);
    try {
      database.exec(seed);
      database.exec(readFileSync(join(migrationsDirectory, migration), "utf8"));
      database.exec(seed);
      const rules = database
        .prepare(
          "SELECT rule_type, subject_domain, is_enabled, config_json FROM alert_rule WHERE tenant_id = 'demo' ORDER BY rule_type",
        )
        .all();
      expect(rules.map((rule) => rule.rule_type)).toEqual([
        "dkim-selector-health",
        "mx-tls-expiry",
        "new-sender",
        "reply-to-mismatch",
        "spf-budget-exhausted",
      ]);
      for (const rule of rules) {
        const domain = ["new-sender", "reply-to-mismatch"].includes(rule.rule_type)
          ? null
          : "example.invalid";
        expect(rule.subject_domain).toBe(domain);
        expect(rule.is_enabled).toBe(0);
        expect(JSON.parse(rule.config_json)).toMatchObject({
          scope: domain === null ? "all" : [domain],
          channelIds: [],
        });
      }
      expect(
        database.prepare("SELECT count(*) AS n FROM alert_rule WHERE tenant_id = 'operator'").get(),
      ).toEqual({ n: 0 });
      database.exec(teardown);
      expect(Object.values(allDemoCounts(database)).every((count) => count === 0)).toBe(true);
      expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      database.close();
    }
  });

  it("upgrades an existing demo through both rule backfills and the Graph cursor migration", () => {
    const migrations = readdirSync(migrationsDirectory)
      .filter((name) => /^010[0-3]_.*\.sql$/u.test(name))
      .sort();
    expect(migrations).toEqual([
      "0100_d1_performance_indexes.sql",
      "0101_lookalike_findings.sql",
      "0102_graph_inbound_cursor.sql",
      "0103_assessment_alerts.sql",
    ]);
    const database = migratedDatabase(migrations[0]);
    try {
      database.exec(seed);
      for (const migration of migrations) {
        database.exec(readFileSync(join(migrationsDirectory, migration), "utf8"));
        expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      }
      database.exec(seed);
      const rules = database
        .prepare(
          "SELECT rule_type, subject_domain, config_json, is_enabled FROM alert_rule WHERE tenant_id='demo' ORDER BY rule_type",
        )
        .all();
      expect(rules.map((row) => row.rule_type)).toEqual([
        "bimi-expiry",
        "dkim-selector-health",
        "lookalike",
        "mx-tls-expiry",
        "new-sender",
        "reply-to-mismatch",
        "spf-budget-exhausted",
      ]);
      for (const rule of rules) {
        expect(rule.is_enabled).toBe(0);
        if (rule.rule_type === "new-sender") continue;
        const digest = ["bimi-expiry", "lookalike"].includes(rule.rule_type);
        const tenantWide = rule.rule_type === "reply-to-mismatch";
        expect(rule.subject_domain).toBe(tenantWide ? null : "example.invalid");
        expect(JSON.parse(rule.config_json)).toMatchObject({
          delivery: digest ? "digest" : "immediate",
          scope: tenantWide ? "all" : ["example.invalid"],
          channelIds: [],
        });
      }
      database.exec(teardown);
      expect(Object.values(allDemoCounts(database)).every((count) => count === 0)).toBe(true);
      expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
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

function migratedDatabase(stopBefore) {
  const database = new DatabaseSync(":memory:");
  if (stopBefore === undefined) {
    loadMigrations(database);
  } else {
    for (const migration of readdirSync(migrationsDirectory)
      .filter((name) => name.endsWith(".sql") && name < stopBefore)
      .sort()) {
      database.exec(readFileSync(join(migrationsDirectory, migration), "utf8"));
    }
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
